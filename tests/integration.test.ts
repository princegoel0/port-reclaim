import test from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { spawn, type ChildProcess } from "node:child_process";
import { createProcessRunner, type TerminateOptions } from "../src/process.js";
import { reclaimPorts } from "../src/reclaim.js";

// The listener runs in its own process on purpose: the runner then has to find it the way it
// finds a real stale dev server, through netstat/lsof and the platform name lookup, rather than
// through anything this test already knows. Unit tests with a fake runner cannot catch a wrong
// cmdlet name or a missing taskkill flag; these two can.
const LISTENER = [
  "const net = require('net'), dgram = require('dgram');",
  "if (process.argv[1] === 'udp') {",
  "  const s = dgram.createSocket('udp4');",
  "  s.bind(Number(process.argv[2]) || 0, '127.0.0.1', () => console.log(JSON.stringify({ port: s.address().port })));",
  "} else {",
  "  const srv = net.createServer();",
  "  srv.listen(Number(process.argv[2]) || 0, '127.0.0.1', () => console.log(JSON.stringify({ port: srv.address().port })));",
  "}",
].join(" ");

interface Running {
  child: ChildProcess;
  pid: number;
  port: number;
  exited: Promise<void>;
}

function start(kind: "tcp" | "udp", port = 0, source = LISTENER): Promise<Running> {
  const child = spawn(process.execPath, ["-e", source, kind, String(port)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  // Settled at spawn time, not after terminate(): the child dies from a signal, so exitCode
  // stays null, and a listener registered once terminate() has returned never fires because the
  // event was already delivered.
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return new Promise<Running>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("listener startup timed out")); }, 10000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const end = stdout.indexOf("\n");
      if (end < 0 || child.pid === undefined) return;
      const { port } = JSON.parse(stdout.slice(0, end)) as { port: number };
      clearTimeout(timer);
      resolve({ child, pid: child.pid, port, exited });
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`listener exited early (code ${code}) ${stderr.trim()}`)); });
  });
}

async function startTcpUdpPair(): Promise<{ tcp: Running; udp: Running }> {
  // Windows can reserve random ephemeral ports for Hyper-V/Docker. Scan a fixed high range
  // instead of treating that environmental EACCES as a product failure.
  for (let port = 20000; port < 20020; port += 1) {
    let tcp: Running;
    try {
      tcp = await start("tcp", port);
    } catch {
      continue;
    }
    try {
      return { tcp, udp: await start("udp", port) };
    } catch {
      tcp.child.kill();
      await tcp.exited;
    }
  }
  throw new Error("could not allocate a TCP/UDP port pair");
}

// Releasing a bound port is not instantaneous across platforms, so poll rather than assume.
async function waitUntilFree(runner: ReturnType<typeof createProcessRunner>, port: number): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await runner.probe(port) === "free") return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function matureForMacOsIdentity(): Promise<void> {
  if (process.platform === "darwin") await new Promise((resolve) => setTimeout(resolve, 2100));
}

async function terminateIdentified(runner: ReturnType<typeof createProcessRunner>, running: Running, options: TerminateOptions = {}): Promise<void> {
  await matureForMacOsIdentity();
  const entry = (await runner.discover(running.port)).find((item) => item.pid === running.pid);
  assert.ok(entry?.identity, "the listener must have a stable identity before termination");
  await runner.terminate(running.pid, { ...options, expectedIdentity: entry.identity, expectedAgeMs: entry.ageMs });
}

test("finds and releases a real TCP listener using the platform path", async (context) => {
  let running: Running;
  try {
    running = await start("tcp");
  } catch (error) {
    context.skip(`cannot bind a local socket in this environment: ${(error as Error).message}`);
    return;
  }
  const { child, pid, port, exited } = running;
  const runner = createProcessRunner();
  try {
    const found = await runner.discover(port);
    const match = found.find((entry) => entry.pid === pid);
    assert.ok(match, `expected to find PID ${pid} on port ${port}, saw ${JSON.stringify(found)}`);
    assert.match(match.name, /node/i);
    assert.equal(match.protocol, "tcp");
    assert.equal(match.refusal, undefined, "a plain node server must not be protected");
    assert.ok(match.identity, "discovery must capture an immutable process-start identity");
    assert.equal(await runner.identity?.(pid), match.identity);
    await terminateIdentified(runner, running);
    await exited;
    assert.ok(await waitUntilFree(runner, port), `port ${port} should be bindable again after the listener was released`);
  } finally {
    child.kill();
  }
});

test("a stale process identity prevents the initial signal", async () => {
  const running = await start("tcp");
  const runner = createProcessRunner();
  try {
    await assert.rejects(runner.terminate(running.pid, { expectedIdentity: process.platform === "win32" ? "windows:0" : "stale-generation" }), /changed process identity/);
    assert.equal(await runner.probe(running.port), "occupied");
    assert.equal(running.child.signalCode, null);
  } finally { running.child.kill(); }
});

test("Unix shutdown never force-kills a PID whose generation changed during the grace period", { skip: process.platform === "win32" }, async () => {
  const running = await start("tcp", 0, "process.on('SIGTERM', () => {}); " + LISTENER);
  const runner = createProcessRunner();
  try {
    const original = await runner.identity?.(running.pid);
    assert.ok(original);
    let calls = 0;
    runner.identity = async () => ++calls === 1 ? original : "replacement-generation";
    await runner.terminate(running.pid, { timeoutMs: 100, expectedIdentity: original, expectedAgeMs: 5000 });
    assert.equal(running.child.signalCode, null, "the replacement PID must not receive SIGKILL");
    assert.equal(await runner.probe(running.port), "occupied");
  } finally { running.child.kill("SIGKILL"); }
});

test("high-level TCP reclaim leaves a real UDP listener on the same number alive", async () => {
  const { tcp, udp } = await startTcpUdpPair();
  const runner = createProcessRunner();
  try {
    await matureForMacOsIdentity();
    const result = await reclaimPorts([tcp.port], { yes: true, protocol: "tcp", host: "127.0.0.1" }, runner);
    assert.equal(result.ok, true, JSON.stringify(result));
    await tcp.exited;
    assert.equal(await runner.probe(tcp.port, { protocol: "udp", host: "127.0.0.1" }), "occupied");
    assert.ok((await runner.discover(tcp.port, { protocol: "udp" })).some((entry) => entry.pid === udp!.pid));
  } finally { tcp.child.kill(); udp.child.kill(); }
});

test("explicit reclamation preserves a real process that also owns a protected port", async () => {
  const source = `const net = require('net');
    const first = net.createServer(), second = net.createServer();
    first.listen(0, '127.0.0.1', () => second.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: first.address().port }))));`;
  const running = await start("tcp", 0, source);
  const runner = createProcessRunner();
  try {
    const entry = (await runner.discover(running.port)).find((item) => item.pid === running.pid);
    assert.ok(entry);
    const protectedPort = entry.ports?.find((port) => port !== running.port);
    assert.ok(protectedPort, "discovery must retain all sockets for this PID");
    const result = await reclaimPorts([running.port], { yes: true, ignore: [protectedPort] }, runner);
    assert.equal(result.ports[0].state, "protected");
    assert.equal(result.ok, false);
    assert.equal(await runner.probe(running.port, { host: "127.0.0.1", protocol: "tcp" }), "occupied");
    assert.equal(await runner.probe(protectedPort, { host: "127.0.0.1", protocol: "tcp" }), "occupied");
  } finally { running.child.kill(); }
});

test("graceful-only shutdown never force-kills a Windows console process", { skip: process.platform !== "win32" }, async () => {
  const running = await start("tcp");
  try {
    const result = await reclaimPorts([running.port], { yes: true, gracefulOnly: true });
    assert.equal(result.ok, false);
    assert.match(result.ports[0].message!, /unavailable for Windows/);
    assert.equal(await createProcessRunner().probe(running.port), "occupied");
  } finally { running.child.kill(); }
});

test("Unix graceful-only allows delayed shutdown and preserves an uncooperative process", { skip: process.platform === "win32" }, async () => {
  const delayed = await start("tcp", 0, "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300)); " + LISTENER);
  const delayedRunner = createProcessRunner();
  try {
    await terminateIdentified(delayedRunner, delayed, { gracefulOnly: true, timeoutMs: 2000 });
    await delayed.exited;
    assert.equal(delayed.child.exitCode, 0);
  } finally { delayed.child.kill("SIGKILL"); }
  const stubborn = await start("tcp", 0, "process.on('SIGTERM', () => {}); " + LISTENER);
  const stubbornRunner = createProcessRunner();
  try {
    await assert.rejects(terminateIdentified(stubbornRunner, stubborn, { gracefulOnly: true, timeoutMs: 100 }), /not force-killed/);
    assert.equal(await stubbornRunner.probe(stubborn.port), "occupied");
    await terminateIdentified(stubbornRunner, stubborn, { timeoutMs: 100 });
    await stubborn.exited;
    assert.equal(stubborn.child.signalCode, "SIGKILL");
  } finally { stubborn.child.kill("SIGKILL"); }
});

test("finds a real UDP socket, which Windows discovery silently missed", async (context) => {
  let running: Running;
  try {
    running = await start("udp");
  } catch (error) {
    context.skip(`cannot bind a local socket in this environment: ${(error as Error).message}`);
    return;
  }
  const { child, pid, port, exited } = running;
  const runner = createProcessRunner();
  try {
    const found = await runner.discover(port);
    const match = found.find((entry) => entry.pid === pid);
    assert.ok(match, `expected to find UDP PID ${pid} on port ${port}, saw ${JSON.stringify(found)}`);
    assert.equal(match.protocol, "udp");
    await terminateIdentified(runner, running);
    await exited;
  } finally {
    child.kill();
  }
});

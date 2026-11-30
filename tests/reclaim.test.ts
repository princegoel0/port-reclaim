import test from "node:test";
import assert from "node:assert/strict";
import { reclaimPorts, inspectPorts } from "../src/reclaim.js";
import { socketMatches, type HostListener, type PortProcess, type PortState, type ProcessRunner, type Selection, type TerminateOptions } from "../src/process.js";

function server(pid = 42, ports = [3000]): PortProcess {
  return { pid, name: "node", cwd: process.cwd(), identity: `test:${pid}`, ports, sockets: ports.map((port) => ({ pid, port, protocol: "tcp", address: "127.0.0.1" })) };
}

function fixture(initial: PortProcess[]) {
  let processes = [...initial];
  const killed: number[] = [];
  const termination: TerminateOptions[] = [];
  let probeOverride: PortState | undefined;
  let replacement: PortProcess | undefined;
  let host: HostListener | null = null;
  const runner: ProcessRunner = {
    async discover(port, selection) {
      return processes.filter((entry) => entry.sockets?.some((socket) => socket.port === port && socketMatches(socket, selection)));
    },
    async discoverListening(pattern, selection) {
      return processes.filter((entry) => pattern.test(entry.name) && entry.sockets?.some((socket) => socketMatches(socket, selection)));
    },
    async terminate(pid, options) {
      killed.push(pid); termination.push(options ?? {});
      processes = processes.filter((entry) => entry.pid !== pid);
      if (replacement) processes.push(replacement);
    },
    async probe(port, selection) { return probeOverride ?? ((await runner.discover(port, selection)).length ? "occupied" : "free"); },
    async hostListener() { return host; },
    async parent() { return { pid: 10, name: "watcher" }; },
  };
  return {
    runner, killed, termination,
    setProcesses(value: PortProcess[]) { processes = value; },
    setProbe(value: PortState) { probeOverride = value; },
    setHost(value: HostListener | null) { host = value; },
    restartAs(value: PortProcess) { replacement = value; },
  };
}

test("protects all sockets of a process when only an unprotected port was requested", async () => {
  const f = fixture([server(42, [3000, 5432])]);
  const result = await reclaimPorts([3000], { yes: true, ignore: [5432] }, f.runner);
  assert.equal(result.ok, false);
  assert.equal(result.ports[0].state, "protected");
  assert.deepEqual(f.killed, []);
});

test("protection probes include sockets outside the protocol and address selection", async () => {
  const entry = server();
  entry.sockets!.push({ pid: 42, port: 5432, protocol: "udp", address: "::1" });
  // Even a runner without a complete ports array must protect this PID.
  const f = fixture([entry]);
  const result = await reclaimPorts([3000], { yes: true, ignore: [5432], host: "127.0.0.1", protocol: "tcp" }, f.runner);
  assert.equal(result.ports[0].state, "protected");
  assert.deepEqual(f.killed, []);
});

test("terminates a multi-port process once and verifies all requested ports", async () => {
  const f = fixture([server(42, [3000, 3001])]);
  const result = await reclaimPorts([3000, 3001, 3000], { timeoutMs: 250 }, f.runner);
  assert.equal(result.ok, true);
  assert.deepEqual(f.killed, [42]);
  assert.deepEqual(result.ports.map((report) => report.state), ["released", "released"]);
});

test("does not claim release when the bind probe stays occupied", async () => {
  const f = fixture([server()]); f.setProbe("occupied");
  const result = await reclaimPorts([3000], { timeoutMs: 250 }, f.runner);
  assert.equal(result.ok, false);
  assert.equal(result.ports[0].state, "occupied");
});

test("reports replacement PID and parent without killing the replacement", async () => {
  const f = fixture([server()]); f.restartAs(server(43));
  const result = await reclaimPorts([3000], { timeoutMs: 250 }, f.runner);
  assert.equal(result.ok, false);
  assert.equal(result.ports[0].state, "restarted");
  assert.match(result.ports[0].message!, /PID 43/);
  assert.equal(result.ports[0].processes[0].parent?.name, "watcher");
  assert.deepEqual(f.killed, [42]);
});

test("a replacement found on another address prevents false success from wildcard probes", async () => {
  const f = fixture([server()]);
  const replacement = server(43); replacement.sockets![0].address = "127.0.0.2";
  f.restartAs(replacement); f.setProbe("free");
  const result = await reclaimPorts([3000], { timeoutMs: 250 }, f.runner);
  assert.equal(result.ports[0].state, "restarted");
  assert.equal(result.ok, false);
  assert.deepEqual(f.killed, [42]);
});

test("unknown bind results never count as success, before or after termination", async () => {
  for (const entries of [[], [server()]]) {
    const f = fixture(entries); f.setProbe("unknown");
    const result = await reclaimPorts([3000], { timeoutMs: 250 }, f.runner);
    assert.equal(result.ok, false);
    assert.equal(result.ports[0].state, "unverifiable");
  }
});

test("alwaysConfirm prevents same-directory automatic termination", async () => {
  const f = fixture([server()]);
  const result = await reclaimPorts([3000], { alwaysConfirm: true }, f.runner);
  assert.equal(result.ports[0].state, "declined");
  assert.deepEqual(f.killed, []);
});

test("foreign processes require callback approval and receive all affected ports", async () => {
  const entry = server(42, [3000, 3001]); entry.cwd = "/another/project";
  const f = fixture([entry]);
  assert.equal((await reclaimPorts([3000], {}, f.runner)).ports[0].state, "declined");
  const result = await reclaimPorts([3000], { timeoutMs: 250, confirm: async (_, ports) => { assert.deepEqual(ports, [3000, 3001]); return true; } }, f.runner);
  assert.equal(result.ok, true);
});

test("policy derives system and data-service protection even without runner flags", async () => {
  for (const [entry, state] of [[{ ...server(4), name: "System" }, "refused"], [{ ...server(), name: "postgres" }, "declined"]] as const) {
    const f = fixture([entry]);
    const result = await reclaimPorts([3000], {}, f.runner);
    assert.equal(result.ports[0].state, state);
    assert.deepEqual(f.killed, []);
  }
});

test("rechecks process identity and protection after confirmation", async () => {
  for (const change of ["name", "port", "identity"] as const) {
    const f = fixture([server()]);
    const result = await reclaimPorts([3000], {
      alwaysConfirm: true, ignore: [5432],
      confirm: async () => {
        f.setProcesses([change === "name" ? { ...server(), name: "postgres" } : change === "identity" ? { ...server(), identity: "replacement" } : server(42, [3000, 5432])]);
        return true;
      },
    }, f.runner);
    assert.equal(result.ok, false);
    assert.equal(result.ports[0].state, "refused");
    assert.deepEqual(f.killed, []);
  }
});

test("refuses termination when a stable process identity is unavailable", async () => {
  const f = fixture([{ ...server(), identity: undefined }]);
  const result = await reclaimPorts([3000], { yes: true }, f.runner);
  assert.equal(result.ports[0].state, "refused");
  assert.match(result.ports[0].message!, /stable process identity/);
  assert.deepEqual(f.killed, []);
});

test("refreshes every requested port when ownership changes during confirmation", async () => {
  const f = fixture([server(42, [3000, 3001])]);
  const result = await reclaimPorts([3000, 3001], {
    timeoutMs: 250, alwaysConfirm: true,
    confirm: async () => { f.setProcesses([server(42, [3001])]); return true; },
  }, f.runner);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(f.killed, [42]);
  assert.deepEqual(result.ports.map((report) => report.state), ["released", "released"]);
});

test("detects an unrelated PID that binds an initially free requested port during confirmation", async () => {
  const f = fixture([server()]);
  const result = await reclaimPorts([3000, 3001], {
    timeoutMs: 250, alwaysConfirm: true,
    confirm: async () => { f.setProcesses([server(), server(43, [3001])]); return true; },
  }, f.runner);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.deepEqual(f.killed, [42]);
  assert.deepEqual(result.ports.map((report) => report.state), ["released", "occupied"]);
  assert.equal(result.ports[1].processes[0].pid, 43);
});

test("detects a process that moves onto an initially free requested port during confirmation", async () => {
  const f = fixture([server()]);
  const result = await reclaimPorts([3000, 3001], {
    timeoutMs: 250, alwaysConfirm: true,
    confirm: async () => { f.setProcesses([server(42, [3001])]); return true; },
  }, f.runner);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(f.killed, [42]);
  assert.deepEqual(result.ports.map((report) => report.state), ["released", "released"]);
});

test("detects a new owner when no candidates existed before protection probes", async () => {
  let processes: PortProcess[] = [];
  let raced = false;
  const runner: ProcessRunner = {
    async discover(port, selection) {
      if (port === 5432 && !raced) {
        raced = true;
        processes = [server()];
      }
      return processes.filter((entry) => entry.sockets?.some((socket) => socket.port === port && socketMatches(socket, selection)));
    },
    async discoverListening() { return processes; },
    async terminate() { throw new Error("unexpected termination"); },
    async probe(port, selection) { return (await runner.discover(port, selection)).length ? "occupied" : "free"; },
    async hostListener() { return null; },
  };
  const result = await reclaimPorts([3000], { ignore: [5432], timeoutMs: 250 }, runner);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.ports[0].state, "occupied");
  assert.equal(result.ports[0].processes[0].pid, 42);
});

test("refreshes failed reports without erasing the termination error", async () => {
  const f = fixture([server()]);
  f.runner.terminate = async () => {
    f.setProcesses([server(43)]);
    throw new Error("shutdown failed");
  };
  const result = await reclaimPorts([3000], { yes: true, timeoutMs: 250 }, f.runner);
  assert.equal(result.ports[0].state, "failed");
  assert.match(result.ports[0].message!, /shutdown failed/);
  assert.equal(result.ports[0].processes[0].pid, 43);
});

test("refreshes refused reports without erasing the refusal reason", async () => {
  const f = fixture([{ ...server(), name: "docker-proxy", refusal: "Docker process" }]);
  const discover = f.runner.discover;
  let calls = 0;
  f.runner.discover = async (port, selection) => {
    calls += 1;
    if (calls === 2) f.setProcesses([server(43)]);
    return discover(port, selection);
  };
  const result = await reclaimPorts([3000], { yes: true, timeoutMs: 250 }, f.runner);
  assert.equal(result.ports[0].state, "refused");
  assert.match(result.ports[0].message!, /Docker process/);
  assert.equal(result.ports[0].processes[0].pid, 43);
});

test("refreshes declined reports without erasing the decline diagnostic", async () => {
  const f = fixture([server()]);
  const result = await reclaimPorts([3000, 3001], {
    timeoutMs: 250, alwaysConfirm: true,
    confirm: async () => { f.setProcesses([server(42, [3001])]); return false; },
  }, f.runner);
  assert.equal(result.ok, false);
  assert.deepEqual(f.killed, []);
  assert.deepEqual(result.ports.map((report) => report.state), ["declined", "occupied"]);
  assert.match(result.ports[0].message!, /declined/);
  assert.deepEqual(result.ports[0].processes, []);
  assert.equal(result.ports[1].processes[0].pid, 42);
});

test("rechecks host listeners before declaring an initially free port released", async () => {
  const f = fixture([server()]);
  f.runner.hostListener = async (port) => port === 3001 ? { pid: 99, name: "node.exe", protocol: "tcp", kind: "windows" } : null;
  const result = await reclaimPorts([3000, 3001], {
    timeoutMs: 250, alwaysConfirm: true,
    confirm: async () => true,
  }, f.runner);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.ports.map((report) => report.state), ["released", "host-occupied"]);
  assert.equal(result.ports[1].host?.pid, 99);
  assert.match(result.ports[1].message!, /Windows tcp listener/);
});

test("process disappearance during a prompt does not signal its old PID", async () => {
  const f = fixture([server()]);
  const result = await reclaimPorts([3000], { timeoutMs: 250, alwaysConfirm: true, confirm: async () => { f.setProcesses([]); return true; } }, f.runner);
  assert.equal(result.ok, true);
  assert.deepEqual(f.killed, []);
});

test("passes shutdown options and reports termination errors without success", async () => {
  const f = fixture([server()]);
  f.runner.terminate = async (_, options) => { assert.equal(options?.gracefulOnly, true); assert.equal(options?.timeoutMs, 50); assert.equal(options?.expectedIdentity, "test:42"); assert.equal(options?.expectedAgeMs, undefined); throw new Error("shutdown timed out"); };
  const result = await reclaimPorts([3000], { gracefulOnly: true, timeoutMs: 50 }, f.runner);
  assert.equal(result.ports[0].state, "failed");
  assert.match(result.ports[0].message!, /shutdown timed out/);
});

test("read-only doctor provides parent metadata and contains optional Docker failures", async () => {
  const f = fixture([server()]);
  f.runner.containers = async () => { throw new Error("Docker is not installed"); };
  const [report] = await inspectPorts([3000], { doctor: true, docker: true }, f.runner);
  assert.equal(report.processes[0].parent?.pid, 10);
  assert.match(report.warnings![0], /not installed/);
  assert.deepEqual(f.killed, []);
});

test("TCP selection leaves an unrelated UDP owner alive", async () => {
  const tcp = server(), udp = server(43);
  udp.sockets![0].protocol = "udp";
  const f = fixture([tcp, udp]);
  const result = await reclaimPorts([3000], { protocol: "tcp", timeoutMs: 250 }, f.runner);
  assert.equal(result.ok, true);
  assert.deepEqual(f.killed, [42]);
});

test("matching by name does not terminate other owners of the selected port", async () => {
  const other = { ...server(43), name: "python" };
  const f = fixture([server(), other]);
  const result = await reclaimPorts([3000], { match: /^node$/, timeoutMs: 250 }, f.runner);
  assert.equal(result.ok, false);
  assert.deepEqual(f.killed, [42]);
});

test("API validates inputs before discovery or termination", async () => {
  const f = fixture([server()]);
  await assert.rejects(reclaimPorts([0], {}, f.runner), /Invalid port/);
  await assert.rejects(reclaimPorts([3000], { timeoutMs: Infinity }, f.runner), /timeoutMs/);
  await assert.rejects(reclaimPorts([3000], { yes: true, alwaysConfirm: true }, f.runner), /cannot be combined/);
  await assert.rejects(inspectPorts([3000], { host: "example.org" } as Selection, f.runner), /IPv4 or IPv6/);
  assert.deepEqual(f.killed, []);
});

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  appendConflictHistory,
  clearConflictHistory,
  generateCompletion,
  parseArgs,
  parseConfig,
  readConflictHistory,
  runWithPort,
  suggestFreePort,
  summarizeConflictHistory,
  waitForReady,
  type ProcessRunner,
} from "../src/index.js";
import { main } from "../src/cli.js";

function makeRunner(overrides: Partial<ProcessRunner> = {}): ProcessRunner {
  return {
    discover: async () => [],
    discoverListening: async () => [],
    terminate: async () => {},
    probe: async () => "free",
    hostListener: async () => null,
    ...overrides,
  };
}

test("F30: generateCompletion produces scripts for bash, zsh, fish, and powershell", async () => {
  for (const shell of ["bash", "zsh", "fish", "powershell"] as const) {
    const out = generateCompletion(shell, ["web", "api"]);
    assert.ok(out.includes("port-reclaim"));
    assert.ok(out.includes("web"));
  }
  assert.equal(await main(["completion", "bash"]), 0);
});

test("F35: suggestFreePort skips ignored and occupied ports and never reserves", async () => {
  const runner = makeRunner({
    probe: async (port) => (port === 3001 ? "occupied" : "free"),
  });
  const result = await suggestFreePort({ startPort: 3000, ignore: [3000] }, runner);
  assert.equal(result.port, 3002);
  assert.ok(result.note.includes("does not reserve"));
});

test("F36: waitForReady detects a live local TCP listener", async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const ready = await waitForReady({ port, host: "127.0.0.1", protocol: "tcp", timeoutMs: 2000 });
    assert.equal(ready.ready, true);
    assert.equal(ready.status, "ready");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("F34: runWithPort prepares port and preserves child exit code", async () => {
  const parsed = parseArgs(["run", "--port", "3000", "--", "node", "-e", "process.exit(0)"]);
  assert.ok(parsed);
  assert.equal(parsed.subcommand, "run");
  assert.deepEqual(parsed.ports, [3000]);
  assert.deepEqual(parsed.runCommand, ["node", "-e", "process.exit(0)"]);

  const runner = makeRunner();
  const session = await runWithPort([3000], [process.execPath, "-e", "process.exit(0)"], {}, runner);
  assert.equal(session.exitCode, 0);
});

test("F37: parseConfig accepts declarative endpoint objects alongside numeric ports", () => {
  const cfg = parseConfig({
    ports: [3000, { port: 8080, protocol: "tcp", host: "127.0.0.1", label: "api" }],
    ignore: [5432],
    services: {
      web: [{ port: 5173, protocol: "tcp", label: "vite" }],
    },
  });
  assert.deepEqual(cfg.ports, [3000, 8080]);
  assert.deepEqual(cfg.services?.web, [5173]);
  assert.equal(cfg.endpoints?.length, 1);
  assert.equal(cfg.endpoints?.[0].label, "api");
  assert.deepEqual(cfg.serviceEndpoints?.web, [{ port: 5173, protocol: "tcp", label: "vite" }]);
});

test("F38: opt-in conflict history records redacted entries, summarizes, and clears", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave5-hist-"));
  try {
    await appendConflictHistory(dir, [
      { timestamp: "2026-11-29T00:00:00Z", port: 3000, state: "released", reasonCode: "RELEASED", ownerName: "node", cwd: dir },
    ]);
    const entries = await readConflictHistory(dir);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].cwd, "<CWD>");
    const summary = summarizeConflictHistory(entries);
    assert.equal(summary.totalEntries, 1);
    assert.equal(summary.byPort[3000], 1);
    await clearConflictHistory(dir);
    assert.equal((await readConflictHistory(dir)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

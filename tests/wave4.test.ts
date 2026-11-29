import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  buildSupportBundle,
  inferSupervisorHint,
  inspectAllListeners,
  MESSAGES,
  parseErrorText,
  redactPath,
  watchPorts,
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

test("F19/F20: watchPorts records ownership transitions and builds conflict timeline without terminating", async () => {
  let tick = 0;
  let terminated = false;
  const runner = makeRunner({
    discover: async (port) => {
      tick++;
      if (port !== 3000) return [];
      if (tick === 1) return [{ pid: 100, name: "node", identity: "id:100", ports: [3000] }];
      if (tick === 2) return [];
      return [{ pid: 101, name: "node", identity: "id:101", ports: [3000] }];
    },
    probe: async () => (tick === 2 ? "free" : "occupied"),
    parent: async () => ({ pid: 50, name: "nodemon" }),
    terminate: async () => { terminated = true; },
  });

  const result = await watchPorts([3000], { durationMs: 250, intervalMs: 60 }, runner);
  assert.equal(terminated, false);
  assert.ok(result.transitions.length >= 2);
  assert.ok(result.timeline.some((g) => g.name === "node" && g.distinctPids.length >= 1));
});

test("F21: inferSupervisorHint recognizes observed parent and process patterns", () => {
  const fromParent = inferSupervisorHint({
    pid: 123,
    name: "node",
    parent: { pid: 10, name: "nodemon" },
  });
  assert.equal(fromParent?.confidence, "observed-parent");
  assert.equal(fromParent?.supervisor, "nodemon");

  const fromName = inferSupervisorHint({ pid: 124, name: "uvicorn" });
  assert.equal(fromName?.confidence, "process-pattern");
  assert.equal(fromName?.supervisor, "python-asgi/wsgi");
});

test("F22: buildSupportBundle redacts cwd and home paths and excludes environment variables", async () => {
  const cwd = process.cwd();
  const runner = makeRunner({
    discover: async (port) => (port === 3000 ? [{ pid: 1, name: "node", cwd, identity: "id:1" }] : []),
  });
  const bundle = await buildSupportBundle([3000], { cwd }, runner);
  assert.equal(bundle.redaction.envExcluded, true);
  assert.equal(bundle.reports[0].processes[0].cwd, "<CWD>");
  assert.equal(redactPath(path.join(os.homedir(), ".ssh", "id_rsa"), cwd), `<HOME>${path.sep}.ssh${path.sep}id_rsa`);
});

test("F23: parseErrorText extracts local endpoints and rejects remote or ambiguous inputs", () => {
  const eaddr = parseErrorText("Error: listen EADDRINUSE: address already in use :::3000");
  assert.equal(eaddr?.port, 3000);
  assert.equal(eaddr?.host, "::");

  const localUrl = parseErrorText("Failed to connect to http://127.0.0.1:5173/api");
  assert.equal(localUrl?.port, 5173);
  assert.equal(localUrl?.host, "127.0.0.1");

  assert.equal(parseErrorText("https://example.com:8443/login"), undefined);
  assert.equal(parseErrorText("ports 3000 and 4000 are busy"), undefined);
  assert.equal(parseErrorText("rm -rf /"), undefined);
});

test("F24/F33: inspectAllListeners returns read-only overview with protection annotations and MESSAGES exposes labels", async () => {
  const runner = makeRunner({
    discoverListening: async () => [
      { pid: 10, name: "node", cwd: "/app", ports: [3000], sockets: [{ pid: 10, port: 3000, protocol: "tcp", address: "127.0.0.1" }] },
      { pid: 20, name: "postgres", cwd: "/db", ports: [5432], sockets: [{ pid: 20, port: 5432, protocol: "tcp", address: "127.0.0.1" }] },
    ],
  });
  const overview = await inspectAllListeners({}, runner);
  assert.equal(overview.totalListeners, 2);
  assert.equal(overview.listeners[1].dataService, true);
  assert.equal(await main(["inspect", "--all", "--json"], runner), 0);
  assert.equal(MESSAGES.labels.protected, "[PROTECTED]");
});

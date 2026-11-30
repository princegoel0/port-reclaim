import test from "node:test";
import assert from "node:assert/strict";
import {
  checkEnvironmentCapabilities,
  diagnoseNamespaceBind,
  inspectPorts,
  parseSsListeners,
  planReclaim,
  type DiscoveryProvider,
  type ProcessRunner,
} from "../src/index.js";
import { main } from "../src/cli.js";

test("F14/F15: batched discoverMany reduces discovery calls to 1 across 10 and 50 ports", async () => {
  let discoverCalls = 0;
  let discoverManyCalls = 0;
  const runner: ProcessRunner = {
    discover: async () => { discoverCalls++; return []; },
    discoverMany: async (ports) => {
      discoverManyCalls++;
      return new Map(ports.map((p) => [p, []]));
    },
    discoverListening: async () => [],
    terminate: async () => {},
    probe: async () => "free",
    hostListener: async () => null,
  };

  const ports10 = Array.from({ length: 10 }, (_, i) => 4000 + i);
  await inspectPorts(ports10, {}, runner);
  assert.equal(discoverManyCalls, 1);
  assert.equal(discoverCalls, 0);

  const ports50 = Array.from({ length: 50 }, (_, i) => 5000 + i);
  await planReclaim(ports50, { ignore: [5432, 6379] }, runner);
  // 1 call for requested ports + 1 call for ignored ports
  assert.equal(discoverManyCalls, 3);
  assert.equal(discoverCalls, 0);
});

test("F17: parseSsListeners parses TCP/UDP, IPv4/IPv6, and ignores rows without PID metadata", () => {
  const output = [
    'tcp   LISTEN 0      511          0.0.0.0:3000       0.0.0.0:*    users:(("node",pid=1234,fd=18))',
    'tcp   LISTEN 0      511             [::]:5173          [::]:*    users:(("vite",pid=2345,fd=20))',
    'udp   UNCONN 0      0          127.0.0.1:8125       0.0.0.0:*    users:(("statsd",pid=3456,fd=9))',
    'tcp   LISTEN 0      128          127.0.0.1:5432       0.0.0.0:*',
  ].join("\n");

  const rows = parseSsListeners(output);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { pid: 1234, port: 3000, protocol: "tcp", address: "0.0.0.0" });
  assert.deepEqual(rows[1], { pid: 2345, port: 5173, protocol: "tcp", address: "::" });
  assert.deepEqual(rows[2], { pid: 3456, port: 8125, protocol: "udp", address: "127.0.0.1" });
});

test("F16/F18: checkEnvironmentCapabilities and diagnoseNamespaceBind report structured diagnostics", async () => {
  const report = await checkEnvironmentCapabilities();
  assert.equal(report.platform, process.platform);
  assert.ok(report.capabilities.some((c) => c.name === "ipv4-loopback"));
  assert.equal(await main(["doctor", "--environment", "--json"]), 0);
  assert.equal(await main(["--environment"]), 2);

  const ns = diagnoseNamespaceBind(3000);
  assert.equal(ns.probeEndpoint, "*:3000/tcp+udp");
  assert.equal(ns.bindingScope, "wildcard");
});

test("F28: DiscoveryProvider contract shape is satisfied by custom providers", async () => {
  const provider: DiscoveryProvider = {
    name: "mock-provider",
    supportsPlatform: () => true,
    discoverListeners: async () => [{ pid: 99, port: 3000, protocol: "tcp", address: "127.0.0.1" }],
    checkCapability: async () => ({ name: "mock-provider", available: true }),
  };
  assert.equal(provider.supportsPlatform("linux"), true);
  assert.equal((await provider.discoverListeners()).length, 1);
  assert.equal((await provider.checkCapability()).available, true);
});

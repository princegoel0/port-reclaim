import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/args.js";

const EMPTY = { ports: [], help: false, version: false, yes: false, list: false, noColor: false, json: false };

test("parses multiple ports and deduplicates", () => {
  assert.deepEqual(parseArgs(["3000", "5173", "3000"]), { ...EMPTY, ports: [3000, 5173] });
});

test("parses flags", () => {
  assert.deepEqual(parseArgs(["-l", "--yes"]), { ...EMPTY, yes: true, list: true });
  assert.deepEqual(parseArgs(["--list", "-y", "-f"]), { ...EMPTY, yes: true, force: true, list: true });
  assert.deepEqual(parseArgs(["--help"]), { ...EMPTY, help: true });
  assert.deepEqual(parseArgs(["-v"]), { ...EMPTY, version: true });
  assert.deepEqual(parseArgs(["--no-color", "3000"]), { ...EMPTY, noColor: true, ports: [3000] });
});

test("parses --json", () => {
  assert.deepEqual(parseArgs(["--json", "3000"]), { ...EMPTY, json: true, ports: [3000] });
  assert.deepEqual(parseArgs(["-j", "3000"]), { ...EMPTY, json: true, ports: [3000] });
});

test("parses --match with a pattern", () => {
  assert.deepEqual(parseArgs(["--match", "next-server"]), { ...EMPTY, match: "next-server" });
  assert.deepEqual(parseArgs(["-m", "^node$"]), { ...EMPTY, match: "^node$" });
  assert.deepEqual(parseArgs(["--match=vue-cli"]), { ...EMPTY, match: "vue-cli" });
});

test("rejects invalid input", () => {
  assert.deepEqual(parseArgs(["abc"])?.services, ["abc"]);
  assert.equal(parseArgs(["0"]), undefined);
  assert.equal(parseArgs(["65536"]), undefined);
  assert.equal(parseArgs(["3000", "--nope"]), undefined);
  assert.equal(parseArgs(["-1"]), undefined);
  assert.equal(parseArgs(["--match"]), undefined);
  assert.equal(parseArgs(["--match", "--yes"]), undefined);
  assert.equal(parseArgs(["--match", "a", "--match", "b"]), undefined);
  assert.equal(parseArgs(["--match="]), undefined);
});

test("parses diagnostics, named services and explicit endpoint selection", () => {
  const options = parseArgs(["doctor", "web", "api", "--protocol=tcp", "--host", "::1", "--workspace", "../..", "--docker", "--json", "--check"]);
  assert.equal(options?.doctor, true);
  assert.equal(options?.docker, true);
  assert.equal(options?.check, true);
  assert.deepEqual(options?.services, ["web", "api"]);
  assert.equal(options?.host, "::1");
  assert.equal(options?.workspace, "../..");
  assert.equal(options?.protocol, "tcp");
});

test("validates shutdown and selection flags", () => {
  assert.equal(parseArgs(["3000", "--timeout", "5000", "--graceful-only", "--confirm"])?.timeoutMs, 5000);
  for (const args of [["--timeout", "0"], ["--timeout", "60001"], ["--timeout", "1.5"], ["--host", "localhost"], ["--protocol", "icmp"], ["--workspace"], ["--host=127.0.0.1", "--host=::1"]]) assert.equal(parseArgs(args), undefined);
});

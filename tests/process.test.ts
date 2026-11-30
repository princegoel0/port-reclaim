import test from "node:test";
import assert from "node:assert/strict";
import {
  parseEtime,
  parseNetstatListeners,
  parseNetstatPids,
  parsePipeTable,
  parsePsTable,
  parseUnixLsof,
  parseUnixLsofListeners,
  commandName,
  isProtectedService,
  isWslInfrastructure,
  refusalReason,
  usesNatNetworking,
  socketMatches,
  parseDockerContainers,
  dockerEndpoint,
  windowsTerminateScript,
  probePortState,
  isUnsupportedAddressFamily,
  isIdentitySafeForPlatform,
} from "../src/process.js";

test("endpoint selection distinguishes protocol, address family, and wildcards", () => {
  const row = { pid: 42, port: 3000, protocol: "tcp" as const, address: "127.0.0.1" };
  assert.equal(socketMatches(row, { protocol: "udp" }), false);
  assert.equal(socketMatches(row, { host: "127.0.0.2" }), false);
  assert.equal(socketMatches(row, { host: "0.0.0.0" }), true);
  assert.equal(socketMatches({ ...row, address: "0.0.0.0" }, { host: "127.0.0.1" }), true);
  assert.equal(socketMatches({ ...row, address: "::" }, { host: "127.0.0.1" }), false, "do not guess IPv6 dual-stack settings");
  assert.equal(socketMatches({ ...row, address: "::1" }, { host: "0:0:0:0:0:0:0:1" }), true);
  assert.equal(socketMatches({ ...row, address: "::ffff:127.0.0.1" }, { host: "127.0.0.1" }), true);
});

test("lsof retains local endpoints of connected UDP sockets and wildcard families", () => {
  assert.deepEqual(parseUnixLsofListeners("p42\ntIPv4\nn127.0.0.1:3000->127.0.0.1:4000\nn*:5000\ntIPv6\nn*:6000", "udp"), [
    { pid: 42, port: 3000, protocol: "udp", address: "127.0.0.1" },
    { pid: 42, port: 5000, protocol: "udp", address: "0.0.0.0" },
    { pid: 42, port: 6000, protocol: "udp", address: "::" },
  ]);
});

test("Windows termination pins the process handle before identity validation and Kill", () => {
  const script = windowsTerminateScript(123, { expectedIdentity: "windows:456" });
  const handle = script.indexOf("try { $null = $p.Handle }");
  const identity = script.indexOf("$p.StartTime.Ticks");
  const kill = script.indexOf("$p.Kill()");
  const wait = script.indexOf("$p.WaitForExit(10000)");
  assert.ok(handle >= 0 && identity > handle && kill > identity && wait > kill, script);
  assert.match(script, /Could not acquire process handle.*exit 2/);
  assert.doesNotMatch(script, /taskkill/i);
});

test("DOCKER_HOST takes precedence over DOCKER_CONTEXT", async () => {
  const originalHost = process.env.DOCKER_HOST;
  const originalContext = process.env.DOCKER_CONTEXT;
  try {
    process.env.DOCKER_HOST = "unix:///explicit/docker.sock";
    process.env.DOCKER_CONTEXT = "desktop-linux";
    assert.equal(await dockerEndpoint(async () => "unix:///context/docker.sock"), "unix:///explicit/docker.sock");
    delete process.env.DOCKER_HOST;
    assert.equal(await dockerEndpoint(async () => "unix:///context/docker.sock"), "unix:///context/docker.sock");
  } finally {
    if (originalHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = originalHost;
    if (originalContext === undefined) delete process.env.DOCKER_CONTEXT;
    else process.env.DOCKER_CONTEXT = originalContext;
  }
});

test("Docker inspection matches published host ports, protocol, and Compose labels", () => {
  const output = JSON.stringify({ id: "abc123", name: "/web", service: "frontend", project: "shop", ports: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "3000" }], "3000/udp": [{ HostIp: "127.0.0.1", HostPort: "4000" }] } });
  const [container] = parseDockerContainers(output, 3000, { protocol: "tcp" });
  assert.equal(container.name, "web");
  assert.equal(container.service, "frontend");
  assert.equal(container.project, "shop");
  assert.deepEqual(parseDockerContainers(output, 3000, { protocol: "udp" }), []);
  assert.deepEqual(parseDockerContainers(output, 80), [], "container port is not the host port");
});

test("parses lsof PID records", () => {
  assert.deepEqual(parseUnixLsof("p1234\ncnode\np5678\np1234\n"), [1234, 5678]);
});

test("parses ps etime durations", () => {
  assert.equal(parseEtime("45"), undefined);
  assert.equal(parseEtime("34:56"), 2096000);
  assert.equal(parseEtime("12:34:56"), 45296000);
  assert.equal(parseEtime("1-02:03:04"), 93784000);
  assert.equal(parseEtime(""), undefined);
  assert.equal(parseEtime("abc"), undefined);
  assert.equal(parseEtime("1:2:3:4"), undefined);
});

test("derives the command name from argv[0], not from the thread name", () => {
  assert.equal(commandName("/usr/bin/node -e require('net')"), "node");
  assert.equal(commandName("node server.js"), "node");
  assert.equal(commandName('"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --flag'), "Google Chrome");
  assert.equal(commandName("/usr/bin/docker-proxy"), "docker-proxy");
  assert.equal(commandName(""), "unknown");
});

test("parses one batched ps table with names and immutable start identities", () => {
  const output = [
    "  1234 01:02:03 Thu Nov 28 12:34:56 2026 /usr/bin/node -e require('net')",
    '  5678 45:00 Fri Nov 28 12:34:56 2026 "/opt/app/Google Chrome.app/Contents/MacOS/Google Chrome" --flag',
    "  99 00:05 Sat Nov 28 12:34:56 2026 MainThread",
    "  100 00:06 node server.js",
    "ps: unknown process 9999",
  ].join("\n");
  assert.deepEqual(parsePsTable(output), [
    { pid: 1234, name: "node", ageMs: 3723000, identity: "unix:Thu Nov 28 12:34:56 2026" },
    { pid: 5678, name: "Google Chrome", ageMs: 2700000, identity: "unix:Fri Nov 28 12:34:56 2026" },
    { pid: 99, name: "MainThread", ageMs: 5000, identity: "unix:Sat Nov 28 12:34:56 2026" },
    { pid: 100, name: "node", ageMs: 6000 },
  ]);
});

test("macOS second-resolution identities fail closed for very young processes", () => {
  assert.equal(isIdentitySafeForPlatform("darwin", "unix:Thu Nov 28 12:34:56 2026", 1999), false);
  assert.equal(isIdentitySafeForPlatform("darwin", "unix:Thu Nov 28 12:34:56 2026", 2000), true);
  assert.equal(isIdentitySafeForPlatform("darwin", "unix:Thu Nov 28 12:34:56 2026", undefined), false);
  assert.equal(isIdentitySafeForPlatform("linux", "linux:123", 0), true);
  assert.equal(isIdentitySafeForPlatform("win32", "windows:123", 0), true);
});

test("probe state is bounded when an endpoint never settles", async () => {
  const started = Date.now();
  const state = await probePortState(3000, { host: "127.0.0.1", protocol: "tcp" }, async () => new Promise(() => {}));
  assert.equal(state, "unknown");
  assert.ok(Date.now() - started < 2000, "a stuck probe must not hang discovery");
});

test("default probes ignore unsupported IPv6 while explicit IPv6 stays unverifiable", async () => {
  const probe = async (_port: number, _protocol: "tcp" | "udp", host: string) => host.includes(":") ? "unsupported" as const : "free" as const;
  assert.equal(await probePortState(3000, {}, probe), "free");
  assert.equal(await probePortState(3000, { host: "::1" }, probe), "unknown");
  assert.equal(await probePortState(3000, { host: "127.0.0.1" }, probe), "free");
  assert.equal(isUnsupportedAddressFamily("EAFNOSUPPORT", "::"), true);
  assert.equal(isUnsupportedAddressFamily("EADDRNOTAVAIL", "::1"), true);
  assert.equal(isUnsupportedAddressFamily("EACCES", "::"), false);
  assert.equal(isUnsupportedAddressFamily("EAFNOSUPPORT", "127.0.0.1"), false);
});

test("parses pipe-delimited process rows", () => {
  assert.deepEqual(parsePipeTable("7|node|1500.5||udp\r\n8|python|||\r\n9|node|10|windows:123|tcp\r\n10|redis-server|20|udp\r\n"), [
    { pid: 7, name: "node", ageMs: 1500.5, protocol: "udp" },
    { pid: 8, name: "python", ageMs: undefined, protocol: undefined },
    { pid: 9, name: "node", ageMs: 10, identity: "windows:123", protocol: "tcp" },
    { pid: 10, name: "redis-server", ageMs: 20, protocol: "udp" },
  ]);
});

test("drops PID 0, keeps PID 4 for the refusal layer, and deduplicates rows", () => {
  assert.deepEqual(parsePipeTable(["0|Idle|10||", "4|System|20||", "77|node|30|linux:99|", "77|node|30|linux:99|", "junk"].join("\r\n")), [
    { pid: 4, name: "System", ageMs: 20, protocol: undefined },
    { pid: 77, name: "node", ageMs: 30, identity: "linux:99", protocol: undefined },
  ]);
});

test("parses every listener from a full netstat table", () => {
  const output = [
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       4",
    "  TCP    127.0.0.1:3000         127.0.0.1:51234        ESTABLISHED     9999",
    "  TCP    [::]:5173              [::]:0                 LISTENING       2222",
    "  TCP    0.0.0.0:5173           0.0.0.0:0              LISTENING       2222",
    "  UDP    0.0.0.0:5353           *:*                                    3333",
    "  UDP    [::]:54321             *:*                                    0",
  ].join("\r\n");
  assert.deepEqual(parseNetstatListeners(output), [
    { pid: 4, port: 135, protocol: "tcp", address: "0.0.0.0" },
    { pid: 2222, port: 5173, protocol: "tcp", address: "::" },
    { pid: 2222, port: 5173, protocol: "tcp", address: "0.0.0.0" },
    { pid: 3333, port: 5353, protocol: "udp", address: "0.0.0.0" },
  ]);
});

test("parses grouped lsof field output into listeners", () => {
  const output = [
    "p4242",
    "n127.0.0.1:5432",
    "n[::1]:5432",
    "p77",
    "n*:3000",
    "n/tcp",
    "n/var/run/docker.sock",
  ].join("\n");
  assert.deepEqual(parseUnixLsofListeners(output, "tcp"), [
    { pid: 4242, port: 5432, protocol: "tcp", address: "127.0.0.1" },
    { pid: 4242, port: 5432, protocol: "tcp", address: "::1" },
    { pid: 77, port: 3000, protocol: "tcp", address: "*" },
  ]);
});

test("treats only mirrored networking as safe to trust the Linux view", () => {
  assert.equal(usesNatNetworking("nat", "Ubuntu", "Linux version 6.6"), true);
  assert.equal(usesNatNetworking("mirrored", "Ubuntu", "Linux version 6.6"), false);
  assert.equal(usesNatNetworking("", "Ubuntu", "Linux version 6.6"), true, "older WSL builds report no mode and only ever had NAT");
  assert.equal(usesNatNetworking("", undefined, "Linux version 6.6 (normal kernel)"), false, "not WSL at all");
  assert.equal(usesNatNetworking("nat", undefined, "6.6.0-microsoft-standard-WSL2"), true, "detected via /proc/version");
});

test("does not mistake WSL's own relay for a foreign Windows holder", () => {
  assert.equal(isWslInfrastructure("wslrelay"), true);
  assert.equal(isWslInfrastructure("WSLService"), true);
  assert.equal(isWslInfrastructure("node"), false);
  assert.equal(isWslInfrastructure("System"), false);
  assert.equal(isWslInfrastructure(""), false);
});

test("recognises data services that must never auto-kill", () => {
  assert.equal(isProtectedService("postgres"), true);
  assert.equal(isProtectedService("Redis-Server"), true);
  assert.equal(isProtectedService("  mysqld  "), true);
  assert.equal(isProtectedService("node"), false);
  assert.equal(isProtectedService("redis-cli"), false);
  assert.equal(isProtectedService("mongo"), false);
});

test("refuses Docker-named processes and operating-system PIDs", () => {
  assert.match(refusalReason(9, "docker-proxy") ?? "", /Docker/);
  assert.match(refusalReason(9, "vpnkit") ?? "", /Docker/);
  assert.match(refusalReason(4, "System") ?? "", /operating system/);
  assert.match(refusalReason(1, "systemd") ?? "", /operating system/);
  assert.equal(refusalReason(4242, "node"), undefined);
});

test("parses netstat TCP listeners and UDP sockets for an exact port", () => {
  const output = [
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1111",
    "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       2222",
    "  TCP    0.0.0.0:13000          0.0.0.0:0              LISTENING       3333",
    "  TCP    127.0.0.1:3000         127.0.0.1:51234        ESTABLISHED     4444",
    "  UDP    0.0.0.0:3000           *:*                                    5555",
    "  UDP    [::]:5353             *:*                                    6666",
  ].join("\r\n");
  assert.deepEqual(parseNetstatPids(output, 3000), [
    { pid: 2222, protocol: "tcp" },
    { pid: 5555, protocol: "udp" },
  ]);
});

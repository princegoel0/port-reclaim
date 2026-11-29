import { execFile } from "node:child_process";
import { promisify } from "node:util";
import process from "node:process";
import { readFile } from "node:fs/promises";
import net from "node:net";
import dgram from "node:dgram";
import pidCwd from "pid-cwd";

const execFileAsync = promisify(execFile);

export type Protocol = "tcp" | "udp";

export type PortState = "free" | "occupied" | "unknown";
export type ProbeResult = PortState | "unsupported";

export interface Selection { protocol?: Protocol; host?: string }
export interface TerminateOptions { timeoutMs?: number; gracefulOnly?: boolean; expectedIdentity?: string; expectedAgeMs?: number; signal?: AbortSignal }
export interface ParentProcess { pid: number; name: string }
export interface DockerContainer { id: string; name: string; service?: string; project?: string; port: number; protocol: Protocol; host: string }

export interface PortProcess {
  pid: number;
  name: string;
  cwd?: string;
  identity?: string;
  protocol?: Protocol;
  ageMs?: number;
  ports?: number[];
  refusal?: string;
  alwaysConfirm?: boolean;
  sockets?: ListenerRow[];
  parent?: ParentProcess;
}

export interface HostListener {
  pid: number;
  protocol: Protocol;
  name: string;
  kind: "windows";
}

export interface ProviderCapability {
  name: string;
  available: boolean;
  detail?: string;
}

export interface DiscoveryProvider {
  name: string;
  supportsPlatform(platform: NodeJS.Platform): boolean;
  discoverListeners(): Promise<ListenerRow[]>;
  checkCapability(): Promise<ProviderCapability>;
}

export interface ProcessRunner {
  discover(port: number, selection?: Selection): Promise<PortProcess[]>;
  discoverMany?(ports: number[], selection?: Selection): Promise<Map<number, PortProcess[]>>;
  discoverListening(match: RegExp, selection?: Selection): Promise<PortProcess[]>;
  terminate(pid: number, options?: TerminateOptions): Promise<void>;
  identity?(pid: number): Promise<string | undefined>;
  probe(port: number, selection?: Selection): Promise<PortState>;
  hostListener(port: number, selection?: Selection): Promise<HostListener | null>;
  parent?(pid: number): Promise<ParentProcess | undefined>;
  containers?(port: number, selection?: Selection): Promise<DockerContainer[]>;
}

export interface ListenerRow {
  pid: number;
  port: number;
  protocol: Protocol;
  address?: string;
}

const DOCKER_PROCESS = /docker|vpnkit/i;
const SYSTEM_PID_CEILING = 4;

// Data services can legitimately run with their working directory inside a project, which is
// the exact condition the same-directory auto-kill shortcut trusts. They never auto-kill.
const PROTECTED_SERVICES = new Set(["postgres", "postmaster", "mysqld", "mariadbd", "mongod", "redis-server", "memcached", "etcd"]);

export function isProtectedService(name: string): boolean {
  return PROTECTED_SERVICES.has(name.trim().toLowerCase());
}

export function refusalReason(pid: number, name: string): string | undefined {
  if (DOCKER_PROCESS.test(name)) {
    return "it appears to be a Docker process — stop the container instead (for example 'docker stop <container>').";
  }
  if (pid <= SYSTEM_PID_CEILING) {
    return `PID ${pid} and below belong to the operating system itself — stop the service that owns the port instead.`;
  }
  return undefined;
}

export function parseUnixLsof(output: string): number[] {
  return [...new Set([...output.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])))];
}

export function parseEtime(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const dayParts = trimmed.split("-");
  const days = dayParts.length === 2 ? Number(dayParts[0]) : 0;
  const units = (dayParts.length === 2 ? dayParts[1] : dayParts[0]).split(":");
  if (dayParts.length > 2 || (units.length !== 2 && units.length !== 3) || units.some((unit) => !/^\d+$/.test(unit)) || !Number.isInteger(days)) {
    return undefined;
  }
  const numbers = units.map(Number);
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (numbers.length === 3) {
    [hours, minutes, seconds] = numbers;
  } else {
    [minutes, seconds] = numbers;
  }
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

export function parseNetstatListeners(output: string): ListenerRow[] {
  const rows: ListenerRow[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    const protocol = columns[0]?.toUpperCase();
    if (protocol !== "TCP" && protocol !== "UDP") continue;
    if (protocol === "TCP" && columns[3]?.toUpperCase() !== "LISTENING") continue;
    const port = Number(columns[1]?.split(":").at(-1));
    const pid = Number(columns.at(-1));
    if (!Number.isInteger(port) || port <= 0 || !Number.isInteger(pid) || pid <= 0) continue;
    const address = columns[1].slice(0, columns[1].lastIndexOf(":")).replace(/^\[|\]$/g, "");
    const key = `${pid}:${port}:${protocol}:${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ pid, port, protocol: protocol.toLowerCase() as Protocol, address });
  }
  return rows;
}

export function parseUnixLsofListeners(output: string, protocol: Protocol): ListenerRow[] {
  const rows: ListenerRow[] = [];
  const seen = new Set<string>();
  let pid = 0;
  let family = "";
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      family = "";
      continue;
    }
    if (line.startsWith("t")) { family = line.slice(1); continue; }
    if (!line.startsWith("n") || !Number.isInteger(pid) || pid <= 0) continue;
    const endpoint = line.slice(1).split("->")[0];
    const port = Number(endpoint.split(":").at(-1));
    if (!Number.isInteger(port) || port <= 0) continue;
    let address = endpoint.slice(0, endpoint.lastIndexOf(":")).replace(/^\[|\]$/g, "");
    if (address === "*" && family === "IPv4") address = "0.0.0.0";
    if (address === "*" && family === "IPv6") address = "::";
    const key = `${pid}:${port}:${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ pid, port, protocol, address });
  }
  return rows;
}

export interface NetstatPid {
  pid: number;
  protocol: Protocol;
}

export function parseNetstatPids(output: string, port: number): NetstatPid[] {
  const results: NetstatPid[] = [];
  const seen = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    const protocol = columns[0]?.toUpperCase();
    if (protocol !== "TCP" && protocol !== "UDP") continue;
    if (columns[1]?.split(":").at(-1) !== String(port)) continue;
    if (protocol === "TCP" && columns[3]?.toUpperCase() !== "LISTENING") continue;
    const pid = Number(columns.at(-1));
    if (Number.isInteger(pid) && pid > 0 && !seen.has(pid)) {
      seen.add(pid);
      results.push({ pid, protocol: protocol.toLowerCase() as Protocol });
    }
  }
  return results;
}

export interface ProcessRow {
  pid: number;
  name: string;
  ageMs?: number;
  identity?: string;
  protocol?: Protocol;
}

function readProtocol(value: string | undefined): Protocol | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "tcp" || normalized === "udp") return normalized;
  return undefined;
}

function readAge(value: string | undefined): number | undefined {
  const ageMs = Number(value);
  return Number.isFinite(ageMs) && ageMs > 0 ? ageMs : undefined;
}

export function parsePipeTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  const seen = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const columns = line.trim().split("|");
    if (columns.length < 2) continue;
    const pid = Number(columns[0]);
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    const modern = columns.length >= 5;
    const rawIdentity = columns[3]?.trim();
    const identity = modern && !readProtocol(rawIdentity) ? rawIdentity : undefined;
    const protocol = readProtocol(modern ? columns[4] : columns[3]);
    rows.push({ pid, name: columns[1].trim() || "unknown", ageMs: readAge(columns[2]), ...(identity ? { identity } : {}), protocol });
  }
  return rows;
}

export function parsePsTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  const seen = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    // pid and etime are single tokens; lstart is five C-locale tokens; args must be last because
    // procps truncates any earlier args column to a fixed width.
    const match = /^\s*(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(line);
    const legacy = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    const parsed = match ?? legacy;
    if (!parsed) continue;
    const pid = Number(parsed[1]);
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    rows.push({
      pid,
      name: commandName(match ? match[4] : legacy![3]),
      ageMs: parseEtime(parsed[2]),
      ...(match ? { identity: `unix:${match[3].trim().replace(/\s+/g, " ")}` } : {}),
    });
  }
  return rows;
}

// The command name comes from argv[0], not from ps's comm/ucomm columns: macOS truncates the
// path in comm to 16 characters, and Node 24 renames its main thread so comm reports
// "MainThread" on Linux. Neither would match the name-based protection rules.
export function commandName(args: string): string {
  const trimmed = args.trim();
  if (!trimmed) return "unknown";
  const quoted = trimmed.startsWith('"');
  const first = quoted ? (/"([^"]*)"/.exec(trimmed)?.[1] ?? "") : (trimmed.split(/\s+/)[0] ?? "");
  const segments = first.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? "unknown";
}

async function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    const result = await execFileAsync(command, args, { windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024, env });
    return result.stdout;
  } catch (error) {
    const processError = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (processError.code === "ENOENT") {
      throw new Error(`Required system command '${command}' was not found.`);
    }
    // lsof uses exit 1 for no matching sockets; other failures must stay visible.
    if (command === "lsof" && String(processError.code) === "1" && !processError.stderr?.trim()) return "";
    if (command === "ps" && String(processError.code) === "1" && !processError.stderr?.trim()) return processError.stdout ?? "";
    const detail = processError.stderr?.trim() || processError.message;
    throw new Error(`Command '${command}' failed: ${detail}`);
  }
}

function byPid(rows: ProcessRow[]): Map<number, ProcessRow> {
  return new Map(rows.map((row) => [row.pid, row]));
}

function powershell(script: string): Promise<string> {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

async function processNames(pids: number[]): Promise<Map<number, ProcessRow>> {
  if (pids.length === 0) return new Map();
  if (process.platform === "win32") {
    return byPid(parsePipeTable(await powershell(windowsNamesScript(pids))));
  }
  // args last: procps truncates any earlier args column to a fixed width. comm/ucomm are not
  // usable as names - macOS cuts the path at 16 characters and Node 24 renames its main thread,
  // which would silently defeat every name-based protection rule.
  const rows = parsePsTable(await run("ps", ["-ww", "-p", pids.join(","), "-o", "pid=,etime=,lstart=,args="], { ...process.env, LC_ALL: "C" }));
  if (process.platform === "linux") {
    await Promise.all(rows.map(async (row) => { row.identity = await linuxProcessIdentity(row.pid); }));
  }
  return byPid(rows);
}

function windowsNameLoop(protocol: string): string {
  // StartTime is local-time, so compare against Now rather than UtcNow or the age comes out negative.
  // Ticks are an immutable identity; age is only display metadata.
  return `foreach ($id in $pids) { $proc = Get-Process -Id $id; if ($proc) { $age = ''; $identity = ''; try { $age = [DateTime]::Now.Subtract($proc.StartTime).TotalMilliseconds; $identity = "windows:$($proc.StartTime.Ticks)" } catch { }; Write-Output "$id|$($proc.ProcessName)|$age|$identity|${protocol}" } else { Write-Output "$id|unknown|||${protocol}" } }`;
}

function windowsNamesScript(pids: number[]): string {
  return [`$pids = @(${pids.join(",")})`, windowsNameLoop("")].join("; ");
}

export function parseSsListeners(output: string): ListenerRow[] {
  const rows: ListenerRow[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    const netid = cols[0]?.toLowerCase();
    if (netid !== "tcp" && netid !== "udp") continue;
    const state = cols[1]?.toUpperCase();
    if (netid === "tcp" && state !== "LISTEN") continue;
    const local = cols[4];
    if (!local) continue;
    const lastColon = local.lastIndexOf(":");
    if (lastColon <= 0) continue;
    const port = Number(local.slice(lastColon + 1));
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const rawAddr = local.slice(0, lastColon).replace(/^\[|\]$/g, "").split("%")[0];
    const pidMatches = [...line.matchAll(/pid=(\d+)/g)];
    if (!pidMatches.length) continue;
    for (const match of pidMatches) {
      const pid = Number(match[1]);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      const key = `${pid}:${port}:${netid}:${rawAddr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ pid, port, protocol: netid, ...(rawAddr ? { address: rawAddr } : {}) });
    }
  }
  return rows;
}

async function listUnixSockets(): Promise<ListenerRow[]> {
  try {
    const tcp = await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fptn"]);
    const udp = await run("lsof", ["-nP", "-iUDP", "-Fptn"]);
    return [...parseUnixLsofListeners(tcp, "tcp"), ...parseUnixLsofListeners(udp, "udp")];
  } catch (error) {
    if (process.platform === "linux" && (error as Error).message.includes("'lsof' was not found")) {
      const ssOutput = await run("ss", ["-H", "-tulnp"]);
      return parseSsListeners(ssOutput);
    }
    throw error;
  }
}

export function socketMatches(socket: ListenerRow, selection: Selection = {}): boolean {
  if (selection.protocol && socket.protocol !== selection.protocol) return false;
  if (!selection.host) return true;
  const host = normalizeAddress(selection.host);
  const address = normalizeAddress(socket.address ?? "");
  if (!address) return false;
  // Socket tables do not expose IPV6_V6ONLY. Do not guess that an IPv6
  // wildcard owns an IPv4 conflict: the bind probe reports unresolved cases.
  if (address === "*") return false;
  if (address === "::") return net.isIP(host) === 6;
  if (host === "::") return net.isIP(address) === 6;
  if (host === "0.0.0.0") return net.isIP(address) === 4;
  return address === host || (address === "0.0.0.0" && net.isIP(host) === 4);
}

function normalizeAddress(value: string): string {
  if (net.isIP(value) === 6) {
    const [address, scope] = value.split("%");
    const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/i.exec(canonical);
    if (mapped) {
      const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
      return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    }
    return scope ? `${canonical}%${scope}` : canonical;
  }
  return value;
}

async function socketTable(): Promise<ListenerRow[]> {
  return process.platform === "win32"
    ? parseNetstatListeners(await run("netstat.exe", ["-ano"]))
    : listUnixSockets();
}

async function describeSockets(rows: ListenerRow[], pids: number[]): Promise<PortProcess[]> {
  const infos = await processNames(pids);
  return Promise.all(pids.map(async (pid) => {
    const sockets = rows.filter((row) => row.pid === pid);
    const info = infos.get(pid);
    const name = info?.name ?? "unknown";
    return {
      pid, name, ageMs: info?.ageMs, identity: info?.identity,
      protocol: sockets.some((row) => row.protocol === "tcp") ? "tcp" as const : "udp" as const,
      ports: [...new Set(sockets.map((row) => row.port))].sort((a, b) => a - b),
      sockets,
      cwd: await pidCwd(pid).catch(() => undefined) ?? undefined,
      refusal: refusalReason(pid, name),
      alwaysConfirm: isProtectedService(name) || name === "unknown",
    };
  }));
}

async function discoverListening(match: RegExp, selection: Selection = {}): Promise<PortProcess[]> {
  const rows = await socketTable();
  const pids = [...new Set(rows.filter((row) => socketMatches(row, selection)).map((row) => row.pid))];
  return (await describeSockets(rows, pids)).filter((entry) => {
    match.lastIndex = 0;
    return match.test(entry.name);
  });
}

export function isUnsupportedAddressFamily(code: string | undefined, host: string): boolean {
  return net.isIP(host) === 6 && (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL");
}

const PROBE_TIMEOUT_MS = 1000;

function probePort(port: number, protocol: Protocol, host: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const sockets = new Set<net.Socket>();
    const finish = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const failed = (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") finish("occupied");
      else if (isUnsupportedAddressFamily(error.code, host)) finish("unsupported");
      else finish("unknown");
    };
    if (protocol === "tcp") {
      const server = net.createServer();
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.destroy();
      });
      server.once("error", failed);
      server.once("listening", () => server.close(() => finish("free")));
      timer = setTimeout(() => {
        for (const socket of sockets) socket.destroy();
        server.close(() => finish("unknown"));
      }, PROBE_TIMEOUT_MS);
      server.listen({ port, host, ipv6Only: net.isIP(host) === 6 });
    } else {
      const socket = dgram.createSocket(net.isIP(host) === 6 ? "udp6" : "udp4");
      socket.once("error", (error) => { try { socket.close(); } catch { /* bind never opened the socket */ } failed(error); });
      socket.once("listening", () => socket.close(() => finish("free")));
      timer = setTimeout(() => { try { socket.close(); } catch { /* bind never opened the socket */ } finish("unknown"); }, PROBE_TIMEOUT_MS);
      socket.bind(port, host);
    }
  });
}

async function boundedProbe(port: number, protocol: Protocol, host: string, probe: (port: number, protocol: Protocol, host: string) => Promise<ProbeResult>): Promise<ProbeResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      probe(port, protocol, host),
      new Promise<ProbeResult>((resolve) => { timer = setTimeout(() => resolve("unknown"), PROBE_TIMEOUT_MS); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function probePortState(port: number, selection: Selection = {}, probe: (port: number, protocol: Protocol, host: string) => Promise<ProbeResult> = probePort): Promise<PortState> {
  const protocols: Protocol[] = selection.protocol ? [selection.protocol] : ["tcp", "udp"];
  // Windows can allow a wildcard bind alongside an address-specific listener.
  // Check loopback explicitly as well; discovery covers other visible bindings.
  const hosts = selection.host ? [selection.host] : ["0.0.0.0", "127.0.0.1", "::", "::1"];
  let unknown = false;
  for (const protocol of protocols) for (const host of hosts) {
    const state = await boundedProbe(port, protocol, host, probe);
    if (state === "occupied") return state;
    if (state === "unsupported") {
      // An explicitly selected IPv6 endpoint must remain verifiable. During default discovery,
      // an OS without IPv6 simply has fewer applicable endpoints to check.
      if (selection.host) unknown = true;
      continue;
    }
    if (state === "unknown") unknown = true;
  }
  return unknown ? "unknown" : "free";
}

export function usesNatNetworking(networkingMode: string, distroName: string | undefined, procVersion: string): boolean {
  if (!distroName && !/microsoft/i.test(procVersion)) return false;
  const mode = networkingMode.trim().toLowerCase();
  // WSL builds without the flag only ever offered NAT, so an unknown mode is treated as NAT.
  return mode === "" || mode === "nat";
}

let wslNat: boolean | undefined;

async function wslinfoMode(): Promise<string> {
  try {
    return (await run("wslinfo", ["--networking-mode"])).trim();
  } catch {
    return "";
  }
}

async function detectWslNat(): Promise<boolean> {
  if (wslNat !== undefined) return wslNat;
  wslNat = false;
  if (process.platform === "linux") {
    const version = await readFile("/proc/version", "utf8").catch(() => "");
    if (version || process.env.WSL_DISTRO_NAME) {
      wslNat = usesNatNetworking(await wslinfoMode(), process.env.WSL_DISTRO_NAME, version);
    }
  }
  return wslNat;
}

// wslrelay is WSL's own localhost-forwarding helper: it appears on the Windows side as a
// listener for a port a WSL process is serving, so treating it as a foreign holder is wrong.
export function isWslInfrastructure(name: string): boolean {
  return /^wsl/i.test(name.trim());
}

async function windowsProcessName(pid: number): Promise<string> {
  try {
    const output = await run("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
    return /^"([^"]+)"/.exec(output.trim())?.[1] ?? "";
  } catch {
    return "";
  }
}

// Under NAT, a Windows listener is invisible to lsof/ss and does not block binding, so the
// port reads as free while Windows still answers localhost. These PIDs belong to a different
// namespace and are reported only — they must never reach terminate().
async function hostListener(port: number, selection: Selection = {}): Promise<HostListener | null> {
  if (!(await detectWslNat())) return null;
  let output: string;
  try {
    output = await run("netstat.exe", ["-ano"]);
  } catch {
    return null;
  }
  const entry = parseNetstatListeners(output).find((row) => row.port === port && socketMatches(row, selection));
  if (!entry) return null;
  const name = await windowsProcessName(entry.pid);
  if (isWslInfrastructure(name)) return null;
  return { pid: entry.pid, protocol: entry.protocol, name, kind: "windows" };
}

async function linuxProcessIdentity(pid: number): Promise<string | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? `linux:${startTime}` : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function unixProcessIdentity(pid: number): Promise<string | undefined> {
  const output = await run("ps", ["-ww", "-p", String(pid), "-o", "lstart="], { ...process.env, LC_ALL: "C" });
  const value = output.trim().replace(/\s+/g, " ");
  return value ? `unix:${value}` : undefined;
}

async function windowsProcessIdentity(pid: number): Promise<string | undefined> {
  const output = await powershell(`$ErrorActionPreference = 'SilentlyContinue'; $p = Get-Process -Id ${pid}; if ($p) { try { Write-Output $p.StartTime.Ticks } catch { } }`);
  const value = output.trim();
  return value && /^\d+$/.test(value) ? `windows:${value}` : undefined;
}

export function windowsTerminateScript(pid: number, options: TerminateOptions): string {
  if (options.expectedIdentity && !/^windows:\d+$/.test(options.expectedIdentity)) throw new Error("Invalid Windows process identity.");
  const expected = options.expectedIdentity ?? "";
  const graceful = options.gracefulOnly ? "$true" : "$false";
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
    "if ($null -eq $p) { exit 0 }",
    "$ErrorActionPreference = 'Stop'",
    // Get-Process is lazy: force the handle open before reading identity so Kill cannot reopen
    // a recycled PID later. Failure must stop execution, not fall through with an unpinned PID.
    "try { $null = $p.Handle } catch { [Console]::Error.WriteLine('Could not acquire process handle.'); exit 2 }",
    "try { $identity = 'windows:' + $p.StartTime.Ticks } catch { [Console]::Error.WriteLine('Could not establish process identity.'); exit 2 }",
    `if ('${expected}' -and $identity -ne '${expected}') { [Console]::Error.WriteLine('PID ${pid} changed process identity before termination; it was not signalled.'); exit 3 }`,
    `if (${graceful}) { [Console]::Error.WriteLine('Graceful-only termination is unavailable for Windows console processes. Stop the server in its original terminal.'); exit 4 }`,
    "try { $p.Kill(); if (-not $p.WaitForExit(10000)) { [Console]::Error.WriteLine('Process did not exit after termination.'); exit 5 } } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }",
  ].join("; ");
}

async function windowsTerminate(pid: number, options: TerminateOptions): Promise<void> {
  // Keep the Process object and its pinned handle between the identity read and Kill. A separate
  // taskkill invocation would leave a PID-reuse window between those operations.
  await powershell(windowsTerminateScript(pid, options));
}

async function processIdentity(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") return linuxProcessIdentity(pid);
  if (process.platform === "win32") return windowsProcessIdentity(pid);
  return unixProcessIdentity(pid);
}

export function isIdentitySafeForPlatform(platform: NodeJS.Platform, identity: string | undefined, ageMs: number | undefined): boolean {
  // macOS ps lstart has one-second resolution. A replacement started in the same second can
  // share the token, so refuse targets younger than two seconds rather than claim uniqueness.
  return platform !== "darwin" || !identity?.startsWith("unix:") || (ageMs !== undefined && ageMs >= 2000);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function parent(pid: number): Promise<ParentProcess | undefined> {
  try {
    const output = process.platform === "win32"
      ? await powershell(`$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { Write-Output $p.ParentProcessId }`)
      : await run("ps", ["-p", String(pid), "-o", "ppid="]);
    const parentPid = Number(output.trim());
    if (!Number.isInteger(parentPid) || parentPid <= 0) return undefined;
    const info = (await processNames([parentPid])).get(parentPid);
    return { pid: parentPid, name: info?.name ?? "unknown" };
  } catch { return undefined; }
}

/** Parse only selected inspect fields; never return container environment or command secrets. */
export function parseDockerContainers(output: string, port: number, selection: Selection = {}): DockerContainer[] {
  const result: DockerContainer[] = [];
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const entry = JSON.parse(line) as { id: string; name: string; service?: string; project?: string; ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null> };
    for (const [key, bindings] of Object.entries(entry.ports ?? {})) {
      const protocol = key.split("/")[1];
      if (protocol !== "tcp" && protocol !== "udp") continue;
      for (const binding of bindings ?? []) {
        if (Number(binding.HostPort) !== port || !socketMatches({ pid: 0, port, protocol, address: binding.HostIp }, selection)) continue;
        result.push({ id: entry.id, name: entry.name.replace(/^\//, ""), service: entry.service || undefined, project: entry.project || undefined, port, protocol, host: binding.HostIp });
      }
    }
  }
  return result;
}

export async function dockerEndpoint(inspect: () => Promise<string> = () => run("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])): Promise<string> {
  // Docker CLI gives DOCKER_HOST precedence over the selected context.
  return process.env.DOCKER_HOST || (await inspect()).trim();
}

async function containers(port: number, selection: Selection = {}): Promise<DockerContainer[]> {
  // Only inspect a local daemon: a remote Docker context cannot explain a local binding.
  const endpoint = await dockerEndpoint();
  if (!/^(unix:\/\/|npipe:\/\/)/.test(endpoint)) throw new Error("Docker diagnostics require a local unix or named-pipe endpoint; remote contexts are not inspected.");
  const dockerArgs = ["--host", endpoint];
  const env = { ...process.env, DOCKER_CONTEXT: undefined };
  // Inspect host mappings explicitly: published container and host ports may differ.
  const ids = (await run("docker", [...dockerArgs, "ps", "--quiet"], env)).trim().split(/\s+/).filter(Boolean);
  if (!ids.length) return [];
  if (ids.some((id) => !/^[a-f0-9]+$/i.test(id))) throw new Error("Docker returned an invalid container ID.");
  const format = '{"id":{{json .Id}},"name":{{json .Name}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"ports":{{json .NetworkSettings.Ports}}}';
  return parseDockerContainers(await run("docker", [...dockerArgs, "inspect", "--format", format, ...ids], env), port, selection);
}

export function createProcessRunner(): ProcessRunner {
  const runner: ProcessRunner = {
    async discover(port, selection = {}) {
      const rows = await socketTable();
      const pids = [...new Set(rows.filter((row) => row.port === port && socketMatches(row, selection)).map((row) => row.pid))];
      return describeSockets(rows, pids);
    },
    async discoverMany(ports, selection = {}) {
      const rows = await socketTable();
      const portSet = new Set(ports);
      const pids = [...new Set(rows.filter((row) => portSet.has(row.port) && socketMatches(row, selection)).map((row) => row.pid))];
      const processes = await describeSockets(rows, pids);
      const byPort = new Map<number, PortProcess[]>();
      for (const port of portSet) byPort.set(port, []);
      for (const proc of processes) {
        for (const port of portSet) {
          // When a provider reports sockets, honour the selection against them; falling back to the
          // bare port list would file an owner under a port whose protocol or address was excluded.
          const matches = proc.sockets?.length
            ? proc.sockets.some((s) => s.port === port && socketMatches(s, selection))
            : (proc.ports?.includes(port) ?? false);
          if (matches) byPort.get(port)!.push(proc);
        }
      }
      return byPort;
    },
    discoverListening,
    async terminate(pid, options = {}) {
      if (!Number.isInteger(pid) || pid <= SYSTEM_PID_CEILING || pid === process.pid) throw new Error("Refusing to signal an operating-system PID or port-reclaim itself.");
      const timeoutMs = options.timeoutMs ?? 2000;
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new Error("timeoutMs must be between 1 and 60000.");
      if (process.platform === "win32") {
        await windowsTerminate(pid, options);
        return;
      }
      const currentIdentity = await (runner.identity ? runner.identity(pid) : processIdentity(pid));
      if (process.platform === "darwin" && !options.expectedIdentity) {
        throw new Error(`macOS termination requires expectedIdentity from discovery; PID ${pid} was not signalled.`);
      }
      if (options.expectedIdentity && currentIdentity !== options.expectedIdentity) {
        if (!currentIdentity) return;
        throw new Error(`PID ${pid} changed process identity before termination; it was not signalled.`);
      }
      if (!isIdentitySafeForPlatform(process.platform, options.expectedIdentity, options.expectedAgeMs)) {
        throw new Error(`PID ${pid} is too new for safe macOS identity verification; it was not signalled.`);
      }
      try { process.kill(pid, "SIGTERM"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; throw error; }
      const deadline = Date.now() + timeoutMs;
      while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
      if (!alive(pid)) return;
      if (options.gracefulOnly) throw new Error(`PID ${pid} did not exit gracefully within ${timeoutMs} ms; it was not force-killed.`);
      const beforeKill = await (runner.identity ? runner.identity(pid) : processIdentity(pid));
      // The original process may have exited and its PID been recycled while we waited.
      if (beforeKill !== currentIdentity) return;
      if (!beforeKill) throw new Error(`Could not establish PID ${pid}'s process identity; it was not force-killed.`);
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    },
    identity: processIdentity,
    probe: probePortState,
    hostListener,
    parent,
    containers,
  };
  return runner;
}

import path from "node:path";
import { realpath } from "node:fs/promises";
import { isIP } from "node:net";
import { loadConfig } from "./config.js";
import { createProcessRunner, isProtectedService, refusalReason, socketMatches, type DockerContainer, type HostListener, type PortProcess, type ProcessRunner, type Selection, type TerminateOptions } from "./process.js";

export interface InspectOptions extends Selection {
  cwd?: string;
  workspace?: string;
  ignore?: number[];
  doctor?: boolean;
  docker?: boolean;
}
export interface ReclaimOptions extends InspectOptions, TerminateOptions {
  match?: RegExp;
  yes?: boolean;
  alwaysConfirm?: boolean;
  confirm?: (entry: PortProcess, ports: number[]) => Promise<boolean>;
}
export type ReportState = "free" | "occupied" | "invisible" | "unverifiable" | "protected" | "host-occupied" | "released" | "declined" | "refused" | "restarted" | "failed";
export interface PortReport {
  port: number;
  state: ReportState;
  processes: PortProcess[];
  host: HostListener | null;
  message?: string;
  containers?: DockerContainer[];
  warnings?: string[];
}
export interface ReclaimResult { ok: boolean; ports: PortReport[] }

function validate(ports: number[], options: InspectOptions): void {
  for (const port of [...ports, ...(options.ignore ?? [])]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${port}.`);
  }
  if (options.protocol !== undefined && options.protocol !== "tcp" && options.protocol !== "udp") throw new Error("protocol must be tcp or udp.");
  if (options.host !== undefined && !isIP(options.host)) throw new Error("host must be an IPv4 or IPv6 address.");
}

export async function sameDirectory(left: string | undefined, right: string): Promise<boolean> {
  if (!left) return false;
  const canonical = async (value: string) => {
    const resolved = await realpath(value).catch(() => path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return await canonical(left) === await canonical(right);
}

async function inspect(port: number, options: InspectOptions, ignored: Set<number>, runner: ProcessRunner): Promise<PortReport> {
  if (ignored.has(port)) return { port, state: "protected", processes: [], host: null, message: `Port ${port} is protected by .reclaimignore or config — skipped.` };
  const processes = await runner.discover(port, options);
  let state: ReportState = "occupied";
  let host: HostListener | null = null;
  if (!processes.length) {
    const probe = await runner.probe(port, options);
    state = probe === "free" ? "free" : probe === "occupied" ? "invisible" : "unverifiable";
    if (probe === "free") {
      host = await runner.hostListener(port, options);
      if (host) state = "host-occupied";
    }
  }
  const report: PortReport = { port, state, processes, host };
  if (options.doctor && runner.parent) {
    report.processes = await Promise.all(processes.map(async (entry) => ({ ...entry, parent: await runner.parent!(entry.pid) })));
  }
  if (options.docker) {
    try {
      if (!runner.containers) throw new Error("Docker diagnostics are unavailable in this runner.");
      report.containers = await runner.containers(port, options);
    } catch (error) { report.warnings = [(error as Error).message]; }
  }
  return report;
}

/** Read-only reports. Configuration protections are loaded automatically. */
export async function inspectPorts(ports: number[], options: InspectOptions = {}, runner: ProcessRunner = createProcessRunner()): Promise<PortReport[]> {
  validate(ports, options);
  const config = await loadConfig(options.cwd ?? process.cwd(), options.workspace);
  const ignored = new Set([...config.ignore, ...(options.ignore ?? [])]);
  const results: PortReport[] = [];
  for (const port of new Set(ports)) results.push(await inspect(port, options, ignored, runner));
  return results;
}

async function refreshOwners(report: PortReport, options: ReclaimOptions, runner: ProcessRunner): Promise<void> {
  report.processes = await runner.discover(report.port, options);
  if (report.processes.length === 0 && await runner.probe(report.port, options) === "free") {
    report.host = await runner.hostListener(report.port, options);
  }
}

async function verify(report: PortReport, options: ReclaimOptions, runner: ProcessRunner): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 2000);
  let freeSince: number | undefined;
  // Check known address-specific bindings as well as wildcard/default probes.
  // A wildcard bind alone can succeed alongside a specific listener on Windows.
  const endpoints = report.processes.flatMap((entry) => entry.sockets ?? []).filter((socket) => socket.port === report.port && socketMatches(socket, options) && socket.address && socket.address !== "*");
  do {
    let state = await runner.probe(report.port, options);
    if (state === "free") for (const endpoint of endpoints) {
      state = await runner.probe(report.port, { protocol: endpoint.protocol, host: endpoint.address });
      if (state !== "free") break;
    }
    if (state === "free") {
      freeSince ??= Date.now();
      if (Date.now() - freeSince >= Math.min(150, options.timeoutMs ?? 2000)) {
        // A replacement may bind a different local address than the old owner.
        if ((await runner.discover(report.port, options)).length) break;
        const host = await runner.hostListener(report.port, options);
        if (host) {
          report.state = "host-occupied";
          report.host = host;
          report.processes = [];
          report.message = `Port ${report.port} is free inside WSL, but a Windows ${host.protocol} listener '${host.name}' (PID ${host.pid}) holds the host port.`;
          return;
        }
        report.state = "released";
        return;
      }
    } else {
      freeSince = undefined;
      if (state === "unknown") {
        report.state = "unverifiable";
        report.message = `Port ${report.port} could not be verified after termination.`;
        return;
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
  } while (true);
  const current = await runner.discover(report.port, options);
  const previous = new Set(report.processes.map((entry) => entry.pid));
  const newOwner = current.find((entry) => !previous.has(entry.pid));
  const replacement = previous.size > 0 ? newOwner : undefined;
  report.state = replacement ? "restarted" : "occupied";
  report.message = replacement
    ? `Port ${report.port} is now held by ${replacement.name} (PID ${replacement.pid}). A watcher or supervisor may have restarted it. Stop it in its original terminal; the replacement was not killed.`
    : newOwner
      ? `Port ${report.port} became occupied during reclamation by ${newOwner.name} (PID ${newOwner.pid}); that process was not killed.`
      : `Port ${report.port} did not stay verifiably free within ${options.timeoutMs ?? 2000} ms.`;
  if (replacement && runner.parent) replacement.parent = await runner.parent(replacement.pid);
  report.processes = current;
}

/** Policy-aware reclamation. No terminal prompts: foreign/data-service processes are
 * declined unless a confirm callback or yes is supplied. Refusals always win. */
export async function reclaimPorts(ports: number[], options: ReclaimOptions = {}, runner: ProcessRunner = createProcessRunner()): Promise<ReclaimResult> {
  validate(ports, options);
  if (options.yes && options.alwaysConfirm) throw new Error("yes and alwaysConfirm cannot be combined.");
  const timeout = options.timeoutMs ?? 2000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60000) throw new Error("timeoutMs must be between 1 and 60000.");
  const config = await loadConfig(options.cwd ?? process.cwd(), options.workspace);
  const ignored = new Set([...config.ignore, ...(options.ignore ?? [])]);
  const reports: PortReport[] = [];
  for (const port of new Set(ports)) reports.push(await inspect(port, options, ignored, runner));
  const candidates = new Map<number, { entry: PortProcess; reports: PortReport[] }>();
  for (const report of reports) for (const entry of report.processes) {
    if (options.match) { options.match.lastIndex = 0; if (!options.match.test(entry.name)) continue; }
    const candidate = candidates.get(entry.pid);
    if (candidate) candidate.reports.push(report);
    else candidates.set(entry.pid, { entry, reports: [report] });
  }
  // Protection probes intentionally ignore the user's protocol/address selection.
  // Killing a PID closes ALL its sockets, including ones outside that selection.
  const protectedPids = new Set<number>();
  for (const port of ignored) for (const entry of await runner.discover(port)) protectedPids.add(entry.pid);
  const failed = new Set<PortReport>();
  for (const { entry, reports: affected } of candidates.values()) {
    const block = (state: ReportState, message: string) => {
      for (const report of affected) { report.state = state; report.message = message; failed.add(report); }
    };
    const refusal = entry.refusal ?? refusalReason(entry.pid, entry.name);
    if (refusal || entry.pid === process.pid) { block("refused", `Refusing to kill ${entry.name} (PID ${entry.pid}) — ${refusal ?? "this is port-reclaim itself."}`); continue; }
    if (protectedPids.has(entry.pid) || entry.ports?.some((port) => ignored.has(port))) {
      block("protected", `Skipping ${entry.name} (PID ${entry.pid}) — it holds a protected port.`); continue;
    }
    const selectedPorts = affected.map((report) => report.port);
    const requestedPorts = reports.map((report) => report.port);
    const automatic = !options.alwaysConfirm && !entry.alwaysConfirm && !isProtectedService(entry.name) && entry.name !== "unknown" && await sameDirectory(entry.cwd, options.cwd ?? process.cwd());
    if (!(options.yes || automatic || await options.confirm?.(entry, entry.ports ?? selectedPorts))) {
      block("declined", `Termination of ${entry.name} (PID ${entry.pid}) was declined.`); continue;
    }
    try {
      // Refresh after a potentially long prompt. A process may have released one requested port
      // while retaining another, so inspect every affected port and terminate once for the
      // remaining set. Never signal a PID that no longer owns any requested socket.
      const freshEntries: PortProcess[] = [];
      for (const port of requestedPorts) {
        const fresh = (await runner.discover(port, options)).find((item) => item.pid === entry.pid);
        if (fresh) {
          freshEntries.push(fresh);
          const report = reports.find((item) => item.port === port);
          if (report && !affected.includes(report)) affected.push(report);
        }
      }
      const fresh = freshEntries[0];
      if (!fresh) continue;
      if (!entry.identity || !fresh.identity || freshEntries.some((item) => item.identity !== fresh.identity)) {
        block("refused", `PID ${entry.pid} could not be matched to a stable process identity; inspect it again.`);
        continue;
      }
      if (entry.identity !== fresh.identity || fresh.name !== entry.name || fresh.cwd !== entry.cwd || fresh.refusal || fresh.ports?.some((port) => ignored.has(port))) {
        block("refused", `PID ${entry.pid} changed identity or protection while awaiting termination; inspect it again.`); continue;
      }
      for (const port of ignored) {
        if ((await runner.discover(port)).some((item) => item.pid === entry.pid)) throw new Error(`PID ${entry.pid} now holds protected port ${port}; it was not terminated.`);
      }
      await runner.terminate(entry.pid, { ...options, expectedIdentity: fresh.identity, expectedAgeMs: fresh.ageMs });
    } catch (error) { block("failed", (error as Error).message); }
  }
  for (const report of reports) {
    // A confirmation or shutdown opens a race window for every requested port, including one
    // that was initially free. Re-inspect all of them so an unrelated new owner cannot leave a
    // stale "free" report and a false-success result.
    if (report.state === "protected") continue;
    if (candidates.size === 0 && report.state !== "free") continue;
    if (failed.has(report)) {
      await refreshOwners(report, options, runner);
      continue;
    }
    await verify(report, options, runner);
  }
  return { ok: reports.every((report) => ["free", "released", "host-occupied"].includes(report.state)), ports: reports };
}

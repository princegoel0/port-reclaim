import { isIP } from "node:net";
import { loadConfig, resolveEndpointSelection, type EndpointTarget } from "./config.js";
import { createProcessRunner, socketMatches, type DockerContainer, type HostListener, type PortProcess, type ProcessRunner, type Selection, type TerminateOptions } from "./process.js";
import {
  abortableDelay,
  emitEvent,
  evaluateProcessPolicy,
  explainNextSteps,
  formatImpactSummary,
  REPORT_SCHEMA_VERSION,
  ReclaimCancelledError,
  resolvePolicyMode,
  sameDirectory,
  type PlanAction,
  type PolicyMode,
  type ReasonCode,
  type ReclaimEvent,
} from "./policy.js";

export { sameDirectory, REPORT_SCHEMA_VERSION, ReclaimCancelledError, explainNextSteps };
export type { PlanAction, PolicyMode, ReasonCode, ReclaimEvent };

export interface InspectOptions extends Selection {
  cwd?: string;
  workspace?: string;
  profile?: string;
  worktreeKey?: string;
  endpoints?: EndpointTarget[];
  ignore?: number[];
  doctor?: boolean;
  docker?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: ReclaimEvent) => void;
}
export interface PlanOptions extends InspectOptions {
  yes?: boolean;
  alwaysConfirm?: boolean;
  sameProjectOnly?: boolean;
  match?: RegExp;
}
export interface ReclaimOptions extends InspectOptions, TerminateOptions {
  match?: RegExp;
  yes?: boolean;
  alwaysConfirm?: boolean;
  sameProjectOnly?: boolean;
  confirm?: (entry: PortProcess, ports: number[]) => Promise<boolean>;
}
export type ObservedState = "free" | "occupied" | "invisible" | "unverifiable" | "host-occupied";
export type ReportState = ObservedState | "protected" | "released" | "declined" | "refused" | "restarted" | "failed";
export interface PortReport {
  port: number;
  state: ReportState;
  observedState?: ObservedState;
  protected?: boolean;
  reasonCode?: ReasonCode;
  processes: PortProcess[];
  host: HostListener | null;
  message?: string;
  nextSteps?: string[];
  containers?: DockerContainer[];
  warnings?: string[];
}
export interface PlanPortReport extends PortReport {
  action: PlanAction;
  reasonCode: ReasonCode;
  reason: string;
  affectedPorts: number[];
  observedAt: string;
}
export interface PlanResult {
  schemaVersion: number;
  ok: boolean;
  observedAt: string;
  policy: PolicyMode;
  ports: PlanPortReport[];
}
export interface ReclaimResult {
  schemaVersion?: number;
  ok: boolean;
  ports: PortReport[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function checkAborted(signal: AbortSignal | undefined, phase: string, ports: PortReport[], onEvent?: (event: ReclaimEvent) => void): void {
  if (!signal?.aborted) return;
  emitEvent(onEvent, { type: "cancelled", phase, completedPorts: ports.map((p) => p.port), timestamp: nowIso() });
  throw new ReclaimCancelledError(phase, { schemaVersion: REPORT_SCHEMA_VERSION, ok: false, ports });
}

function validate(ports: number[], options: InspectOptions): void {
  for (const port of [...ports, ...(options.ignore ?? [])]) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${port}.`);
  }
  if (options.protocol !== undefined && options.protocol !== "tcp" && options.protocol !== "udp") throw new Error("protocol must be tcp or udp.");
  if (options.host !== undefined && !isIP(options.host)) throw new Error("host must be an IPv4 or IPv6 address.");
}

function selectionsFor(ports: number[], options: InspectOptions, endpoints: EndpointTarget[] | undefined): Map<number, Selection> {
  return new Map(ports.map((port) => [port, resolveEndpointSelection(port, endpoints, options)]));
}

function withSelection(options: InspectOptions, selection: Selection): InspectOptions {
  return { ...options, protocol: selection.protocol, host: selection.host };
}

async function prefetchPorts(
  ports: number[],
  selections: Map<number, Selection>,
  options: InspectOptions,
  runner: ProcessRunner,
): Promise<Map<number, PortProcess[]> | undefined> {
  if (!runner.discoverMany) return undefined;
  const groups = new Map<string, { ports: number[]; selection: Selection }>();
  for (const port of ports) {
    const selection = selections.get(port) ?? {};
    const key = `${selection.protocol ?? ""}|${selection.host ?? ""}`;
    const group = groups.get(key) ?? { ports: [], selection };
    group.ports.push(port);
    groups.set(key, group);
  }
  const prefetched = new Map<number, PortProcess[]>();
  for (const group of groups.values()) {
    const found = await runner.discoverMany(group.ports, group.selection);
    for (const port of group.ports) prefetched.set(port, found.get(port) ?? []);
  }
  return prefetched;
}

async function observedReasonCode(state: ObservedState, processes: PortProcess[], cwd: string): Promise<ReasonCode> {
  switch (state) {
    case "free": return "PORT_FREE";
    case "invisible": return "OWNER_NOT_VISIBLE";
    case "unverifiable": return "UNVERIFIABLE_BIND";
    case "host-occupied": return "HOST_OCCUPIED";
    case "occupied": {
      if (!processes.length) return "OWNER_NOT_VISIBLE";
      for (const entry of processes) {
        if (!await sameDirectory(entry.cwd, cwd)) return "FOREIGN_PROJECT";
      }
      return "SAME_PROJECT";
    }
  }
}

async function inspect(
  port: number,
  options: InspectOptions,
  selection: Selection,
  ignored: Set<number>,
  runner: ProcessRunner,
  prefetched?: Map<number, PortProcess[]>,
  parentCache?: Map<number, Promise<import("./process.js").ParentProcess | undefined>>,
): Promise<PortReport> {
  const selected = withSelection(options, selection);
  const isProtected = ignored.has(port);
  const processes = prefetched?.get(port) ?? await runner.discover(port, selected);
  let observedState: ObservedState = "occupied";
  let host: HostListener | null = null;
  if (!processes.length) {
    const probe = await runner.probe(port, selected);
    observedState = probe === "free" ? "free" : probe === "occupied" ? "invisible" : "unverifiable";
    if (probe === "free") {
      host = await runner.hostListener(port, selected);
      if (host) observedState = "host-occupied";
    }
  }
  const state: ReportState = isProtected ? "protected" : observedState;
  const reasonCode: ReasonCode = isProtected ? "PROTECTED_PORT" : await observedReasonCode(observedState, processes, options.cwd ?? process.cwd());
  const report: PortReport = {
    port,
    state,
    observedState,
    protected: isProtected,
    reasonCode,
    processes,
    host,
    ...(isProtected ? { message: `Port ${port} is protected by .reclaimignore or config — skipped.` } : {}),
  };
  const steps = explainNextSteps(reasonCode, { port, host });
  if (steps.length) report.nextSteps = steps;
  if (options.doctor && runner.parent) {
    report.processes = await Promise.all(processes.map(async (entry) => {
      let parentPromise = parentCache?.get(entry.pid);
      if (!parentPromise) {
        parentPromise = runner.parent!(entry.pid);
        parentCache?.set(entry.pid, parentPromise);
      }
      return { ...entry, parent: await parentPromise };
    }));
  }
  if (options.docker) {
    try {
      if (!runner.containers) throw new Error("Docker diagnostics are unavailable in this runner.");
      report.containers = await runner.containers(port, selected);
    } catch (error) { report.warnings = [(error as Error).message]; }
  }
  return report;
}

/** Read-only reports. Configuration protections are loaded automatically. */
export async function inspectPorts(ports: number[], options: InspectOptions = {}, runner: ProcessRunner = createProcessRunner()): Promise<PortReport[]> {
  validate(ports, options);
  const uniquePorts = [...new Set(ports)];
  const results: PortReport[] = [];
  checkAborted(options.signal, "preflight", results, options.onEvent);
  const config = await loadConfig(options.cwd ?? process.cwd(), options.workspace, options.profile, options.worktreeKey);
  const ignored = new Set([...config.ignore, ...(options.ignore ?? [])]);
  emitEvent(options.onEvent, { type: "discovery-started", ports: uniquePorts, timestamp: nowIso() });
  const selections = selectionsFor(uniquePorts, options, options.endpoints ?? config.endpoints);
  const prefetched = await prefetchPorts(uniquePorts, selections, options, runner);
  const parentCache = new Map<number, Promise<import("./process.js").ParentProcess | undefined>>();
  for (const port of uniquePorts) {
    checkAborted(options.signal, "discovery", results, options.onEvent);
    results.push(await inspect(port, options, selections.get(port) ?? {}, ignored, runner, prefetched, parentCache));
  }
  emitEvent(options.onEvent, { type: "discovery-completed", ports: uniquePorts, timestamp: nowIso() });
  return results;
}

async function discoverProtectedPids(ignored: Set<number>, runner: ProcessRunner, signal?: AbortSignal): Promise<Set<number>> {
  const protectedPids = new Set<number>();
  if (!ignored.size) return protectedPids;
  // A truncated protected-PID set would let a PID that holds an ignored port be terminated, so an
  // abort during this scan cancels the operation instead of returning partial protection data.
  if (signal?.aborted) throw new ReclaimCancelledError("protection-probe");
  if (runner.discoverMany) {
    const map = await runner.discoverMany([...ignored]);
    if (signal?.aborted) throw new ReclaimCancelledError("protection-probe");
    for (const entries of map.values()) for (const entry of entries) protectedPids.add(entry.pid);
    return protectedPids;
  }
  for (const port of ignored) {
    if (signal?.aborted) throw new ReclaimCancelledError("protection-probe");
    for (const entry of await runner.discover(port)) protectedPids.add(entry.pid);
  }
  if (signal?.aborted) throw new ReclaimCancelledError("protection-probe");
  return protectedPids;
}

/** Read-only dry-run plan using the exact same policy evaluator as reclaimPorts. */
export async function planReclaim(ports: number[], options: PlanOptions = {}, runner: ProcessRunner = createProcessRunner()): Promise<PlanResult> {
  validate(ports, options);
  const policy = resolvePolicyMode(options);
  const uniquePorts = [...new Set(ports)];
  const planPorts: PlanPortReport[] = [];
  checkAborted(options.signal, "preflight", planPorts, options.onEvent);
  const cwd = options.cwd ?? process.cwd();
  const config = await loadConfig(cwd, options.workspace, options.profile, options.worktreeKey);
  const ignored = new Set([...config.ignore, ...(options.ignore ?? [])]);
  const observedAt = nowIso();

  emitEvent(options.onEvent, { type: "discovery-started", ports: uniquePorts, timestamp: nowIso() });
  const selections = selectionsFor(uniquePorts, options, options.endpoints ?? config.endpoints);
  const prefetched = await prefetchPorts(uniquePorts, selections, options, runner);
  const parentCache = new Map<number, Promise<import("./process.js").ParentProcess | undefined>>();
  const reports: PortReport[] = [];
  for (const port of uniquePorts) {
    checkAborted(options.signal, "discovery", reports, options.onEvent);
    reports.push(await inspect(port, options, selections.get(port) ?? {}, ignored, runner, prefetched, parentCache));
  }
  emitEvent(options.onEvent, { type: "discovery-completed", ports: uniquePorts, timestamp: nowIso() });

  checkAborted(options.signal, "policy", reports, options.onEvent);
  const protectedPids = await discoverProtectedPids(ignored, runner, options.signal);

  for (const report of reports) {
    if (report.state === "protected") {
      const planEntry: PlanPortReport = {
        ...report,
        action: "would-refuse",
        reasonCode: "PROTECTED_PORT",
        reason: report.message ?? `Port ${report.port} is protected by configuration.`,
        affectedPorts: [report.port],
        observedAt,
      };
      emitEvent(options.onEvent, { type: "decision-made", port: report.port, action: planEntry.action, reasonCode: planEntry.reasonCode, timestamp: nowIso() });
      planPorts.push(planEntry);
      continue;
    }

    if (report.processes.length === 0) {
      const obs = report.observedState ?? "free";
      const code = await observedReasonCode(obs, [], cwd);
      const action: PlanAction = obs === "free" ? "no-action" : "would-refuse";
      const reason = obs === "free"
        ? `Port ${report.port} is free.`
        : obs === "host-occupied"
          ? `Port ${report.port} is held by a Windows host listener.`
          : obs === "invisible"
            ? `Port ${report.port} is held by a process port-reclaim cannot see.`
            : `Port ${report.port} could not be verified.`;
      const planEntry: PlanPortReport = {
        ...report,
        action,
        reasonCode: code,
        reason,
        affectedPorts: [report.port],
        observedAt,
      };
      emitEvent(options.onEvent, { type: "decision-made", port: report.port, action, reasonCode: code, timestamp: nowIso() });
      planPorts.push(planEntry);
      continue;
    }

    // Evaluate all owners on this port; if any is refused or needs confirmation, reflect the
    // strictest outcome rather than stopping at the first one.
    const matching = options.match
      ? report.processes.filter((entry) => { options.match!.lastIndex = 0; return options.match!.test(entry.name); })
      : report.processes;
    const rank: Record<PlanAction, number> = { "no-action": 0, "would-reclaim": 1, "would-confirm": 2, "would-refuse": 3 };
    let chosenAction: PlanAction = "would-reclaim";
    let chosenCode: ReasonCode = "SAME_PROJECT";
    let chosenReason = "";
    const affectedSet = new Set<number>([report.port]);
    const stepSet = new Set<string>(report.nextSteps ?? []);

    for (const entry of matching) {
      const decision = await evaluateProcessPolicy(entry, { cwd, policy, ignored, protectedPids });
      const impact = formatImpactSummary(entry, [report.port], decision.reason);
      for (const p of impact.affectedPorts) affectedSet.add(p);
      for (const s of explainNextSteps(decision.reasonCode, { port: report.port, host: report.host, entry })) stepSet.add(s);
      if (rank[decision.action] >= rank[chosenAction]) {
        chosenAction = decision.action;
        chosenCode = decision.reasonCode;
        chosenReason = decision.reason;
      }
    }

    if (matching.length < report.processes.length) {
      // A real run only terminates owners that match --match, so the others keep the port bound
      // and verification reports it occupied. The plan has to say the same thing.
      const skipped = report.processes.filter((entry) => !matching.includes(entry)).map((entry) => `${entry.name} (PID ${entry.pid})`);
      chosenAction = "would-refuse";
      chosenCode = "STILL_OCCUPIED";
      chosenReason = `Port ${report.port} is also held by ${skipped.join(", ")}, which does not match --match '${options.match?.source}' and would keep the port occupied.`;
    }

    const planEntry: PlanPortReport = {
      ...report,
      action: chosenAction,
      reasonCode: chosenCode,
      reason: chosenReason,
      affectedPorts: [...affectedSet].sort((a, b) => a - b),
      observedAt,
      ...(stepSet.size ? { nextSteps: [...stepSet] } : {}),
    };
    emitEvent(options.onEvent, { type: "decision-made", port: report.port, pid: matching[0]?.pid, action: chosenAction, reasonCode: chosenCode, timestamp: nowIso() });
    planPorts.push(planEntry);
  }

  // One PID terminated for any reason releases every port it holds, so the blast radius shown for
  // a port has to be the union across the whole plan rather than the sockets of a single report.
  const portsByPid = new Map<number, Set<number>>();
  for (const entry of planPorts) {
    for (const process of entry.processes) {
      const held = portsByPid.get(process.pid) ?? new Set<number>();
      for (const port of process.ports ?? [entry.port]) held.add(port);
      for (const port of entry.affectedPorts) held.add(port);
      portsByPid.set(process.pid, held);
    }
  }
  for (const entry of planPorts) {
    const union = new Set(entry.affectedPorts);
    for (const process of entry.processes) for (const port of portsByPid.get(process.pid) ?? []) union.add(port);
    entry.affectedPorts = [...union].sort((a, b) => a - b);
  }

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    ok: planPorts.every((p) => p.action === "no-action" || p.action === "would-reclaim"),
    observedAt,
    policy,
    ports: planPorts,
  };
}

async function refreshOwners(report: PortReport, options: ReclaimOptions, selection: Selection, runner: ProcessRunner): Promise<void> {
  const selected = withSelection(options, selection);
  report.processes = await runner.discover(report.port, selected);
  if (report.processes.length === 0 && await runner.probe(report.port, selected) === "free") {
    report.host = await runner.hostListener(report.port, selected);
  }
}

async function verify(report: PortReport, options: ReclaimOptions, selection: Selection, runner: ProcessRunner): Promise<void> {
  const selected = withSelection(options, selection);
  emitEvent(options.onEvent, { type: "verification-started", port: report.port, timestamp: nowIso() });
  const deadline = Date.now() + (options.timeoutMs ?? 2000);
  let freeSince: number | undefined;
  // Check known address-specific bindings as well as wildcard/default probes.
  // A wildcard bind alone can succeed alongside a specific listener on Windows.
  const endpoints = report.processes.flatMap((entry) => entry.sockets ?? []).filter((socket) => socket.port === report.port && socketMatches(socket, selected) && socket.address && socket.address !== "*");
  do {
    if (options.signal?.aborted) throw new ReclaimCancelledError("verification");
    let state = await runner.probe(report.port, selected);
    if (state === "free") for (const endpoint of endpoints) {
      state = await runner.probe(report.port, { protocol: endpoint.protocol, host: endpoint.address });
      if (state !== "free") break;
    }
    if (state === "free") {
      freeSince ??= Date.now();
      if (Date.now() - freeSince >= Math.min(150, options.timeoutMs ?? 2000)) {
        // A replacement may bind a different local address than the old owner.
        if ((await runner.discover(report.port, selected)).length) break;
        const host = await runner.hostListener(report.port, selected);
        if (host) {
          report.state = "host-occupied";
          report.reasonCode = "HOST_OCCUPIED";
          report.host = host;
          report.processes = [];
          report.message = `Port ${report.port} is free inside WSL, but a Windows ${host.protocol} listener '${host.name}' (PID ${host.pid}) holds the host port.`;
          report.nextSteps = explainNextSteps("HOST_OCCUPIED", { port: report.port, host });
          emitEvent(options.onEvent, { type: "verification-completed", port: report.port, state: report.state, reasonCode: report.reasonCode, timestamp: nowIso() });
          return;
        }
        report.state = "released";
        report.reasonCode = "RELEASED";
        emitEvent(options.onEvent, { type: "verification-completed", port: report.port, state: report.state, reasonCode: report.reasonCode, timestamp: nowIso() });
        return;
      }
    } else {
      freeSince = undefined;
      if (state === "unknown") {
        report.state = "unverifiable";
        report.reasonCode = "UNVERIFIABLE_BIND";
        report.message = `Port ${report.port} could not be verified after termination.`;
        report.nextSteps = explainNextSteps("UNVERIFIABLE_BIND", { port: report.port });
        emitEvent(options.onEvent, { type: "verification-completed", port: report.port, state: report.state, reasonCode: report.reasonCode, timestamp: nowIso() });
        return;
      }
    }
    if (Date.now() >= deadline) break;
    await abortableDelay(Math.min(50, Math.max(1, deadline - Date.now())), options.signal);
  } while (true);
  const current = await runner.discover(report.port, selected);
  const previous = new Set(report.processes.map((entry) => entry.pid));
  const newOwner = current.find((entry) => !previous.has(entry.pid));
  const replacement = previous.size > 0 ? newOwner : undefined;
  report.state = replacement ? "restarted" : "occupied";
  report.reasonCode = replacement ? "REPLACEMENT_DETECTED" : "STILL_OCCUPIED";
  report.message = replacement
    ? `Port ${report.port} is now held by ${replacement.name} (PID ${replacement.pid}). A watcher or supervisor may have restarted it. Stop it in its original terminal; the replacement was not killed.`
    : newOwner
      ? `Port ${report.port} became occupied during reclamation by ${newOwner.name} (PID ${newOwner.pid}); that process was not killed.`
      : `Port ${report.port} did not stay verifiably free within ${options.timeoutMs ?? 2000} ms.`;
  const steps = explainNextSteps(report.reasonCode, { port: report.port, entry: replacement ?? newOwner });
  if (steps.length) report.nextSteps = steps;
  if (replacement && runner.parent) replacement.parent = await runner.parent(replacement.pid);
  report.processes = current;
  emitEvent(options.onEvent, { type: "verification-completed", port: report.port, state: report.state, reasonCode: report.reasonCode, timestamp: nowIso() });
}

/** Policy-aware reclamation. No terminal prompts: foreign/data-service processes are
 * declined unless a confirm callback or yes is supplied. Refusals always win. */
export async function reclaimPorts(ports: number[], options: ReclaimOptions = {}, runner: ProcessRunner = createProcessRunner()): Promise<ReclaimResult> {
  validate(ports, options);
  const policy = resolvePolicyMode(options);
  const timeout = options.timeoutMs ?? 2000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 60000) throw new Error("timeoutMs must be between 1 and 60000.");

  const uniquePorts = [...new Set(ports)];
  const reports: PortReport[] = [];
  checkAborted(options.signal, "preflight", reports, options.onEvent);

  const cwd = options.cwd ?? process.cwd();
  const config = await loadConfig(cwd, options.workspace, options.profile, options.worktreeKey);
  const ignored = new Set([...config.ignore, ...(options.ignore ?? [])]);

  emitEvent(options.onEvent, { type: "discovery-started", ports: uniquePorts, timestamp: nowIso() });
  const selections = selectionsFor(uniquePorts, options, options.endpoints ?? config.endpoints);
  const prefetched = await prefetchPorts(uniquePorts, selections, options, runner);
  for (const port of uniquePorts) {
    checkAborted(options.signal, "discovery", reports, options.onEvent);
    reports.push(await inspect(port, options, selections.get(port) ?? {}, ignored, runner, prefetched));
  }
  emitEvent(options.onEvent, { type: "discovery-completed", ports: uniquePorts, timestamp: nowIso() });

  const candidates = new Map<number, { entry: PortProcess; reports: PortReport[] }>();
  for (const report of reports) {
    if (report.state === "protected") continue;
    for (const entry of report.processes) {
      if (options.match) { options.match.lastIndex = 0; if (!options.match.test(entry.name)) continue; }
      const candidate = candidates.get(entry.pid);
      if (candidate) candidate.reports.push(report);
      else candidates.set(entry.pid, { entry, reports: [report] });
    }
  }
  // Protection probes intentionally ignore the user's protocol/address selection.
  // Killing a PID closes ALL its sockets, including ones outside that selection.
  checkAborted(options.signal, "protection-probe", reports, options.onEvent);
  const protectedPids = await discoverProtectedPids(ignored, runner, options.signal);

  const failed = new Set<PortReport>();
  for (const { entry, reports: affected } of candidates.values()) {
    checkAborted(options.signal, "policy", reports, options.onEvent);
    const block = (state: ReportState, message: string, reasonCode: ReasonCode) => {
      const steps = explainNextSteps(reasonCode, { port: affected[0]?.port, entry });
      for (const report of affected) {
        report.state = state;
        report.reasonCode = reasonCode;
        report.message = message;
        if (steps.length) report.nextSteps = steps;
        failed.add(report);
      }
    };

    const decision = await evaluateProcessPolicy(entry, { cwd, policy, ignored, protectedPids });
    emitEvent(options.onEvent, {
      type: "decision-made",
      port: affected[0]?.port ?? 0,
      pid: entry.pid,
      action: decision.action,
      reasonCode: decision.reasonCode,
      timestamp: nowIso(),
    });

    if (decision.refused) {
      const state: ReportState = decision.reasonCode === "PROTECTED_PROCESS_PORT" ? "protected" : "refused";
      block(state, decision.reason, decision.reasonCode);
      continue;
    }

    if (policy === "same-project-only" && !decision.automatic) {
      block("declined", decision.reason, "DECLINED_SAME_PROJECT_ONLY");
      continue;
    }

    const selectedPorts = affected.map((report) => report.port);
    const requestedPorts = reports.map((report) => report.port);
    const impact = formatImpactSummary(entry, selectedPorts, decision.reason);
    const approvedPortSet = new Set(impact.affectedPorts);

    if (!decision.automatic) {
      if (!options.confirm) {
        block("declined", `Termination of ${entry.name} (PID ${entry.pid}) was declined.`, "DECLINED_NONINTERACTIVE");
        continue;
      }
      emitEvent(options.onEvent, { type: "confirmation-requested", pid: entry.pid, ports: impact.affectedPorts, reasonCode: decision.reasonCode, timestamp: nowIso() });
      const approved = await options.confirm(entry, impact.affectedPorts);
      emitEvent(options.onEvent, { type: "confirmation-resolved", pid: entry.pid, approved, timestamp: nowIso() });
      checkAborted(options.signal, "post-confirmation", reports, options.onEvent);
      if (!approved) {
        block("declined", `Termination of ${entry.name} (PID ${entry.pid}) was declined.`, "DECLINED_BY_USER");
        continue;
      }
    }

    try {
      // Refresh after a potentially long prompt. A process may have released one requested port
      // while retaining another, so inspect every affected port and terminate once for the
      // remaining set. Never signal a PID that no longer owns any requested socket.
      const freshEntries: PortProcess[] = [];
      for (const port of requestedPorts) {
        checkAborted(options.signal, "revalidation", reports, options.onEvent);
        const fresh = (await runner.discover(port, withSelection(options, selections.get(port) ?? {}))).find((item) => item.pid === entry.pid);
        if (fresh) {
          freshEntries.push(fresh);
          const report = reports.find((item) => item.port === port);
          if (report && !affected.includes(report)) affected.push(report);
        }
      }
      const fresh = freshEntries[0];
      if (!fresh) continue;
      // A candidate can gain sockets that are only visible under a later refreshed port, so the
      // revalidated view is the union across every requested port it was found on.
      const observedPorts = [...new Set(freshEntries.flatMap((item) => item.ports ?? []))];
      if (!entry.identity || !fresh.identity || freshEntries.some((item) => item.identity !== fresh.identity)) {
        block("refused", `PID ${entry.pid} could not be matched to a stable process identity; inspect it again.`, "IDENTITY_CHANGED");
        continue;
      }
      if (entry.identity !== fresh.identity || fresh.name !== entry.name || fresh.cwd !== entry.cwd || fresh.refusal || observedPorts.some((port) => ignored.has(port))) {
        block("refused", `PID ${entry.pid} changed identity or protection while awaiting termination; inspect it again.`, "IDENTITY_CHANGED");
        continue;
      }
      if (!decision.automatic && observedPorts.some((port) => !approvedPortSet.has(port) && !requestedPorts.includes(port))) {
        block("refused", `PID ${entry.pid} bound additional ports (${observedPorts.join(", ")}) during confirmation; inspect and approve again.`, "IDENTITY_CHANGED");
        continue;
      }
      for (const port of ignored) {
        if ((await runner.discover(port)).some((item) => item.pid === entry.pid)) throw new Error(`PID ${entry.pid} now holds protected port ${port}; it was not terminated.`);
      }
      checkAborted(options.signal, "pre-termination", reports, options.onEvent);
      emitEvent(options.onEvent, { type: "termination-requested", pid: entry.pid, ports: affected.map((r) => r.port), timestamp: nowIso() });
      await runner.terminate(entry.pid, { ...options, expectedIdentity: fresh.identity, expectedAgeMs: fresh.ageMs, signal: options.signal });
      emitEvent(options.onEvent, { type: "termination-completed", pid: entry.pid, ports: affected.map((r) => r.port), ok: true, timestamp: nowIso() });
    } catch (error) {
      if (error instanceof ReclaimCancelledError) {
        emitEvent(options.onEvent, { type: "cancelled", phase: error.phase, completedPorts: reports.map((p) => p.port), timestamp: nowIso() });
        throw new ReclaimCancelledError(error.phase, { schemaVersion: REPORT_SCHEMA_VERSION, ok: false, ports: reports });
      }
      emitEvent(options.onEvent, { type: "termination-completed", pid: entry.pid, ports: affected.map((r) => r.port), ok: false, error: (error as Error).message, timestamp: nowIso() });
      block("failed", (error as Error).message, "TERMINATION_FAILED");
    }
  }
  for (const report of reports) {
    // A confirmation or shutdown opens a race window for every requested port, including one
    // that was initially free. Re-inspect all of them so an unrelated new owner cannot leave a
    // stale "free" report and a false-success result.
    if (report.state === "protected") continue;
    if (candidates.size === 0 && report.state !== "free") continue;
    if (failed.has(report)) {
      await refreshOwners(report, options, selections.get(report.port) ?? {}, runner);
      continue;
    }
    try {
      await verify(report, options, selections.get(report.port) ?? {}, runner);
    } catch (error) {
      if (error instanceof ReclaimCancelledError) {
        emitEvent(options.onEvent, { type: "cancelled", phase: error.phase, completedPorts: reports.map((p) => p.port), timestamp: nowIso() });
        throw new ReclaimCancelledError(error.phase, { schemaVersion: REPORT_SCHEMA_VERSION, ok: false, ports: reports });
      }
      throw error;
    }
  }
  return { schemaVersion: REPORT_SCHEMA_VERSION, ok: reports.every((report) => ["free", "released", "host-occupied"].includes(report.state)), ports: reports };
}

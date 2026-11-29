import path from "node:path";
import { realpath } from "node:fs/promises";
import { isProtectedService, refusalReason, type HostListener, type ListenerRow, type PortProcess, type Protocol } from "./process.js";

export const REPORT_SCHEMA_VERSION = 1;

export type ReasonCode =
  | "PORT_FREE"
  | "PROTECTED_PORT"
  | "PROTECTED_PROCESS_PORT"
  | "FOREIGN_PROJECT"
  | "SAME_PROJECT"
  | "DATA_SERVICE"
  | "DOCKER_PROCESS"
  | "SYSTEM_PID"
  | "SELF_PID"
  | "IDENTITY_UNAVAILABLE"
  | "IDENTITY_CHANGED"
  | "OWNER_NOT_VISIBLE"
  | "UNVERIFIABLE_BIND"
  | "HOST_OCCUPIED"
  | "REPLACEMENT_DETECTED"
  | "DECLINED_BY_USER"
  | "DECLINED_NONINTERACTIVE"
  | "DECLINED_SAME_PROJECT_ONLY"
  | "CONFIRMATION_REQUIRED"
  | "RELEASED"
  | "STILL_OCCUPIED"
  | "TERMINATION_FAILED"
  | "CANCELLED";

export type PolicyMode = "default" | "yes" | "confirm" | "same-project-only";

export type PlanAction = "would-reclaim" | "would-confirm" | "would-refuse" | "no-action";

export type ReclaimEvent =
  | { type: "discovery-started"; ports: number[]; timestamp: string }
  | { type: "discovery-completed"; ports: number[]; timestamp: string }
  | { type: "decision-made"; port: number; pid?: number; action: PlanAction; reasonCode: ReasonCode; timestamp: string }
  | { type: "confirmation-requested"; pid: number; ports: number[]; reasonCode: ReasonCode; timestamp: string }
  | { type: "confirmation-resolved"; pid: number; approved: boolean; timestamp: string }
  | { type: "termination-requested"; pid: number; ports: number[]; timestamp: string }
  | { type: "termination-completed"; pid: number; ports: number[]; ok: boolean; error?: string; timestamp: string }
  | { type: "verification-started"; port: number; timestamp: string }
  | { type: "verification-completed"; port: number; state: string; reasonCode?: ReasonCode; timestamp: string }
  | { type: "cancelled"; phase: string; completedPorts: number[]; timestamp: string };

export class ReclaimCancelledError extends Error {
  readonly phase: string;
  readonly partial: unknown;

  constructor(phase: string, partial?: unknown) {
    super(`Operation cancelled during ${phase}.`);
    this.name = "AbortError";
    this.phase = phase;
    this.partial = partial;
  }
}

export async function sameDirectory(left: string | undefined, right: string): Promise<boolean> {
  if (!left) return false;
  const canonical = async (value: string) => {
    const resolved = await realpath(value).catch(() => path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return await canonical(left) === await canonical(right);
}

export function resolvePolicyMode(options: { yes?: boolean; alwaysConfirm?: boolean; confirm?: unknown; sameProjectOnly?: boolean }): PolicyMode {
  if (options.yes && (options.alwaysConfirm || options.sameProjectOnly)) {
    throw new Error("yes cannot be combined with confirm or sameProjectOnly.");
  }
  if (options.alwaysConfirm && options.sameProjectOnly) {
    throw new Error("confirm and sameProjectOnly cannot be combined.");
  }
  if (options.yes) return "yes";
  if (options.sameProjectOnly) return "same-project-only";
  if (options.alwaysConfirm) return "confirm";
  return "default";
}

export interface ProcessPolicyDecision {
  action: PlanAction;
  reasonCode: ReasonCode;
  reason: string;
  automatic: boolean;
  requiresConfirmation: boolean;
  refused: boolean;
  sameProject: boolean;
}

export async function evaluateProcessPolicy(
  entry: PortProcess,
  options: {
    cwd: string;
    policy: PolicyMode;
    ignored: Set<number>;
    protectedPids: Set<number>;
  },
): Promise<ProcessPolicyDecision> {
  const refusal = entry.refusal ?? refusalReason(entry.pid, entry.name);
  if (refusal || entry.pid === process.pid) {
    const reasonCode: ReasonCode = entry.pid === process.pid
      ? "SELF_PID"
      : /docker|vpnkit/i.test(entry.name)
        ? "DOCKER_PROCESS"
        : "SYSTEM_PID";
    return {
      action: "would-refuse",
      reasonCode,
      reason: `Refusing to kill ${entry.name} (PID ${entry.pid}) — ${refusal ?? "this is port-reclaim itself."}`,
      automatic: false,
      requiresConfirmation: false,
      refused: true,
      sameProject: false,
    };
  }

  if (options.protectedPids.has(entry.pid) || entry.ports?.some((port) => options.ignored.has(port))) {
    return {
      action: "would-refuse",
      reasonCode: "PROTECTED_PROCESS_PORT",
      reason: `Skipping ${entry.name} (PID ${entry.pid}) — it holds a protected port.`,
      automatic: false,
      requiresConfirmation: false,
      refused: true,
      sameProject: false,
    };
  }

  if (!entry.identity) {
    return {
      action: "would-refuse",
      reasonCode: "IDENTITY_UNAVAILABLE",
      reason: `PID ${entry.pid} could not be matched to a stable process identity; inspect it again.`,
      automatic: false,
      requiresConfirmation: false,
      refused: true,
      sameProject: false,
    };
  }

  const sameProject = await sameDirectory(entry.cwd, options.cwd);
  const dataService = Boolean(entry.alwaysConfirm) || isProtectedService(entry.name);
  const unknownOwner = entry.name === "unknown";

  if (options.policy === "yes") {
    return {
      action: "would-reclaim",
      reasonCode: dataService ? "DATA_SERVICE" : sameProject ? "SAME_PROJECT" : "FOREIGN_PROJECT",
      reason: `Policy --yes allows reclaiming ${entry.name} (PID ${entry.pid}).`,
      automatic: true,
      requiresConfirmation: false,
      refused: false,
      sameProject,
    };
  }

  const eligibleAutomatic = options.policy !== "confirm" && !dataService && !unknownOwner && sameProject;
  if (eligibleAutomatic) {
    return {
      action: "would-reclaim",
      reasonCode: "SAME_PROJECT",
      reason: `${entry.name} (PID ${entry.pid}) belongs to the current project directory.`,
      automatic: true,
      requiresConfirmation: false,
      refused: false,
      sameProject: true,
    };
  }

  const reasonCode: ReasonCode = dataService
    ? "DATA_SERVICE"
    : options.policy === "confirm" && sameProject
      ? "CONFIRMATION_REQUIRED"
      : "FOREIGN_PROJECT";

  if (options.policy === "same-project-only") {
    return {
      action: "would-refuse",
      reasonCode: "DECLINED_SAME_PROJECT_ONLY",
      reason: `Declined ${entry.name} (PID ${entry.pid}) under --same-project-only (${dataService ? "protected data service" : sameProject ? "unverified owner" : "foreign or unknown project"}).`,
      automatic: false,
      requiresConfirmation: false,
      refused: false,
      sameProject,
    };
  }

  const why = dataService
    ? "recognized data service"
    : options.policy === "confirm" && sameProject
      ? "--confirm requires approval"
      : unknownOwner
        ? "unknown process metadata"
        : "foreign or unreadable project directory";

  return {
    action: "would-confirm",
    reasonCode,
    reason: `Confirmation required for ${entry.name} (PID ${entry.pid}) (${why}).`,
    automatic: false,
    requiresConfirmation: true,
    refused: false,
    sameProject,
  };
}

export function formatImpactSummary(
  entry: PortProcess,
  selectedPorts: number[],
  reason: string,
): { affectedPorts: number[]; sockets: ListenerRow[]; summary: string } {
  const affectedPorts = [...new Set([...(entry.ports ?? []), ...selectedPorts])].sort((a, b) => a - b);
  const sockets: ListenerRow[] = entry.sockets?.length
    ? entry.sockets
    : affectedPorts.map((port) => ({ pid: entry.pid, port, protocol: (entry.protocol ?? "tcp") as Protocol }));
  const bindings = sockets.map((s) => `${s.address ?? "*"}:${s.port}/${s.protocol}`).join(", ");
  const project = entry.cwd ? `'${entry.cwd}'` : "unknown project";
  const summary = `Process '${entry.name}' (PID ${entry.pid}, ${project}) holds ${bindings || affectedPorts.join(", ")} — ${reason}`;
  return { affectedPorts, sockets, summary };
}

export function explainNextSteps(
  reasonCode: ReasonCode,
  context: {
    port?: number;
    platform?: NodeJS.Platform;
    host?: HostListener | null;
    entry?: PortProcess;
  } = {},
): string[] {
  const platform = context.platform ?? process.platform;
  const port = context.port;
  const portArg = port ?? "<port>";

  switch (reasonCode) {
    case "OWNER_NOT_VISIBLE":
      return [
        platform === "win32"
          ? `Observed: bind probe failed, but no user-visible PID was found. Hypothesis: another user or elevated service holds port ${portArg}; inspect in an elevated PowerShell session with 'Get-NetTCPConnection -LocalPort ${portArg}'.`
          : `Observed: bind probe failed, but no user-visible PID was found. Hypothesis: another user or system daemon holds port ${portArg}; inspect with 'sudo lsof -i :${portArg}' or 'ss -tulnp'.`,
      ];
    case "UNVERIFIABLE_BIND":
      return [
        `Observed: bind probe returned unknown/unsupported. Check whether the requested address family is enabled and run 'port-reclaim doctor ${portArg}'.`,
      ];
    case "HOST_OCCUPIED":
      return [
        `Observed: port ${portArg} is free in this WSL namespace, but Windows PID ${context.host?.pid ?? "unknown"} (${context.host?.name ?? "unknown"}) holds it on the host.`,
        "WSL NAT uses a separate port space; inspect and stop the listener from Windows rather than inside WSL.",
      ];
    case "DOCKER_PROCESS":
      return [
        `Observed: '${context.entry?.name ?? "docker"}' is a container runtime process. Stop the container with 'docker ps' and 'docker stop <container>' or 'docker compose down'.`,
      ];
    case "SYSTEM_PID":
      return [
        `Observed: PID ${context.entry?.pid ?? "system"} is an OS-owned process. Stop the underlying system service instead of signalling the PID.`,
      ];
    case "PROTECTED_PORT":
    case "PROTECTED_PROCESS_PORT":
      return [
        `Observed: port ${portArg} or another socket of this process is protected by configuration (.reclaimignore / ignore). Review with 'port-reclaim config explain' if this protection is unintended.`,
      ];
    case "REPLACEMENT_DETECTED":
      return [
        `Observed: a new PID bound port ${portArg} after termination. Hypothesis: a process supervisor, watcher, or service manager restarted it. Stop the parent process or supervisor in its original terminal.`,
      ];
    case "DATA_SERVICE":
      return [
        `Observed: '${context.entry?.name ?? "database"}' is a recognized data service. Stop it cleanly via its service manager, or re-run with '--yes' if you intentionally want to terminate it.`,
      ];
    case "FOREIGN_PROJECT":
      return [
        `Observed: process belongs to ${context.entry?.cwd ?? "another or unreadable directory"}. Run interactively to confirm, or pass '--yes' if you intend to terminate it.`,
      ];
    case "DECLINED_SAME_PROJECT_ONLY":
      return [
        `Observed: '--same-project-only' declined this process because it is not an eligible same-directory dev server. Run 'port-reclaim doctor ${portArg}' to inspect it.`,
      ];
    case "IDENTITY_UNAVAILABLE":
    case "IDENTITY_CHANGED":
      return [
        `Observed: process start identity was unavailable or changed before signalling. Re-run 'port-reclaim doctor ${portArg}' to inspect the current owner.`,
      ];
    case "TERMINATION_FAILED":
      return [
        `Observed: termination did not complete cleanly. Run 'port-reclaim doctor ${portArg}' to check current ownership and permissions.`,
      ];
    default:
      return [];
  }
}

export function emitEvent(onEvent: ((event: ReclaimEvent) => void) | undefined, event: ReclaimEvent): void {
  if (!onEvent) return;
  try {
    onEvent(event);
  } catch {
    // Event listeners are purely observational and must never alter policy or crash reclamation.
  }
}

export async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new ReclaimCancelledError("delay");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ReclaimCancelledError("delay"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

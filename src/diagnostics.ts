import os from "node:os";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { loadConfig } from "./config.js";
import { checkEnvironmentCapabilities, type EnvironmentReport } from "./environment.js";
import { abortableDelay } from "./policy.js";
import { createProcessRunner, isProtectedService, socketMatches, type PortProcess, type ProcessRunner, type Protocol, type Selection } from "./process.js";
import { inspectPorts, REPORT_SCHEMA_VERSION, type InspectOptions, type PortReport } from "./reclaim.js";

export interface SupervisorHint {
  supervisor: string;
  confidence: "observed-parent" | "process-pattern";
  hint: string;
}

const KNOWN_SUPERVISORS: Array<{ pattern: RegExp; label: string; hint: string }> = [
  { pattern: /nodemon/i, label: "nodemon", hint: "Stop the nodemon watcher in its original terminal." },
  { pattern: /\b(tsx|ts-node-dev)\b/i, label: "tsx/ts-node-dev", hint: "Stop the TypeScript watch runner in its original terminal." },
  { pattern: /\b(turbo|nx|concurrently)\b/i, label: "task-runner", hint: "Stop the parent monorepo/task runner rather than only the child server." },
  { pattern: /\bpm2\b/i, label: "pm2", hint: "Inspect and stop with 'pm2 list' / 'pm2 stop <name>'." },
  { pattern: /\b(systemd|launchd)\b/i, label: "os-service", hint: "Managed by an OS service manager; inspect with systemctl/launchctl." },
  { pattern: /\b(uvicorn|gunicorn)\b/i, label: "python-asgi/wsgi", hint: "Stop the parent Python reloader/master process in its original terminal." },
  { pattern: /\bvite\b/i, label: "vite", hint: "Stop the Vite dev server in its original terminal." },
];

export function inferSupervisorHint(entry: PortProcess): SupervisorHint | undefined {
  if (entry.parent) {
    for (const sup of KNOWN_SUPERVISORS) {
      if (sup.pattern.test(entry.parent.name)) {
        return {
          supervisor: sup.label,
          confidence: "observed-parent",
          hint: `Observed parent '${entry.parent.name}' (PID ${entry.parent.pid}). ${sup.hint}`,
        };
      }
    }
  }
  for (const sup of KNOWN_SUPERVISORS) {
    if (sup.pattern.test(entry.name)) {
      return {
        supervisor: sup.label,
        confidence: "process-pattern",
        hint: `Process name '${entry.name}' matches ${sup.label}. ${sup.hint}`,
      };
    }
  }
  return undefined;
}

export function parseDurationMs(value: string): number | undefined {
  const match = value.trim().match(/^(\d+)(ms|s|m)?$/i);
  if (!match) return undefined;
  const num = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  const ms = unit === "m" ? num * 60_000 : unit === "s" ? num * 1000 : num;
  if (!Number.isInteger(ms) || ms < 100 || ms > 3_600_000) return undefined;
  return ms;
}

export interface WatchTransition {
  timestamp: string;
  port: number;
  state: PortReport["state"];
  reasonCode?: string;
  owners: Array<{ pid: number; name: string; identity?: string; parent?: { pid: number; name: string } }>;
}

export interface ConflictTimelineGroup {
  key: string;
  name: string;
  identity?: string;
  parentName?: string;
  observations: number;
  distinctPids: number[];
  hypothesis: string;
}

export interface WatchResult {
  schemaVersion: number;
  ports: number[];
  transitions: WatchTransition[];
  timeline: ConflictTimelineGroup[];
}

const MAX_WATCH_TRANSITIONS = 500;

export async function watchPorts(
  ports: number[],
  options: InspectOptions & {
    durationMs?: number;
    intervalMs?: number;
    onTransition?: (transition: WatchTransition) => void;
  } = {},
  runner: ProcessRunner = createProcessRunner(),
): Promise<WatchResult> {
  const durationMs = options.durationMs ?? 10_000;
  const intervalMs = options.intervalMs ?? 500;
  const deadline = Date.now() + durationMs;
  const lastSignature = new Map<number, string>();
  const transitions: WatchTransition[] = [];
  const groups = new Map<string, { name: string; identity?: string; parentName?: string; observations: number; pids: Set<number> }>();

  while (true) {
    if (options.signal?.aborted) break;
    const reports = await inspectPorts(ports, { ...options, doctor: true }, runner);
    const ts = new Date().toISOString();
    for (const report of reports) {
      const owners = report.processes.map((p) => ({
        pid: p.pid,
        name: p.name,
        ...(p.identity ? { identity: p.identity } : {}),
        ...(p.parent ? { parent: p.parent } : {}),
      }));
      const sig = JSON.stringify({ state: report.state, owners: owners.map((o) => [o.pid, o.identity, o.name]) });
      if (lastSignature.get(report.port) !== sig) {
        lastSignature.set(report.port, sig);
        const transition: WatchTransition = {
          timestamp: ts,
          port: report.port,
          state: report.state,
          reasonCode: report.reasonCode,
          owners,
        };
        if (transitions.length < MAX_WATCH_TRANSITIONS) transitions.push(transition);
        options.onTransition?.(transition);
        for (const o of owners) {
          const key = `${o.name}|${o.parent?.name ?? ""}`;
          const g = groups.get(key) ?? { name: o.name, identity: o.identity, parentName: o.parent?.name, observations: 0, pids: new Set<number>() };
          g.observations++;
          g.pids.add(o.pid);
          groups.set(key, g);
        }
      }
    }
    if (Date.now() >= deadline) break;
    try {
      await abortableDelay(Math.min(intervalMs, Math.max(1, deadline - Date.now())), options.signal);
    } catch {
      break;
    }
  }

  const timeline: ConflictTimelineGroup[] = [...groups.entries()].map(([key, g]) => ({
    key,
    name: g.name,
    ...(g.identity ? { identity: g.identity } : {}),
    ...(g.parentName ? { parentName: g.parentName } : {}),
    observations: g.observations,
    distinctPids: [...g.pids],
    hypothesis: g.pids.size > 1
      ? `Observed ${g.pids.size} distinct PIDs for '${g.name}'; likely restarted by ${g.parentName ?? "a watcher or supervisor"}.`
      : `Single process '${g.name}' observed across ${g.observations} transition(s).`,
  }));

  return { schemaVersion: REPORT_SCHEMA_VERSION, ports: [...new Set(ports)], transitions, timeline };
}

export function redactPath(value: string | undefined, cwd: string, home = os.homedir()): string | undefined {
  if (!value) return undefined;
  const resolved = path.resolve(value);
  const resolvedCwd = path.resolve(cwd);
  const resolvedHome = path.resolve(home);
  if (resolved.toLowerCase() === resolvedCwd.toLowerCase()) return "<CWD>";
  if (resolved.toLowerCase().startsWith(resolvedCwd.toLowerCase() + path.sep)) {
    return `<CWD>${resolved.slice(resolvedCwd.length)}`;
  }
  if (resolved.toLowerCase() === resolvedHome.toLowerCase()) return "<HOME>";
  if (resolved.toLowerCase().startsWith(resolvedHome.toLowerCase() + path.sep)) {
    return `<HOME>${resolved.slice(resolvedHome.length)}`;
  }
  // Anything else belongs to another user or project. Its shape is exactly what a bundle must not
  // carry, so the whole path is dropped rather than left verbatim.
  return "<EXTERNAL>";
}

const SECRET_KEY = String.raw`["']?(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credential)["']?`;

export function redactSecrets(value: string): string {
  return value
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1<REDACTED>")
    .replace(/\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1<REDACTED>")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "<REDACTED>")
    .replace(/\b(?:npm_|ghp_|github_pat_)[A-Za-z0-9_]{20,}\b/g, "<REDACTED>")
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1<REDACTED>@")
    .replace(new RegExp(`(${SECRET_KEY}\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')`, "gi"), "$1<REDACTED>")
    .replace(new RegExp(`(${SECRET_KEY}\\s*[:=]\\s*)([^\\r\\n,;]+)`, "gi"), (match, prefix: string, raw: string) => {
      if (/^(?:missing|none|null|unset|required|not set)$/i.test(raw.trim())) return match;
      return `${prefix}<REDACTED>`;
    });
}

export function redactText(value: string | undefined, cwd: string, home = os.homedir()): string | undefined {
  if (!value) return value;
  let redacted = value;
  for (const [target, marker] of [[path.resolve(cwd), "<CWD>"], [path.resolve(home), "<HOME>"]] as const) {
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    redacted = redacted.replace(new RegExp(escaped, "gi"), marker);
  }
  // Free text can embed an absolute path without being a path itself. Hide the remaining Windows
  // drive paths and POSIX paths, while leaving URL schemes alone.
  redacted = redacted
    .replace(/(^|[\s("'=])([A-Za-z]:[\\/][^\s)"']+)/g, "$1<EXTERNAL>")
    .replace(/(^|[\s("'=])(\/(?!\/)[^\s)"']+)/g, "$1<EXTERNAL>");
  return redactSecrets(redacted);
}

export interface SupportBundle {
  schemaVersion: number;
  generatedAt: string;
  redaction: { cwdReplaced: boolean; homeReplaced: boolean; externalHidden: boolean; secretsRedacted: boolean; envExcluded: true };
  environment: EnvironmentReport;
  reports: PortReport[];
}

export async function buildSupportBundle(
  ports: number[],
  options: InspectOptions = {},
  runner: ProcessRunner = createProcessRunner(),
): Promise<SupportBundle> {
  const cwd = options.cwd ?? process.cwd();
  const [environment, reports] = await Promise.all([
    checkEnvironmentCapabilities(),
    inspectPorts(ports, { ...options, doctor: true }, runner),
  ]);
  const redaction = { cwdReplaced: false, homeReplaced: false, externalHidden: false, secretsRedacted: false, envExcluded: true as const };
  const sanitize = (value: unknown): unknown => {
    if (typeof value === "string") {
      const next = redactText(value, cwd) ?? value;
      if (next.includes("<CWD>") && !value.includes("<CWD>")) redaction.cwdReplaced = true;
      if (next.includes("<HOME>") && !value.includes("<HOME>")) redaction.homeReplaced = true;
      if (next.includes("<EXTERNAL>") && !value.includes("<EXTERNAL>")) redaction.externalHidden = true;
      if (next.includes("<REDACTED>") && !value.includes("<REDACTED>")) redaction.secretsRedacted = true;
      return next;
    }
    if (Array.isArray(value)) return value.map(sanitize);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, sanitize(entry)]));
    }
    return value;
  };
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    redaction,
    environment: sanitize(environment) as EnvironmentReport,
    reports: sanitize(reports) as PortReport[],
  };
}

export async function writeSupportBundle(filePath: string, bundle: SupportBundle): Promise<string> {
  const resolved = path.resolve(filePath);
  await writeFile(resolved, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
  return resolved;
}

export interface ParsedErrorEndpoint {
  port: number;
  host?: string;
  protocol?: Protocol;
  source: string;
}

export function parseErrorText(text: string): ParsedErrorEndpoint | undefined {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 4096) return undefined;

  const candidates: Array<{ port: number; host?: string; protocol?: Protocol }> = [];
  // Match URLs like http://localhost:3000 or http://127.0.0.1:5173 or http://[::1]:8080
  for (const m of trimmed.matchAll(/https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{1,5})\b/gi)) {
    const port = Number(m[2]);
    if (port >= 1 && port <= 65535) {
      const rawHost = m[1].replace(/^\[|\]$/g, "");
      candidates.push({ port, ...(rawHost !== "localhost" ? { host: rawHost } : {}), protocol: "tcp" });
    }
  }
  // Reject explicit remote URLs (e.g. https://example.com:8443)
  if (candidates.length === 0 && /https?:\/\/[a-z0-9.-]+:\d+/i.test(trimmed)) {
    return undefined;
  }
  // Match EADDRINUSE :::3000 or 127.0.0.1:3000 or [::1]:3000 or 0.0.0.0:3000
  for (const m of trimmed.matchAll(/(?:^|[\s(])(::|\[::1\]|\[::\]|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})(?:\b|$)/gm)) {
    const port = Number(m[2]);
    if (port >= 1 && port <= 65535) {
      const host = m[1].replace(/^\[|\]$/g, "");
      candidates.push({ port, host });
    }
  }
  // Match "port 3000" or "Port: 3000"
  for (const m of trimmed.matchAll(/\bport[:\s]+(\d{1,5})\b/gi)) {
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535) candidates.push({ port });
  }

  const uniquePorts = [...new Set(candidates.map((c) => c.port))];
  if (uniquePorts.length !== 1) return undefined;
  const first = candidates[0];
  return {
    port: uniquePorts[0],
    ...(first.host ? { host: first.host } : {}),
    ...(first.protocol ? { protocol: first.protocol } : {}),
    source: "error-text",
  };
}

export interface OverviewListener {
  pid: number;
  name: string;
  cwd?: string;
  ports: number[];
  protectedPorts: number[];
  dataService: boolean;
}

export interface PortOverviewResult {
  schemaVersion: number;
  totalListeners: number;
  listeners: OverviewListener[];
}

export async function inspectAllListeners(
  options: Selection & { cwd?: string; workspace?: string; limit?: number } = {},
  runner: ProcessRunner = createProcessRunner(),
): Promise<PortOverviewResult> {
  const config = await loadConfig(options.cwd ?? process.cwd(), options.workspace);
  const ignored = new Set(config.ignore);
  const found = await runner.discoverListening(/.*/i, options);
  const limit = options.limit ?? 200;
  const listeners: OverviewListener[] = found.slice(0, limit).map((entry) => {
    const ports = [...new Set(entry.sockets
      ? entry.sockets.filter((s) => socketMatches(s, options)).map((s) => s.port)
      : entry.ports ?? [])].sort((a, b) => a - b);
    return {
      pid: entry.pid,
      name: entry.name,
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      ports,
      protectedPorts: ports.filter((p) => ignored.has(p)),
      dataService: Boolean(entry.alwaysConfirm) || isProtectedService(entry.name),
    };
  });
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    totalListeners: found.length,
    listeners,
  };
}

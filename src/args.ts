import { isIP } from "node:net";
import type { Protocol } from "./process.js";
import { RESERVED_SUBCOMMANDS } from "./config.js";
import { parseDurationMs } from "./diagnostics.js";

import type { ShellKind } from "./completion.js";

export type ConfigAction = "explain" | "lint" | "migrate" | "catalog";
export type HistoryAction = "list" | "summary" | "clear";

export interface CliOptions {
  ports: number[];
  services?: string[];
  help: boolean;
  version: boolean;
  yes: boolean;
  list: boolean;
  noColor: boolean;
  json: boolean;
  dryRun?: boolean;
  sameProjectOnly?: boolean;
  profile?: string;
  subcommand?: "doctor" | "config" | "init" | "inspect" | "explain" | "completion" | "suggest-port" | "run" | "history";
  configAction?: ConfigAction;
  historyAction?: HistoryAction;
  shell?: ShellKind;
  runCommand?: string[];
  startPort?: number;
  recordHistory?: boolean;
  write?: boolean;
  apply?: boolean;
  strict?: boolean;
  force?: boolean;
  watch?: boolean;
  ndjson?: boolean;
  all?: boolean;
  durationMs?: number;
  bundlePath?: string;
  errorText?: string;
  match?: string;
  doctor?: boolean;
  check?: boolean;
  confirm?: boolean;
  gracefulOnly?: boolean;
  timeoutMs?: number;
  protocol?: Protocol;
  host?: string;
  workspace?: string;
  docker?: boolean;
  environment?: boolean;
  waitReady?: boolean;
  waitProtocol?: "tcp" | "http";
  waitPath?: string;
  waitTimeoutMs?: number;
}

export function parseArgs(argv: string[]): CliOptions | undefined {
  const options: CliOptions = { ports: [], help: false, version: false, yes: false, list: false, noColor: false, json: false };
  const flags: Record<string, keyof CliOptions> = {
    "--help": "help", "-h": "help", "--version": "version", "-v": "version",
    "--yes": "yes", "-y": "yes", "--force": "force", "-f": "force",
    "--list": "list", "-l": "list", "--json": "json", "-j": "json",
    "--no-color": "noColor", "--check": "check", "--confirm": "confirm",
    "--dry-run": "dryRun", "--same-project-only": "sameProjectOnly",
    "--write": "write", "--apply": "apply", "--strict": "strict",
    "--watch": "watch", "--ndjson": "ndjson", "--all": "all",
    "--record-history": "recordHistory",
    "--graceful-only": "gracefulOnly", "--docker": "docker", "--environment": "environment",
    "--wait-ready": "waitReady",
  };
  const values = new Set(["--match", "-m", "--protocol", "--host", "--timeout", "--workspace", "--service", "--profile", "--duration", "--bundle", "--error-text", "--port", "--start-port", "--wait-protocol", "--wait-path", "--wait-timeout"]);
  const repeatable = new Set(["--service", "--port"]);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--" && options.subcommand === "run") {
      options.runCommand = argv.slice(index + 1);
      break;
    }
    const equal = arg.indexOf("=");
    const flag = equal < 0 ? arg : arg.slice(0, equal);
    if (values.has(flag)) {
      const key = flag === "-m" ? "--match" : flag;
      if (!repeatable.has(key) && seen.has(key)) return undefined;
      seen.add(key);
      const value = equal < 0 ? argv[++index] : arg.slice(equal + 1);
      if (!value || value.startsWith("-")) return undefined;
      if (key === "--match") options.match = value;
      if (key === "--workspace") options.workspace = value;
      if (key === "--profile") {
        if (!/^[a-zA-Z][\w-]*$/.test(value)) return undefined;
        options.profile = value;
      }
      if (key === "--service") {
        if (!/^[a-zA-Z][\w-]*$/.test(value)) return undefined;
        (options.services ??= []).push(value);
      }
      if (key === "--protocol") {
        if (value !== "tcp" && value !== "udp") return undefined;
        options.protocol = value;
      }
      if (key === "--host") {
        if (!isIP(value)) return undefined;
        options.host = value;
      }
      if (key === "--timeout") {
        if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 60000) return undefined;
        options.timeoutMs = Number(value);
      }
      if (key === "--duration") {
        const ms = parseDurationMs(value);
        if (!ms) return undefined;
        options.durationMs = ms;
      }
      if (key === "--bundle") options.bundlePath = value;
      if (key === "--error-text") options.errorText = value;
      if (key === "--port") {
        if (!/^\d+$/.test(value)) return undefined;
        const p = Number(value);
        if (p < 1 || p > 65535) return undefined;
        if (!options.ports.includes(p)) options.ports.push(p);
      }
      if (key === "--start-port") {
        if (!/^\d+$/.test(value)) return undefined;
        const p = Number(value);
        if (p < 1 || p > 65535) return undefined;
        options.startPort = p;
      }
      if (key === "--wait-protocol") {
        if (value !== "tcp" && value !== "http") return undefined;
        options.waitProtocol = value;
      }
      if (key === "--wait-path") options.waitPath = value;
      if (key === "--wait-timeout") {
        if (!/^\d+$/.test(value)) return undefined;
        const ms = Number(value);
        if (ms < 1 || ms > 3600000) return undefined;
        options.waitTimeoutMs = ms;
      }
    } else if (Object.hasOwn(flags, arg)) {
      Object.assign(options, { [flags[arg]]: true });
    } else if (index === 0 && arg === "doctor") {
      options.doctor = true;
      options.subcommand = "doctor";
    } else if (index === 0 && arg === "inspect") {
      options.subcommand = "inspect";
    } else if (index === 0 && arg === "explain") {
      options.subcommand = "explain";
    } else if (index === 0 && arg === "completion") {
      options.subcommand = "completion";
      const next = argv[index + 1];
      if (next === "bash" || next === "zsh" || next === "fish" || next === "powershell") {
        options.shell = next;
        index++;
      } else {
        return undefined;
      }
    } else if (index === 0 && arg === "suggest-port") {
      options.subcommand = "suggest-port";
    } else if (index === 0 && arg === "run") {
      options.subcommand = "run";
    } else if (index === 0 && arg === "history") {
      options.subcommand = "history";
      const next = argv[index + 1];
      if (next === "list" || next === "summary" || next === "clear") {
        options.historyAction = next;
        index++;
      } else {
        options.historyAction = "list";
      }
    } else if (index === 0 && arg === "config") {
      options.subcommand = "config";
      const next = argv[index + 1];
      if (next === "explain" || next === "lint" || next === "migrate" || next === "catalog") {
        options.configAction = next;
        index++;
      } else {
        return undefined;
      }
    } else if (index === 0 && arg === "init") {
      options.subcommand = "init";
    } else if (/^\d+$/.test(arg)) {
      const port = Number(arg);
      if (port < 1 || port > 65535) return undefined;
      if (!options.ports.includes(port)) options.ports.push(port);
    } else if (arg.startsWith("service:") && /^[a-zA-Z][\w-]*$/.test(arg.slice("service:".length))) {
      (options.services ??= []).push(arg.slice("service:".length));
    } else if (/^[a-zA-Z][\w-]*$/.test(arg) && !RESERVED_SUBCOMMANDS.has(arg)) {
      (options.services ??= []).push(arg);
    } else return undefined;
  }
  return options;
}

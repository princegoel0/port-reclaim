import { isIP } from "node:net";
import type { Protocol } from "./process.js";

export interface CliOptions {
  ports: number[];
  services?: string[];
  help: boolean;
  version: boolean;
  yes: boolean;
  list: boolean;
  noColor: boolean;
  json: boolean;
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
}

export function parseArgs(argv: string[]): CliOptions | undefined {
  const options: CliOptions = { ports: [], help: false, version: false, yes: false, list: false, noColor: false, json: false };
  const flags: Record<string, keyof CliOptions> = {
    "--help": "help", "-h": "help", "--version": "version", "-v": "version",
    "--yes": "yes", "-y": "yes", "--force": "yes", "-f": "yes",
    "--list": "list", "-l": "list", "--json": "json", "-j": "json",
    "--no-color": "noColor", "--check": "check", "--confirm": "confirm",
    "--graceful-only": "gracefulOnly", "--docker": "docker",
  };
  const values = new Set(["--match", "-m", "--protocol", "--host", "--timeout", "--workspace"]);
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const equal = arg.indexOf("=");
    const flag = equal < 0 ? arg : arg.slice(0, equal);
    if (values.has(flag)) {
      const key = flag === "-m" ? "--match" : flag;
      if (seen.has(key)) return undefined;
      seen.add(key);
      const value = equal < 0 ? argv[++index] : arg.slice(equal + 1);
      if (!value || value.startsWith("-")) return undefined;
      if (key === "--match") options.match = value;
      if (key === "--workspace") options.workspace = value;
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
    } else if (Object.hasOwn(flags, arg)) {
      Object.assign(options, { [flags[arg]]: true });
    } else if (arg === "doctor" && index === 0) {
      options.doctor = true;
    } else if (/^\d+$/.test(arg)) {
      const port = Number(arg);
      if (port < 1 || port > 65535) return undefined;
      if (!options.ports.includes(port)) options.ports.push(port);
    } else if (/^[a-zA-Z][\w-]*$/.test(arg) && arg !== "doctor") {
      (options.services ??= []).push(arg);
    } else return undefined;
  }
  return options;
}

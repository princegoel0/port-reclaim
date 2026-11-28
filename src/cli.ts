#!/usr/bin/env node
import readline from "node:readline/promises";
import process from "node:process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createProcessRunner, socketMatches, type PortProcess, type ProcessRunner } from "./process.js";
import { parseArgs } from "./args.js";
import { loadConfig } from "./config.js";
import { inspectPorts, reclaimPorts, type PortReport } from "./reclaim.js";
import { paint, setColourMode } from "./style.js";

const USAGE = `Usage: port-reclaim [options] [PORT | SERVICE ...]
       port-reclaim doctor [options] [PORT | SERVICE ...]

Safely reclaim local ports, or diagnose conflicts without terminating anything.

  -l, --list          Report listeners without terminating anything.
  -j, --json          Machine-readable report; never terminates anything.
      --check         Read-only; exit 1 unless every selected port is verified free.
  -y, --yes           Skip prompts, but never override a refusal or ignored port.
      --confirm       Prompt even for a process in the current directory.
  -m, --match REGEX   Select listeners by process name (case-insensitive).
      --protocol P   Select tcp or udp (default: both).
      --host IP      Select an IPv4/IPv6 binding address (default: all).
      --timeout MS   Graceful shutdown and release verification budgets (1-60000; default 2000 each).
      --graceful-only Never force-kill; unsupported for Windows console processes.
      --workspace DIR Merge root-to-current-directory configuration and protections.
      --docker       Optional read-only local Docker container diagnostics (doctor only).
      --no-color     Disable coloured output.
  -h, --help          Show this help.
  -v, --version       Show the installed version.

Configure ports, ignore, and services in port-reclaim.config.json or the
"port-reclaim" key in package.json. .reclaimignore protects ports as well.
Same directory does not prove a process is stale; use --confirm when unsure.`;

function printUsage(): void { console.error(USAGE); }

function formatAge(ageMs: number): string {
  const totalSeconds = Math.floor(ageMs / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${totalSeconds % 60}s`;
  return `${totalSeconds}s`;
}

function heading(ports: number[]): string {
  return ports.length > 1 ? `Ports ${ports.join(", ")}` : `Port ${ports[0]}`;
}

function lowercaseHeading(ports: number[]): string {
  const text = heading(ports);
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function describe(portProcess: PortProcess): string {
  const details = [`PID ${portProcess.pid}`];
  if (portProcess.cwd) details.push(`'${portProcess.cwd}'`);
  if (portProcess.ageMs !== undefined) details.push(`up ${formatAge(portProcess.ageMs)}`);
  if (portProcess.protocol === "udp") details.push("udp");
  return `${paint("bold", `'${portProcess.name}'`)} (${paint("dim", details.join(", "))})`;
}

async function confirm(portProcess: PortProcess, ports: number[]): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`${paint("red", `${heading(ports)} is used by ${describe(portProcess)}.`)} ${paint("yellow", "Use an interactive terminal to confirm termination, or rerun with --yes.")}`);
    return false;
  }
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(paint("yellow", `${heading(ports)} is used by ${describe(portProcess)}. Kill it? (y/N) `));
  prompt.close();
  return /^y(es)?$/i.test(answer.trim());
}

async function version(): Promise<string> {
  try {
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function reportHuman(report: PortReport, doctor: boolean): void {
  if (report.message) {
    const write = ["refused", "failed", "restarted", "unverifiable"].includes(report.state) ? console.error : console.log;
    write(paint(report.state === "released" ? "green" : "yellow", report.message));
  }
  if (report.state === "host-occupied" && report.host) {
    console.error(paint("yellow", `Port ${report.port} is free inside WSL, but a Windows ${report.host.protocol} listener '${report.host.name ?? "unknown"}' (PID ${report.host.pid}) already holds it.`));
    console.error("WSL NAT uses a separate port space. Inspect the Windows process from Windows if localhost reaches the wrong server.");
  } else if (report.state === "invisible") {
    console.error(`Port ${report.port} is in use by a process port-reclaim cannot see. Inspect it with ${process.platform === "win32" ? "an elevated PowerShell session" : "lsof or ss with the appropriate permissions"}.`);
  } else if (report.state === "unverifiable" && !report.message) {
    console.error(`Port ${report.port} could not be verified. Check the binding address, address-family support, and permissions.`);
  } else if (report.state === "free") {
    console.log(paint("green", `Port ${report.port} is free.`));
  }
  for (const entry of report.processes) {
    if (report.state === "released") continue;
    console.log(`Port ${report.port} is used by ${describe(entry)}${entry.refusal ? " [refused]" : ""}.`);
    if (!doctor && report.state === "restarted" && entry.parent) console.error(`  Parent: ${entry.parent.name} (PID ${entry.parent.pid}); inspect it for a watcher or supervisor.`);
    if (!doctor) continue;
    console.log(`  Project: ${entry.cwd ?? "unreadable"}`);
    console.log(`  Parent: ${entry.parent ? `${entry.parent.name} (PID ${entry.parent.pid})` : "unavailable"}`);
    console.log(`  Bindings: ${entry.sockets?.map((socket) => `${socket.address ?? "unknown"}:${socket.port}/${socket.protocol}`).join(", ") ?? "unavailable"}`);
    console.log(`  Protection: ${entry.refusal ?? (entry.alwaysConfirm ? "confirmation required" : "configured ports and project policy apply")}`);
    console.log(entry.refusal ? `  Next: ${entry.refusal}` : `  Next: stop the server in its original terminal, or run port-reclaim ${report.port} --confirm.`);
    if (entry.parent) console.log("  If it returns after termination, inspect this parent for a watcher or supervisor.");
  }
  for (const container of report.containers ?? []) {
    console.log(`  Docker: ${container.name} (${container.id.slice(0, 12)})${container.service ? `; Compose service ${container.service}` : ""}${container.project ? `; project ${container.project}` : ""}`);
    console.log(`  Suggested action: docker stop ${container.id}`);
  }
  for (const warning of report.warnings ?? []) console.error(`  Diagnostic warning: ${warning}`);
}

export async function main(argv: string[] = process.argv.slice(2), runner: ProcessRunner = createProcessRunner()): Promise<number> {
  const options = parseArgs(argv);
  if (!options) { printUsage(); return 2; }
  setColourMode(options.noColor ? "never" : "auto");
  if (options.help) { console.log(USAGE); return 0; }
  if (options.version) { console.log(await version()); return 0; }
  if (options.yes && (options.json || options.check || options.doctor || options.confirm)) {
    console.error("port-reclaim: --json, --check and doctor only report and never terminate; --confirm also cannot be combined with --yes.");
    return 2;
  }
  if (options.docker && !options.doctor) { console.error("--docker requires doctor."); return 2; }
  let pattern: RegExp | undefined;
  if (options.match !== undefined) {
    try { pattern = new RegExp(options.match, "i"); }
    catch { console.error(`'${options.match}' is not a valid regular expression.`); return 2; }
    if (options.ports.length || options.services?.length) { console.error("Pass either ports or --match, not both."); return 2; }
  }
  let ports: number[];
  try {
    const config = await loadConfig(process.cwd(), options.workspace);
    ports = [...options.ports];
    for (const name of options.services ?? []) {
      if (!config.services || !Object.hasOwn(config.services, name)) throw new Error(`Unknown service '${name}'. Configure it in services.`);
      ports.push(...config.services[name]);
    }
    if (!ports.length && !pattern) ports = config.ports;
  } catch (error) { console.error(`port-reclaim: ${(error as Error).message}`); printUsage(); return 2; }
  if (pattern) {
    let found: PortProcess[];
    try {
      found = await runner.discoverListening(pattern, options);
    } catch (error) {
      if (options.json) console.log(JSON.stringify({ match: options.match, ports: [], error: (error as Error).message }));
      else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
      return 1;
    }
    ports = [...new Set(found.flatMap((entry) => entry.sockets
      ? entry.sockets.filter((socket) => socketMatches(socket, options)).map((socket) => socket.port)
      : entry.ports ?? []))].sort((a, b) => a - b);
    if (!ports.length) {
      if (options.json) console.log(JSON.stringify({ match: options.match, ports: [] }));
      else console.log(`No listening process matches '${options.match}'.`);
      return 0;
    }
  }
  ports = [...new Set(ports)];
  if (!ports.length) { printUsage(); return 2; }
  if (options.json || options.list || options.doctor || options.check) {
    let reports: PortReport[];
    try {
      reports = await inspectPorts(ports, options, runner);
    } catch (error) {
      if (options.json) console.log(JSON.stringify({ ports: [], error: (error as Error).message }));
      else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
      return 1;
    }
    if (options.json) console.log(JSON.stringify({ ...(pattern ? { match: options.match } : {}), ports: reports }));
    else for (const report of reports) reportHuman(report, !!options.doctor);
    return options.check && reports.some((report) => report.state !== "free") ? 1 : 0;
  }
  const result = await reclaimPorts(ports, { ...options, match: pattern, alwaysConfirm: options.confirm, confirm }, runner);
  const released = new Map<number, { entry: PortProcess; ports: number[] }>();
  for (const report of result.ports) {
    if (report.state === "released") {
      for (const entry of report.processes) {
        const prior = released.get(entry.pid);
        if (prior) prior.ports.push(report.port);
        else released.set(entry.pid, { entry, ports: [report.port] });
      }
    } else reportHuman(report, false);
  }
  for (const { entry, ports: freed } of released.values()) console.log(paint("green", `Released ${lowercaseHeading(freed)} from ${entry.name} (PID ${entry.pid}); verified free.`));
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exitCode = code).catch((error: Error) => {
    console.error(paint("red", `port-reclaim: ${error.message}`));
    process.exitCode = 1;
  });
}

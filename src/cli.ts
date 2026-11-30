#!/usr/bin/env node
import readline from "node:readline/promises";
import process from "node:process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createProcessRunner, socketMatches, type PortProcess, type ProcessRunner } from "./process.js";
import { parseArgs, type CliOptions } from "./args.js";
import { completeProfiles, completeServices, generateCompletion } from "./completion.js";
import { ConfigError, lintConfig, loadConfig, loadConfigWithProvenance, migrateConfig, resolveEndpointSelection, type EndpointTarget, type ReclaimConfig } from "./config.js";
import { appendConflictHistory, clearConflictHistory, readConflictHistory, summarizeConflictHistory } from "./history.js";
import { runWithPort, suggestFreePort } from "./workflow.js";
import { discoverProjectServices, writeInitConfig } from "./discover-config.js";
import { getWorktreeContext } from "./git.js";
import { checkEnvironmentCapabilities, diagnoseNamespaceBind } from "./environment.js";
import {
  buildSupportBundle,
  inferSupervisorHint,
  inspectAllListeners,
  parseErrorText,
  watchPorts,
  writeSupportBundle,
} from "./diagnostics.js";
import { inspectPorts, planReclaim, reclaimPorts, REPORT_SCHEMA_VERSION, type PlanResult, type PortReport, type ReclaimResult } from "./reclaim.js";
import { formatImpactSummary } from "./policy.js";
import { paint, setColourMode } from "./style.js";

const USAGE = `Usage: port-reclaim [options] [PORT | SERVICE ...]
       port-reclaim doctor [options] [PORT | SERVICE ...]
       port-reclaim config <explain|lint|migrate|catalog> [options]
       port-reclaim init [--write] [--force] [--json]
       port-reclaim inspect --all [options]
       port-reclaim explain --error-text TEXT [options]
       port-reclaim suggest-port [--start-port N] [options]
       port-reclaim run --port N [options] -- COMMAND [ARGS...]
       port-reclaim history [list|summary|clear]
       port-reclaim completion <bash|zsh|fish|powershell>

Safely reclaim local ports, or diagnose conflicts without terminating anything.

  -l, --list               Report listeners without terminating anything.
  -j, --json               Machine-readable report; never terminates anything.
      --dry-run            Show what would be reclaimed, confirmed, or refused without acting.
      --check              Read-only; exit 1 unless every selected port is verified free.
  -y, --yes                Skip prompts, but never override a refusal or ignored port.
      --confirm            Prompt even for a process in the current directory.
      --same-project-only  Auto-reclaim same-directory dev servers; decline all others without prompting.
      --service NAME       Select a configured named service unambiguously (or use service:NAME).
      --profile NAME       Apply a named configuration profile.
  -m, --match REGEX        Select listeners by process name (case-insensitive).
      --protocol P         Select tcp or udp (default: both).
      --host IP            Select an IPv4/IPv6 binding address (default: all).
      --timeout MS         Graceful shutdown and release verification budgets (1-60000; default 2000 each).
      --graceful-only      Never force-kill; unsupported for Windows console processes.
      --workspace DIR      Merge root-to-current-directory configuration and protections.
      --docker             Optional read-only local Docker container diagnostics (doctor only).
      --environment        Report platform capabilities and network namespace (doctor only).
      --all                With inspect: every listening process, not only the selected ports.
      --watch              With doctor: follow state changes until --duration elapses.
      --duration TIME      Watch window for --watch, in ms or with an s/m suffix (default 10s).
      --ndjson             With --watch: print one JSON object per state transition.
      --bundle FILE        With doctor: write a redacted support bundle to FILE.
      --error-text TEXT    With explain: read the endpoint from an EADDRINUSE message.
      --start-port N       First port to consider for suggest-port (default 3000).
      --wait-ready         With run: wait for the launched endpoint to become ready.
      --wait-protocol P    Readiness protocol: tcp or http (default tcp).
      --wait-path PATH     HTTP readiness path (default /).
      --wait-timeout MS    Readiness timeout in milliseconds (default 10000).
      --record-history     Append redacted conflict entries to .port-reclaim-history.json.
      --write                With init: write the discovered config instead of previewing it.
      --apply                With config migrate: rewrite the config file instead of previewing it.
      --strict               With config lint: treat warnings as failure.
  -f, --force              With init only: overwrite an existing config. Never implies --yes.
      --no-color           Disable coloured output.
  -h, --help               Show this help.
  -v, --version            Show the installed version.

Configure ports, ignore, and services in port-reclaim.config.json or the
"port-reclaim" key in package.json. .reclaimignore protects ports as well.
Same directory does not prove a process is stale; use --confirm when unsure.
Read-only modes (doctor, --json, --list, --check, --dry-run, inspect, explain,
config, init, history, completion, suggest-port) never signal a process.`;

function printUsage(): void { console.error(USAGE); }

function fail(options: CliOptions, message: string, code: 1 | 2, usage = false): number {
  if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, error: message }));
  else {
    console.error(`port-reclaim: ${message}`);
    if (usage) printUsage();
  }
  return code;
}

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
  const impact = formatImpactSummary(portProcess, ports, "confirmation required");
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`${paint("red", `${heading(impact.affectedPorts)} is used by ${describe(portProcess)}.`)} ${paint("yellow", "Use an interactive terminal to confirm termination, or rerun with --yes.")}`);
    return false;
  }
  console.log(paint("yellow", `Impact: ${impact.summary}`));
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(paint("yellow", `${heading(impact.affectedPorts)} is used by ${describe(portProcess)}. Kill it? (y/N) `));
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
    if (report.state === "protected" && !doctor) continue;
    console.log(`Port ${report.port} is used by ${describe(entry)}${entry.refusal ? " [refused]" : ""}.`);
    if (!doctor && report.state === "restarted" && entry.parent) console.error(`  Parent: ${entry.parent.name} (PID ${entry.parent.pid}); inspect it for a watcher or supervisor.`);
    if (!doctor) continue;
    console.log(`  Project: ${entry.cwd ?? "unreadable"}`);
    console.log(`  Parent: ${entry.parent ? `${entry.parent.name} (PID ${entry.parent.pid})` : "unavailable"}`);
    console.log(`  Bindings: ${entry.sockets?.map((socket) => `${socket.address ?? "unknown"}:${socket.port}/${socket.protocol}`).join(", ") ?? "unavailable"}`);
    console.log(`  Protection: ${report.protected ? "protected by .reclaimignore or config" : entry.refusal ?? (entry.alwaysConfirm ? "confirmation required" : "configured ports and project policy apply")}`);
    console.log(report.protected
      ? "  Next: port is protected; inspect configuration with 'port-reclaim config explain' if unintended."
      : entry.refusal
        ? `  Next: ${entry.refusal}`
        : `  Next: stop the server in its original terminal, or run port-reclaim ${report.port} --confirm.`);
    if (entry.parent) console.log("  If it returns after termination, inspect this parent for a watcher or supervisor.");
    const sup = inferSupervisorHint(entry);
    if (sup) console.log(`  Supervisor (${sup.confidence}): ${sup.hint}`);
  }
  for (const container of report.containers ?? []) {
    console.log(`  Docker: ${container.name} (${container.id.slice(0, 12)})${container.service ? `; Compose service ${container.service}` : ""}${container.project ? `; project ${container.project}` : ""}`);
    console.log(`  Suggested action: docker stop ${container.id}`);
  }
  for (const step of report.nextSteps ?? []) {
    if (doctor || ["refused", "failed", "restarted", "unverifiable", "invisible", "host-occupied", "declined"].includes(report.state)) {
      console.log(`  Hint: ${step}`);
    }
  }
  for (const warning of report.warnings ?? []) console.error(`  Diagnostic warning: ${warning}`);
}

function reportPlanHuman(plan: PlanResult): void {
  for (const entry of plan.ports) {
    const color = entry.action === "no-action" || entry.action === "would-reclaim" ? "green" : "yellow";
    console.log(`${paint(color, `[${entry.action}]`)} Port ${entry.port} (${entry.reasonCode}): ${entry.reason}`);
    if (entry.affectedPorts.length > 1) {
      console.log(`  Affected ports: ${entry.affectedPorts.join(", ")}`);
    }
    for (const proc of entry.processes) {
      console.log(`  Owner: ${describe(proc)}`);
    }
    for (const step of entry.nextSteps ?? []) {
      console.log(`  Hint: ${step}`);
    }
  }
}

async function handleConfigCommand(options: CliOptions): Promise<number> {
  const cwd = process.cwd();
  try {
    if (options.configAction === "explain") {
      const wt = await getWorktreeContext(cwd);
      const { config, provenance } = await loadConfigWithProvenance(cwd, options.workspace, options.profile, wt?.branch);
      if (options.json) {
        console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, config, provenance, ...(wt ? { worktree: wt } : {}) }));
      } else {
        console.log(`Effective ports: ${config.ports.length ? config.ports.join(", ") : "(none)"}`);
        if (provenance.portsSource) console.log(`  ports source: ${provenance.portsSource}`);
        console.log(`Protected ports: ${config.ignore.length ? config.ignore.join(", ") : "(none)"}`);
        for (const p of config.ignore) console.log(`  ${p}: ${(provenance.ignoreSources[p] ?? []).join(" -> ")}`);
        console.log(`Services: ${config.services ? Object.keys(config.services).join(", ") : "(none)"}`);
        for (const port of config.ports) {
          const selection = resolveEndpointSelection(port, config.endpoints, options);
          console.log(`  ${port}: ${selection.host ?? "*"}/${selection.protocol ?? "tcp+udp"}${options.host || options.protocol ? " (CLI selection takes precedence)" : ""}`);
        }
        for (const [name, ports] of Object.entries(config.services ?? {})) {
          const src = provenance.serviceSources[name];
          console.log(`  ${name}: [${ports.join(", ")}] (from ${src?.source ?? "unknown"}${src?.overridden.length ? `; overrode ${src.overridden.join(", ")}` : ""})`);
          for (const endpoint of config.serviceEndpoints?.[name] ?? []) {
            console.log(`    ${endpoint.port}: ${endpoint.host ?? "*"}/${endpoint.protocol ?? "tcp+udp"}${endpoint.label ? ` (${endpoint.label})` : ""}`);
          }
        }
        if (provenance.profileApplied) console.log(`Profile applied: ${provenance.profileApplied}`);
        if (provenance.worktreeApplied) console.log(`Worktree applied: ${provenance.worktreeApplied}`);
        console.log(`Files inspected: ${provenance.files.length ? provenance.files.join(", ") : "(none)"}`);
      }
      return 0;
    }

    if (options.configAction === "lint") {
      const wt = await getWorktreeContext(cwd);
      const result = await lintConfig(cwd, options.workspace, options.profile, wt?.branch);
      const failed = !result.ok || (Boolean(options.strict) && result.warnings.length > 0);
      if (options.json) {
        console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, ...result, ok: !failed }));
      } else {
        for (const issue of result.errors) console.error(paint("red", `[error] ${issue.code}: ${issue.message}`));
        for (const issue of result.warnings) console.log(paint("yellow", `[warning] ${issue.code}: ${issue.message}`));
        if (!result.errors.length && !result.warnings.length) console.log(paint("green", "Configuration lint passed with no issues."));
      }
      return failed ? 1 : 0;
    }

    if (options.configAction === "catalog") {
      const { config, provenance } = await loadConfigWithProvenance(cwd, options.workspace, options.profile);
      const catalog = Object.entries(config.services ?? {}).map(([name, ports]) => ({
        name,
        ports,
        description: config.serviceMeta?.[name]?.description,
        protocol: config.serviceMeta?.[name]?.protocol,
        shared: config.serviceMeta?.[name]?.shared,
        source: provenance.serviceSources[name]?.source,
      }));
      if (options.json) {
        console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, catalog }));
      } else if (!catalog.length) {
        console.log("No named services configured.");
      } else {
        for (const item of catalog) {
          const proto = item.protocol ? ` (${item.protocol})` : "";
          const desc = item.description ? ` — ${item.description}` : "";
          const shared = item.shared ? " [shared]" : "";
          console.log(`${paint("bold", item.name)}: [${item.ports.join(", ")}]${proto}${shared}${desc}`);
        }
      }
      return 0;
    }

    if (options.configAction === "migrate") {
      const apply = Boolean(options.apply) && !options.dryRun;
      const result = await migrateConfig(cwd, apply);
      if (options.json) {
        console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, ...result }));
      } else {
        console.log(`Config file: ${result.file}`);
        console.log(result.changed ? (apply ? paint("green", `Migrated (backup: ${result.backupFile}).`) : "Proposed config:") : "Already up to date.");
        if (result.changed && !apply) console.log(JSON.stringify(result.after, null, 2));
        for (const w of result.warnings) console.log(paint("yellow", `Warning: ${w}`));
      }
      return 0;
    }
  } catch (error) {
    if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, error: (error as Error).message }));
    else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
    return error instanceof ConfigError ? 2 : 1;
  }
  return 2;
}

async function handleInitCommand(options: CliOptions): Promise<number> {
  const cwd = process.cwd();
  try {
    const proposal = await discoverProjectServices(cwd);
    let writtenPath: string | undefined;
    if (options.write && !options.dryRun) {
      writtenPath = await writeInitConfig(cwd, proposal, options.force);
    }
    if (options.json) {
      console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, ...proposal, ...(writtenPath ? { writtenPath } : {}) }));
    } else {
      console.log(`Discovered ${proposal.suggestions.length} service suggestion(s) in ${cwd}:`);
      for (const s of proposal.suggestions) {
        console.log(`  ${s.name}: [${s.ports.join(", ")}] (${s.source}, confidence: ${s.confidence}${s.unresolved?.length ? `, unresolved: ${s.unresolved.join(", ")}` : ""})`);
      }
      if (writtenPath) console.log(paint("green", `Wrote ${writtenPath}`));
      else {
        console.log("\nProposed port-reclaim.config.json (pass --write to save):");
        console.log(JSON.stringify(proposal.config, null, 2));
      }
      for (const w of proposal.warnings) console.log(paint("yellow", `Warning: ${w}`));
    }
    return 0;
  } catch (error) {
    if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, error: (error as Error).message }));
    else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
    return error instanceof ConfigError ? 2 : 1;
  }
}

export async function main(argv: string[] = process.argv.slice(2), runner: ProcessRunner = createProcessRunner()): Promise<number> {
  const options = parseArgs(argv);
  if (!options) {
    if (argv.includes("--json") || argv.includes("-j")) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, error: "Invalid arguments." }));
    else printUsage();
    return 2;
  }
  setColourMode(options.noColor ? "never" : "auto");
  if (options.help) { console.log(USAGE); return 0; }
  if (options.version) { console.log(await version()); return 0; }
  if (options.force && options.subcommand !== "init") {
    return fail(options, "--force only overwrites a config for init; it never authorises terminating a process. Use --yes for that.", 2);
  }
  if (options.subcommand === "config") return handleConfigCommand(options);
  if (options.subcommand === "init") return handleInitCommand(options);
  if (options.subcommand === "completion" && options.shell) {
    const wt = await getWorktreeContext(process.cwd());
    const [services, profiles] = await Promise.all([
      completeServices(process.cwd(), options.workspace, options.profile, wt?.branch),
      completeProfiles(process.cwd(), options.workspace, options.profile, wt?.branch),
    ]);
    console.log(generateCompletion(options.shell, [...new Set([...services, ...profiles])]));
    return 0;
  }
  if (options.subcommand === "suggest-port") {
    let config: ReclaimConfig;
    try {
      config = await loadConfig(process.cwd(), options.workspace, options.profile);
    } catch (error) {
      return fail(options, (error as Error).message, 2, true);
    }
    const suggestion = await suggestFreePort({
      startPort: options.startPort ?? options.ports[0] ?? 3000,
      host: options.host,
      protocol: options.protocol,
      ignore: config.ignore,
    }, runner);
    if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, ...suggestion }));
    else {
      console.log(paint("green", `Suggested free port: ${suggestion.port} (${suggestion.host}/${suggestion.protocol})`));
      console.log(`Note: ${suggestion.note}`);
      console.log(`  Vite:   ${suggestion.frameworkExamples.vite}`);
      console.log(`  Next:   ${suggestion.frameworkExamples.next}`);
      console.log(`  Python: ${suggestion.frameworkExamples.python}`);
    }
    return 0;
  }
  if (options.subcommand === "history") {
    const cwd = process.cwd();
    if (options.historyAction === "clear") {
      await clearConflictHistory(cwd);
      if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, cleared: true }));
      else console.log("Cleared local conflict history.");
      return 0;
    }
    const entries = await readConflictHistory(cwd);
    if (options.historyAction === "summary") {
      const summary = summarizeConflictHistory(entries);
      if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, summary }));
      else console.log(`History entries: ${summary.totalEntries}`);
      return 0;
    }
    if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, entries }));
    else {
      if (!entries.length) console.log("No conflict history recorded.");
      for (const e of entries) console.log(`[${e.timestamp}] Port ${e.port}: ${e.state}${e.reasonCode ? ` (${e.reasonCode})` : ""}${e.ownerName ? ` — ${e.ownerName}` : ""}`);
    }
    return 0;
  }
  if (options.subcommand === "run") {
    if (!options.ports.length) { return fail(options, "run requires --port <port>.", 2); }
    if (!options.runCommand?.length) { return fail(options, "run requires '-- <command>' after options.", 2); }
    if (options.check || options.list) { return fail(options, "run cannot be combined with --check or --list.", 2); }
    if (options.json && !options.dryRun) {
      return fail(options, "run inherits the child's stdout, so --json is only supported with --dry-run.", 2);
    }
    if (options.yes && (options.confirm || options.sameProjectOnly)) {
      return fail(options, "--yes cannot be combined with --confirm or --same-project-only.", 2);
    }
    let config: ReclaimConfig;
    try {
      const wt = await getWorktreeContext(process.cwd());
      config = await loadConfig(process.cwd(), options.workspace, options.profile, wt?.branch);
    } catch (error) {
      return fail(options, (error as Error).message, 2);
    }
    if (options.dryRun) {
      try {
        const plan = await planReclaim(options.ports, {
          ...options,
          endpoints: config.endpoints,
          match: undefined,
          alwaysConfirm: options.confirm,
          sameProjectOnly: options.sameProjectOnly,
        }, runner);
        if (options.json) console.log(JSON.stringify({ ...plan, command: options.runCommand }));
        else {
          reportPlanHuman(plan);
          console.log(`Would launch: ${options.runCommand.join(" ")}`);
        }
        return 0;
      } catch (error) {
        return fail(options, (error as Error).message, error instanceof ConfigError ? 2 : 1);
      }
    }
    let waitHost: string | undefined;
    if (options.waitReady) {
      if (options.ports.length !== 1) { return fail(options, "run --wait-ready requires exactly one --port.", 2); }
      const selection = resolveEndpointSelection(options.ports[0], config.endpoints, options);
      if (selection.protocol === "udp") { return fail(options, "run --wait-ready cannot probe a UDP endpoint; use tcp or http readiness.", 2); }
      waitHost = selection.host ?? "127.0.0.1";
    }
    let session: Awaited<ReturnType<typeof runWithPort>>;
    try {
      session = await runWithPort(options.ports, options.runCommand, {
        ...options,
        endpoints: config.endpoints,
        match: undefined,
        alwaysConfirm: options.confirm,
        sameProjectOnly: options.sameProjectOnly,
        confirm,
        ...(options.waitReady ? {
          wait: {
            port: options.ports[0],
            host: waitHost,
            protocol: options.waitProtocol ?? "tcp",
            path: options.waitPath,
            timeoutMs: options.waitTimeoutMs ?? 10_000,
          },
        } : {}),
      }, runner);
    } catch (error) {
      return fail(options, (error as Error).message, error instanceof ConfigError ? 2 : 1);
    }
    if (options.waitReady && session.readiness && !session.readiness.ready) {
      console.error(`port-reclaim: command did not become ready (${session.readiness.status}${session.readiness.detail ? `: ${session.readiness.detail}` : ""}).`);
      return 1;
    }
    return session.exitCode;
  }
  if (options.subcommand === "inspect") {
    if (!options.all) { console.error("inspect requires --all."); return 2; }
    try {
      const overview = await inspectAllListeners(options, runner);
      if (options.json) console.log(JSON.stringify(overview));
      else {
        console.log(`Local listeners (${overview.totalListeners}):`);
        for (const item of overview.listeners) {
          const flags = [
            ...(item.protectedPorts.length ? [`protected: ${item.protectedPorts.join(",")}`] : []),
            ...(item.dataService ? ["data-service"] : []),
          ];
          console.log(`  ${item.name} (PID ${item.pid}): ports [${item.ports.join(", ")}]${item.cwd ? ` in '${item.cwd}'` : ""}${flags.length ? ` [${flags.join("; ")}]` : ""}`);
        }
      }
      return 0;
    } catch (error) {
      if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, error: (error as Error).message }));
      else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
      return error instanceof ConfigError ? 2 : 1;
    }
  }
  if (options.subcommand === "explain") {
    if (!options.errorText) { return fail(options, "explain requires --error-text.", 2); }
    const parsed = parseErrorText(options.errorText);
    if (!parsed) {
      return fail(options, "Could not extract an unambiguous local endpoint from --error-text.", 2);
    }
    const reports = await inspectPorts([parsed.port], { ...options, host: parsed.host, protocol: parsed.protocol, doctor: true }, runner);
    if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, parsed, ports: reports }));
    else {
      console.log(`Parsed endpoint: ${parsed.host ?? "*"}:${parsed.port}${parsed.protocol ? `/${parsed.protocol}` : ""}`);
      for (const report of reports) reportHuman(report, true);
    }
    return 0;
  }
  if (options.yes && ((options.json && !options.dryRun) || options.check || options.doctor || options.confirm || options.sameProjectOnly)) {
    return fail(options, "--json, --check and doctor only report and never terminate; --confirm and --same-project-only also cannot be combined with --yes.", 2);
  }
  if (options.sameProjectOnly && options.confirm) {
    return fail(options, "--same-project-only cannot be combined with --confirm.", 2);
  }
  if (options.docker && !options.doctor) { return fail(options, "--docker requires doctor.", 2); }
  if (options.environment && !options.doctor) { return fail(options, "--environment requires doctor.", 2); }
  if (options.environment && options.doctor) {
    const envReport = await checkEnvironmentCapabilities();
    if (options.json) {
      console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, environment: envReport }));
    } else {
      console.log(`Platform: ${envReport.platform} (${envReport.arch}), Node ${envReport.nodeVersion}, namespace: ${envReport.namespace}`);
      for (const cap of envReport.capabilities) {
        console.log(`  ${cap.name}: ${cap.status}${cap.detail ? ` (${cap.detail})` : ""}`);
      }
    }
    return 0;
  }
  let pattern: RegExp | undefined;
  if (options.match !== undefined) {
    try { pattern = new RegExp(options.match, "i"); }
    catch { return fail(options, `'${options.match}' is not a valid regular expression.`, 2); }
    if (options.ports.length || options.services?.length) { return fail(options, "Pass either ports or --match, not both.", 2); }
  }
  const wt = options.doctor || options.profile === undefined ? await getWorktreeContext(process.cwd()) : undefined;
  let ports: number[];
  let endpoints: EndpointTarget[] | undefined;
  try {
    const { config } = await loadConfigWithProvenance(process.cwd(), options.workspace, options.profile, wt?.branch);
    ports = [...options.ports];
    endpoints = [...(config.endpoints ?? [])];
    for (const name of options.services ?? []) {
      if (!config.services || !Object.hasOwn(config.services, name)) throw new Error(`Unknown service '${name}'. Configure it in services.`);
      ports.push(...config.services[name]);
      endpoints.push(...(config.serviceEndpoints?.[name] ?? []));
    }
    if (!ports.length && !pattern) ports = config.ports;
  } catch (error) { return fail(options, (error as Error).message, 2, true); }
  if (pattern) {
    let found: PortProcess[];
    try {
      found = await runner.discoverListening(pattern, options);
    } catch (error) {
      if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, match: options.match, ports: [], error: (error as Error).message }));
      else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
      return 1;
    }
    ports = [...new Set(found.flatMap((entry) => entry.sockets
      ? entry.sockets.filter((socket) => socketMatches(socket, options)).map((socket) => socket.port)
      : entry.ports ?? []))].sort((a, b) => a - b);
    if (!ports.length) {
      if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, match: options.match, ports: [] }));
      else console.log(`No listening process matches '${options.match}'.`);
      return 0;
    }
  }
  ports = [...new Set(ports)];
  if (!ports.length) { printUsage(); return 2; }
  if (options.dryRun) {
    try {
      const plan = await planReclaim(ports, {
        ...options,
        endpoints,
        match: pattern,
        worktreeKey: wt?.branch,
        alwaysConfirm: options.confirm,
        sameProjectOnly: options.sameProjectOnly,
      }, runner);
      if (options.json) console.log(JSON.stringify({ ...(pattern ? { match: options.match } : {}), ...plan }));
      else reportPlanHuman(plan);
      return options.check && plan.ports.some((entry) => entry.action !== "no-action") ? 1 : 0;
    } catch (error) {
      if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, ports: [], error: (error as Error).message }));
      else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
      return 1;
    }
  }
  if (options.watch && !options.doctor) { return fail(options, "--watch requires doctor.", 2); }
  if (options.bundlePath && !options.doctor) { return fail(options, "--bundle requires doctor.", 2); }
  if (options.doctor && options.bundlePath) {
    const bundle = await buildSupportBundle(ports, options, runner);
    const written = await writeSupportBundle(options.bundlePath, bundle);
    if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, bundlePath: written, bundle }));
    else console.log(paint("green", `Wrote redacted support bundle to ${written}`));
    return 0;
  }
  if (options.doctor && options.watch) {
    const ac = new AbortController();
    const onSigInt = () => ac.abort();
    process.once("SIGINT", onSigInt);
    try {
      const watchResult = await watchPorts(ports, {
        ...options,
        signal: ac.signal,
        onTransition: (t) => {
          if (options.ndjson) console.log(JSON.stringify(t));
          else if (!options.json) console.log(`[${t.timestamp}] Port ${t.port}: ${t.state} (${t.owners.map((o) => `${o.name}:${o.pid}`).join(", ") || "none"})`);
        },
      }, runner);
      if (options.json) console.log(JSON.stringify(watchResult));
      else if (!options.ndjson && watchResult.timeline.length) {
        console.log("\nTimeline summary:");
        for (const group of watchResult.timeline) console.log(`  ${group.hypothesis}`);
      }
      return 0;
    } finally {
      process.removeListener("SIGINT", onSigInt);
    }
  }
  if (options.json || options.list || options.doctor || options.check) {
    let reports: PortReport[];
    try {
      reports = await inspectPorts(ports, { ...options, endpoints, worktreeKey: wt?.branch }, runner);
    } catch (error) {
      if (options.json) console.log(JSON.stringify({ schemaVersion: REPORT_SCHEMA_VERSION, ports: [], error: (error as Error).message }));
      else console.error(paint("red", `port-reclaim: ${(error as Error).message}`));
      return error instanceof ConfigError ? 2 : 1;
    }
    if (options.json) {
      console.log(JSON.stringify({
        schemaVersion: REPORT_SCHEMA_VERSION,
        ...(pattern ? { match: options.match } : {}),
        ...(options.doctor && wt ? { worktree: wt } : {}),
        ports: reports,
      }));
    } else {
      if (options.doctor && wt) {
        console.log(`Git worktree: ${wt.root}${wt.branch ? ` (branch ${wt.branch})` : ""}${wt.isSecondaryWorktree ? " [secondary worktree]" : ""}`);
      }
      for (const report of reports) {
        reportHuman(report, !!options.doctor);
        if (options.doctor) {
          const ns = diagnoseNamespaceBind(report.port, options);
          console.log(`  Namespace: ${ns.namespace}, scope: ${ns.bindingScope}, probe: ${ns.probeEndpoint}`);
          if (ns.note) console.log(`  Note: ${ns.note}`);
        }
      }
    }
    return options.check && reports.some((report) => report.state !== "free") ? 1 : 0;
  }
  let result: ReclaimResult;
  try {
    result = await reclaimPorts(ports, { ...options, endpoints, worktreeKey: wt?.branch, match: pattern, alwaysConfirm: options.confirm, sameProjectOnly: options.sameProjectOnly, confirm }, runner);
  } catch (error) {
    if (error instanceof ConfigError) return fail(options, (error as Error).message, 2);
    throw error;
  }
  if (options.recordHistory) {
    await appendConflictHistory(process.cwd(), result.ports.map((r) => ({
      timestamp: new Date().toISOString(),
      port: r.port,
      state: r.state,
      reasonCode: r.reasonCode,
      ownerName: r.processes[0]?.name,
      cwd: r.processes[0]?.cwd,
    })));
  }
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

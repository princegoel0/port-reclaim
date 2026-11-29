import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface DiscoveredServiceSuggestion {
  name: string;
  ports: number[];
  source: string;
  confidence: "high" | "medium" | "low";
  unresolved?: string[];
}

export interface InitProposal {
  cwd: string;
  suggestions: DiscoveredServiceSuggestion[];
  config: {
    $schema: string;
    ports: number[];
    ignore: number[];
    services: Record<string, number[]>;
  };
  warnings: string[];
}

async function readOptionalText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

function validPort(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

export function extractPortsFromScript(script: string): { ports: number[]; unresolved: string[] } {
  const ports = new Set<number>();
  const unresolved: string[] = [];
  for (const match of script.matchAll(/(?:--port(?:=|\s+)|-p\s+|PORT=)(\d{1,5})\b/g)) {
    const p = Number(match[1]);
    if (validPort(p)) ports.add(p);
  }
  for (const match of script.matchAll(/(?:--port(?:=|\s+)|-p\s+|PORT=)(\$\{?[A-Za-z_]\w*\}?)/g)) {
    unresolved.push(match[1]);
  }
  return { ports: [...ports], unresolved };
}

export function extractComposeServices(content: string): DiscoveredServiceSuggestion[] {
  const suggestions: DiscoveredServiceSuggestion[] = [];
  let inServices = false;
  let currentService: string | undefined;
  let serviceIndent = -1;
  let inPorts = false;
  let portsIndent = -1;
  const collected = new Map<string, { ports: Set<number>; unresolved: Set<string> }>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.search(/\S/);
    const trimmed = line.trim();

    if (indent === 0) {
      inServices = trimmed === "services:";
      currentService = undefined;
      inPorts = false;
      continue;
    }
    if (!inServices) continue;

    if (serviceIndent === -1 || indent <= serviceIndent) {
      const svcMatch = trimmed.match(/^([a-zA-Z][\w-]*):\s*$/);
      if (svcMatch) {
        serviceIndent = indent;
        currentService = svcMatch[1];
        inPorts = false;
        if (!collected.has(currentService)) collected.set(currentService, { ports: new Set(), unresolved: new Set() });
      }
      continue;
    }

    if (currentService) {
      if (trimmed === "ports:") {
        inPorts = true;
        portsIndent = indent;
        continue;
      }
      if (inPorts && indent <= portsIndent && !trimmed.startsWith("-")) {
        inPorts = false;
      }
      if (inPorts && trimmed.startsWith("-")) {
        const spec = trimmed.slice(1).trim().replace(/^["']|["']$/g, "");
        const varMatch = spec.match(/(\$\{[^}]+\}|\$[A-Za-z_]\w*)/);
        if (varMatch) collected.get(currentService)!.unresolved.add(varMatch[1]);
        const hostMatch = spec.match(/^(?:[\d.]+:)?(\d{1,5}):\d{1,5}(?:\/(?:tcp|udp))?$/);
        if (hostMatch) {
          const port = Number(hostMatch[1]);
          if (validPort(port)) collected.get(currentService)!.ports.add(port);
        }
      }
    }
  }

  for (const [name, data] of collected) {
    if (data.ports.size > 0 || data.unresolved.size > 0) {
      suggestions.push({
        name,
        ports: [...data.ports],
        source: "docker-compose",
        confidence: data.ports.size > 0 ? "high" : "low",
        ...(data.unresolved.size > 0 ? { unresolved: [...data.unresolved] } : {}),
      });
    }
  }
  return suggestions;
}

export async function discoverProjectServices(cwd: string): Promise<InitProposal> {
  const suggestions: DiscoveredServiceSuggestion[] = [];
  const warnings: string[] = [];

  const pkgText = await readOptionalText(path.join(cwd, "package.json"));
  if (pkgText) {
    try {
      const pkg = JSON.parse(pkgText.replace(/^\uFEFF/, "")) as { scripts?: Record<string, string> };
      for (const [scriptName, cmd] of Object.entries(pkg.scripts ?? {})) {
        if (typeof cmd !== "string") continue;
        const { ports, unresolved } = extractPortsFromScript(cmd);
        if (ports.length || unresolved.length) {
          suggestions.push({
            name: scriptName.replace(/[^a-zA-Z0-9_-]/g, "-"),
            ports,
            source: `package.json#scripts.${scriptName}`,
            confidence: ports.length ? "high" : "low",
            ...(unresolved.length ? { unresolved } : {}),
          });
        }
      }
    } catch {
      warnings.push("Could not parse package.json while scanning scripts.");
    }
  }

  for (const composeFile of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
    const text = await readOptionalText(path.join(cwd, composeFile));
    if (text) {
      for (const item of extractComposeServices(text)) {
        suggestions.push({ ...item, source: composeFile });
      }
    }
  }

  for (const envFile of [".env", ".env.example"]) {
    const text = await readOptionalText(path.join(cwd, envFile));
    if (!text) continue;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      // Read ONLY explicit PORT or *_PORT variables; never read or expose secrets.
      const match = line.match(/^(PORT|[A-Z][A-Z0-9_]*_PORT)\s*=\s*["']?(\d{1,5})["']?\s*$/);
      if (match) {
        const port = Number(match[2]);
        if (validPort(port)) {
          const svcName = match[1] === "PORT" ? "app" : match[1].replace(/_PORT$/, "").toLowerCase().replace(/_/g, "-");
          suggestions.push({ name: svcName, ports: [port], source: `${envFile}#${match[1]}`, confidence: "medium" });
        }
      }
    }
  }

  for (const viteFile of ["vite.config.ts", "vite.config.js", "vite.config.mjs"]) {
    const text = await readOptionalText(path.join(cwd, viteFile));
    if (!text) continue;
    const match = text.match(/server\s*:\s*\{[\s\S]{0,200}?\bport\s*:\s*(\d{1,5})\b/);
    if (match) {
      const port = Number(match[1]);
      if (validPort(port)) {
        suggestions.push({ name: "vite", ports: [port], source: viteFile, confidence: "medium" });
      }
    }
  }

  const services: Record<string, number[]> = Object.create(null);
  const allPorts = new Set<number>();
  for (const item of suggestions) {
    if (!item.ports.length || !/^[a-zA-Z][\w-]*$/.test(item.name)) continue;
    if (!services[item.name]) services[item.name] = [];
    for (const p of item.ports) {
      if (!services[item.name].includes(p)) services[item.name].push(p);
      allPorts.add(p);
    }
  }

  return {
    cwd,
    suggestions,
    config: {
      $schema: "https://unpkg.com/port-reclaim/port-reclaim.schema.json",
      ports: [...allPorts],
      ignore: [],
      services,
    },
    warnings,
  };
}

export async function writeInitConfig(cwd: string, proposal: InitProposal, force = false): Promise<string> {
  const target = path.join(cwd, "port-reclaim.config.json");
  if (!force) {
    const existing = await readOptionalText(target);
    if (existing !== undefined) {
      throw new Error(`${target} already exists. Pass --force to overwrite it.`);
    }
  }
  await writeFile(target, `${JSON.stringify(proposal.config, null, 2)}\n`, "utf8");
  return target;
}

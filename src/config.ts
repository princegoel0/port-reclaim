import { copyFile, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import type { Protocol, Selection } from "./process.js";

export const RESERVED_SUBCOMMANDS = new Set([
  "doctor",
  "config",
  "init",
  "inspect",
  "explain",
  "run",
  "suggest-port",
  "completion",
  "history",
]);

export interface ProfileConfig {
  ports?: number[];
  ignore?: number[];
  services?: string[];
}

export interface ServiceMetadata {
  description?: string;
  protocol?: Protocol;
  shared?: boolean;
}

export interface WorktreeTargetConfig {
  ports?: number[];
  services?: string[];
  profile?: string;
}

export interface EndpointTarget {
  port: number;
  protocol?: Protocol;
  host?: string;
  label?: string;
}

export interface ReclaimConfig {
  ports: number[];
  ignore: number[];
  services?: Record<string, number[]>;
  endpoints?: EndpointTarget[];
  serviceEndpoints?: Record<string, EndpointTarget[]>;
  profiles?: Record<string, ProfileConfig>;
  serviceMeta?: Record<string, ServiceMetadata>;
  worktrees?: Record<string, WorktreeTargetConfig>;
}

export interface ConfigProvenance {
  files: string[];
  portsSource?: string;
  ignoreSources: Record<number, string[]>;
  serviceSources: Record<string, { source: string; overridden: string[] }>;
  profileApplied?: string;
  worktreeApplied?: string;
}

export interface ConfigLintIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  source?: string;
}

export interface ConfigLintResult {
  ok: boolean;
  errors: ConfigLintIssue[];
  warnings: ConfigLintIssue[];
  provenance: ConfigProvenance;
}

export interface ConfigMigrationResult {
  file: string;
  changed: boolean;
  before: unknown;
  after: unknown;
  warnings: string[];
  backupFile?: string;
}

export class ConfigError extends Error {}

function parseTargetList(value: unknown, field: string): { ports: number[]; endpoints: EndpointTarget[] } {
  if (value === undefined) return { ports: [], endpoints: [] };
  if (!Array.isArray(value)) throw new ConfigError(`${field} must be an array of ports or endpoint objects.`);
  const ports: number[] = [];
  const endpoints: EndpointTarget[] = [];
  for (const entry of value) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const obj = entry as Record<string, unknown>;
      const port = typeof obj.port === "number" ? obj.port : NaN;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${field} contains an invalid endpoint port: ${String(obj.port)}.`);
      if (obj.protocol !== undefined && obj.protocol !== "tcp" && obj.protocol !== "udp") throw new ConfigError(`${field} contains invalid protocol.`);
      if (obj.host !== undefined && (typeof obj.host !== "string" || !isIP(obj.host))) throw new ConfigError(`${field} host must be an IPv4 or IPv6 address.`);
      if (obj.label !== undefined && typeof obj.label !== "string") throw new ConfigError(`${field} label must be a string.`);
      ports.push(port);
      endpoints.push({
        port,
        ...(obj.protocol !== undefined ? { protocol: obj.protocol } : {}),
        ...(obj.host !== undefined ? { host: obj.host } : {}),
        ...(obj.label !== undefined ? { label: obj.label } : {}),
      });
    } else {
      const port = typeof entry === "number" ? entry : typeof entry === "string" && /^\d+$/.test(entry) ? Number(entry) : NaN;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${field} contains an invalid port: ${String(entry)}.`);
      ports.push(port);
    }
  }
  return { ports: [...new Set(ports)], endpoints };
}

function portList(value: unknown, field: string): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${field} must be an array of ports.`);
  return [...new Set(value.map((entry) => {
    const port = typeof entry === "number" ? entry : typeof entry === "string" && /^\d+$/.test(entry) ? Number(entry) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${field} contains an invalid port: ${String(entry)}.`);
    return port;
  }))];
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !/^[a-zA-Z][\w-]*$/.test(item))) {
    throw new ConfigError(`${field} must be an array of valid service names.`);
  }
  return [...new Set(value as string[])];
}

export function parseReclaimignore(content: string): number[] {
  const values = content.split(/\r?\n/).map((line) => line.split("#")[0].trim()).filter(Boolean);
  return portList(values, ".reclaimignore");
}

export function parseConfig(value: unknown): ReclaimConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigError("Configuration must be an object.");
  const config = value as Record<string, unknown>;
  const allowedKeys = ["$schema", "ports", "ignore", "services", "profiles", "serviceMeta", "worktrees"];
  for (const key of Object.keys(config)) {
    if (!allowedKeys.includes(key)) throw new ConfigError(`Unknown configuration key '${key}'.`);
  }
  if (config.$schema !== undefined && typeof config.$schema !== "string") throw new ConfigError("$schema must be a string.");
  const parsedPorts = parseTargetList(config.ports, "ports");
  const result: ReclaimConfig = {
    ports: parsedPorts.ports,
    ignore: portList(config.ignore, "ignore"),
    ...(parsedPorts.endpoints.length ? { endpoints: parsedPorts.endpoints } : {}),
  };
  if (config.services !== undefined) {
    if (!config.services || typeof config.services !== "object" || Array.isArray(config.services)) throw new ConfigError("services must be an object mapping names to port arrays.");
    result.services = Object.create(null) as Record<string, number[]>;
    result.serviceEndpoints = Object.create(null) as Record<string, EndpointTarget[]>;
    for (const [name, ports] of Object.entries(config.services)) {
      if (!/^[a-zA-Z][\w-]*$/.test(name) || RESERVED_SUBCOMMANDS.has(name)) throw new ConfigError(`Invalid service name '${name}'.`);
      const parsed = parseTargetList(ports, `services.${name}`);
      if (!parsed.ports.length) throw new ConfigError(`services.${name} must contain at least one port.`);
      result.services[name] = parsed.ports;
      if (parsed.endpoints.length) result.serviceEndpoints[name] = parsed.endpoints;
    }
    if (!Object.keys(result.serviceEndpoints).length) delete result.serviceEndpoints;
  }
  if (config.profiles !== undefined) {
    if (!config.profiles || typeof config.profiles !== "object" || Array.isArray(config.profiles)) throw new ConfigError("profiles must be an object.");
    result.profiles = Object.create(null) as Record<string, ProfileConfig>;
    for (const [name, rawProfile] of Object.entries(config.profiles)) {
      if (!/^[a-zA-Z][\w-]*$/.test(name)) throw new ConfigError(`Invalid profile name '${name}'.`);
      if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) throw new ConfigError(`profiles.${name} must be an object.`);
      const prof = rawProfile as Record<string, unknown>;
      for (const k of Object.keys(prof)) {
        if (!["ports", "ignore", "services"].includes(k)) throw new ConfigError(`Unknown key '${k}' in profiles.${name}.`);
      }
      result.profiles[name] = {
        ...(prof.ports !== undefined ? { ports: portList(prof.ports, `profiles.${name}.ports`) } : {}),
        ...(prof.ignore !== undefined ? { ignore: portList(prof.ignore, `profiles.${name}.ignore`) } : {}),
        ...(prof.services !== undefined ? { services: stringList(prof.services, `profiles.${name}.services`) } : {}),
      };
    }
  }
  if (config.serviceMeta !== undefined) {
    if (!config.serviceMeta || typeof config.serviceMeta !== "object" || Array.isArray(config.serviceMeta)) throw new ConfigError("serviceMeta must be an object.");
    result.serviceMeta = Object.create(null) as Record<string, ServiceMetadata>;
    for (const [name, rawMeta] of Object.entries(config.serviceMeta)) {
      if (!rawMeta || typeof rawMeta !== "object" || Array.isArray(rawMeta)) throw new ConfigError(`serviceMeta.${name} must be an object.`);
      const meta = rawMeta as Record<string, unknown>;
      if (meta.description !== undefined && typeof meta.description !== "string") throw new ConfigError(`serviceMeta.${name}.description must be a string.`);
      if (meta.protocol !== undefined && meta.protocol !== "tcp" && meta.protocol !== "udp") throw new ConfigError(`serviceMeta.${name}.protocol must be tcp or udp.`);
      if (meta.shared !== undefined && typeof meta.shared !== "boolean") throw new ConfigError(`serviceMeta.${name}.shared must be a boolean.`);
      result.serviceMeta[name] = {
        ...(meta.description !== undefined ? { description: meta.description } : {}),
        ...(meta.protocol !== undefined ? { protocol: meta.protocol } : {}),
        ...(meta.shared !== undefined ? { shared: meta.shared } : {}),
      };
    }
  }
  if (config.worktrees !== undefined) {
    if (!config.worktrees || typeof config.worktrees !== "object" || Array.isArray(config.worktrees)) throw new ConfigError("worktrees must be an object.");
    result.worktrees = Object.create(null) as Record<string, WorktreeTargetConfig>;
    for (const [name, rawWt] of Object.entries(config.worktrees)) {
      if (!rawWt || typeof rawWt !== "object" || Array.isArray(rawWt)) throw new ConfigError(`worktrees.${name} must be an object.`);
      const wt = rawWt as Record<string, unknown>;
      if (wt.profile !== undefined && typeof wt.profile !== "string") throw new ConfigError(`worktrees.${name}.profile must be a string.`);
      result.worktrees[name] = {
        ...(wt.ports !== undefined ? { ports: portList(wt.ports, `worktrees.${name}.ports`) } : {}),
        ...(wt.services !== undefined ? { services: stringList(wt.services, `worktrees.${name}.services`) } : {}),
        ...(wt.profile !== undefined ? { profile: wt.profile } : {}),
      };
    }
  }
  return result;
}

export function parsePackageConfig(json: unknown): ReclaimConfig {
  if (!json || typeof json !== "object" || !("port-reclaim" in json)) return { ports: [], ignore: [] };
  return parseConfig((json as Record<string, unknown>)["port-reclaim"]);
}

async function optionalFile(file: string): Promise<string | undefined> {
  try { return await readFile(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ConfigError(`Cannot read ${file}: ${(error as Error).message}`);
  }
}

export function resolveEndpointSelection(
  port: number,
  endpoints: EndpointTarget[] | undefined,
  override: Selection = {},
): Selection {
  // A complete CLI selection is unambiguous and overrides every declaration field-by-field.
  if (override.protocol && override.host) return { protocol: override.protocol, host: override.host };
  const distinct = new Map<string, { protocol?: Protocol; host?: string }>();
  for (const endpoint of endpoints ?? []) {
    if (endpoint.port !== port) continue;
    const key = `${endpoint.protocol ?? ""}|${endpoint.host ?? ""}`;
    if (!distinct.has(key)) distinct.set(key, { ...(endpoint.protocol ? { protocol: endpoint.protocol } : {}), ...(endpoint.host ? { host: endpoint.host } : {}) });
  }
  // Ambiguity must never turn into unrestricted discovery: that could select and kill an owner the
  // configuration never named. Require a complete CLI selection instead.
  if (distinct.size > 1) {
    throw new ConfigError(`Port ${port} has multiple endpoint declarations; pass both --host and --protocol to choose one.`);
  }
  const endpoint = distinct.values().next().value as { protocol?: Protocol; host?: string } | undefined;
  const protocol = override.protocol ?? endpoint?.protocol;
  const host = override.host ?? endpoint?.host;
  return { ...(protocol ? { protocol } : {}), ...(host ? { host } : {}) };
}

function merge(base: ReclaimConfig, extra: ReclaimConfig): ReclaimConfig {
  const ports = extra.ports.length ? extra.ports : base.ports;
  // A child that replaces the default port list replaces its endpoint declarations too; keeping the
  // parent's endpoints would apply a stale host/protocol to a different target.
  const endpoints = extra.ports.length ? extra.endpoints : base.endpoints;
  const services = base.services || extra.services ? { ...base.services, ...extra.services } : undefined;
  const serviceEndpoints: Record<string, EndpointTarget[]> = {};
  for (const name of Object.keys(services ?? {})) {
    const declared = extra.services && Object.hasOwn(extra.services, name)
      ? extra.serviceEndpoints?.[name]
      : base.serviceEndpoints?.[name];
    if (declared?.length) serviceEndpoints[name] = declared;
  }
  return {
    ports,
    ignore: [...new Set([...base.ignore, ...extra.ignore])],
    ...(endpoints ? { endpoints } : {}),
    ...(services ? { services } : {}),
    ...(Object.keys(serviceEndpoints).length ? { serviceEndpoints } : {}),
    ...(base.profiles || extra.profiles ? { profiles: { ...base.profiles, ...extra.profiles } } : {}),
    ...(base.serviceMeta || extra.serviceMeta ? { serviceMeta: { ...base.serviceMeta, ...extra.serviceMeta } } : {}),
    ...(base.worktrees || extra.worktrees ? { worktrees: { ...base.worktrees, ...extra.worktrees } } : {}),
  };
}

/** Rebuild a `ports` list that keeps each entry's endpoint declaration, so a
 * migration round trip cannot flatten `{port,host,protocol}` down to a number. */
export function toConfiguredTargets(ports: number[], endpoints: EndpointTarget[] | undefined): (number | EndpointTarget)[] {
  const byPort = new Map<number, EndpointTarget[]>();
  for (const endpoint of endpoints ?? []) {
    const list = byPort.get(endpoint.port) ?? [];
    list.push(endpoint);
    byPort.set(endpoint.port, list);
  }
  return ports.flatMap<number | EndpointTarget>((port) => byPort.get(port) ?? [port]);
}

/** Read only cwd by default. An explicit workspace merges root-to-cwd configs;
 * protection lists accumulate and cannot be removed by a child configuration. */
export async function loadConfigWithProvenance(
  cwd: string,
  workspace?: string,
  profile?: string,
  worktreeKey?: string,
): Promise<{ config: ReclaimConfig; provenance: ConfigProvenance }> {
  const current = await realpath(cwd);
  const root = workspace ? await realpath(workspace) : current;
  const relative = path.relative(root, current);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new ConfigError("Current directory must be inside --workspace.");
  const directories = [root];
  if (relative) for (const part of relative.split(path.sep)) directories.push(path.join(directories[directories.length - 1], part));

  let result: ReclaimConfig = { ports: [], ignore: [] };
  const provenance: ConfigProvenance = {
    files: [],
    ignoreSources: {},
    serviceSources: {},
  };

  for (const directory of directories) {
    for (const name of ["package.json", "port-reclaim.config.json"]) {
      const file = path.join(directory, name);
      const content = await optionalFile(file);
      if (content === undefined) continue;
      try {
        const json: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
        const parsed = name === "package.json" ? parsePackageConfig(json) : parseConfig(json);
        const hasData = name === "port-reclaim.config.json" || (json && typeof json === "object" && "port-reclaim" in json);
        if (hasData) provenance.files.push(file);
        if (parsed.ports.length) provenance.portsSource = file;
        for (const p of parsed.ignore) {
          (provenance.ignoreSources[p] ??= []).push(file);
        }
        for (const svc of Object.keys(parsed.services ?? {})) {
          const prior = provenance.serviceSources[svc];
          if (prior) {
            prior.overridden.push(prior.source);
            prior.source = file;
          } else {
            provenance.serviceSources[svc] = { source: file, overridden: [] };
          }
        }
        result = merge(result, parsed);
      } catch (error) { throw new ConfigError(`${file}: ${(error as Error).message}`); }
    }
    const file = path.join(directory, ".reclaimignore");
    const content = await optionalFile(file);
    if (content !== undefined) {
      provenance.files.push(file);
      try {
        const ignored = parseReclaimignore(content);
        for (const p of ignored) {
          (provenance.ignoreSources[p] ??= []).push(file);
        }
        result.ignore = [...new Set([...result.ignore, ...ignored])];
      }
      catch (error) { throw new ConfigError(`${file}: ${(error as Error).message}`); }
    }
  }

  let effectiveProfile = profile;
  if (worktreeKey && result.worktrees && Object.hasOwn(result.worktrees, worktreeKey)) {
    const wt = result.worktrees[worktreeKey];
    provenance.worktreeApplied = worktreeKey;
    if (!effectiveProfile && wt.profile) effectiveProfile = wt.profile;
    const wtPorts = new Set<number>(wt.ports ?? []);
    for (const svc of wt.services ?? []) {
      if (!result.services || !Object.hasOwn(result.services, svc)) {
        throw new ConfigError(`Worktree '${worktreeKey}' references unknown service '${svc}'.`);
      }
      for (const p of result.services[svc]) wtPorts.add(p);
    }
    if (wtPorts.size > 0) result.ports = [...wtPorts];
  }

  if (effectiveProfile) {
    if (!result.profiles || !Object.hasOwn(result.profiles, effectiveProfile)) {
      throw new ConfigError(`Unknown profile '${effectiveProfile}'.`);
    }
    const prof = result.profiles[effectiveProfile];
    provenance.profileApplied = effectiveProfile;
    const profPorts = new Set<number>(prof.ports ?? []);
    for (const svc of prof.services ?? []) {
      if (!result.services || !Object.hasOwn(result.services, svc)) {
        throw new ConfigError(`Profile '${effectiveProfile}' references unknown service '${svc}'.`);
      }
      for (const p of result.services[svc]) profPorts.add(p);
    }
    if (profPorts.size > 0) result.ports = [...profPorts];
    // Profiles can add protections, never remove inherited protections.
    if (prof.ignore?.length) {
      for (const p of prof.ignore) {
        (provenance.ignoreSources[p] ??= []).push(`profile:${effectiveProfile}`);
      }
      result.ignore = [...new Set([...result.ignore, ...prof.ignore])];
    }
  }

  return { config: result, provenance };
}

export async function loadConfig(cwd: string, workspace?: string, profile?: string, worktreeKey?: string): Promise<ReclaimConfig> {
  const { config } = await loadConfigWithProvenance(cwd, workspace, profile, worktreeKey);
  return config;
}

export async function lintConfig(cwd: string, workspace?: string, profile?: string, worktreeKey?: string): Promise<ConfigLintResult> {
  const errors: ConfigLintIssue[] = [];
  const warnings: ConfigLintIssue[] = [];
  const { config, provenance } = await loadConfigWithProvenance(cwd, workspace, profile, worktreeKey);

  const ignoredSet = new Set(config.ignore);
  for (const port of config.ports) {
    if (ignoredSet.has(port)) {
      warnings.push({
        severity: "warning",
        code: "DEFAULT_PORT_IGNORED",
        message: `Default target port ${port} is also in ignore/.reclaimignore and will always be skipped.`,
        source: provenance.portsSource,
      });
    }
  }

  const portToServices = new Map<number, string[]>();
  for (const [name, ports] of Object.entries(config.services ?? {})) {
    const src = provenance.serviceSources[name]?.source;
    if ((provenance.serviceSources[name]?.overridden.length ?? 0) > 0) {
      warnings.push({
        severity: "warning",
        code: "SERVICE_OVERRIDDEN",
        message: `Service '${name}' in ${src} overrides an earlier definition in ${provenance.serviceSources[name].overridden.join(", ")}.`,
        source: src,
      });
    }
    for (const p of ports) {
      const list = portToServices.get(p) ?? [];
      list.push(name);
      portToServices.set(p, list);
      if (ignoredSet.has(p)) {
        warnings.push({
          severity: "warning",
          code: "SERVICE_PORT_IGNORED",
          message: `Service '${name}' targets port ${p}, which is protected by ignore/.reclaimignore.`,
          source: src,
        });
      }
    }
  }

  for (const [port, names] of portToServices) {
    if (names.length > 1) {
      warnings.push({
        severity: "warning",
        code: "DUPLICATE_SERVICE_PORT",
        message: `Port ${port} is assigned to multiple services: ${names.join(", ")}.`,
      });
    }
  }

  const endpointGroups: Array<[string, EndpointTarget[] | undefined]> = [
    ["ports", config.endpoints],
    ...Object.entries(config.serviceEndpoints ?? {}).map(([name, endpoints]) => [`service '${name}'`, endpoints] as [string, EndpointTarget[]]),
  ];
  for (const [source, declared] of endpointGroups) {
    const endpointsByPort = new Map<number, EndpointTarget[]>();
    for (const endpoint of declared ?? []) {
      const list = endpointsByPort.get(endpoint.port) ?? [];
      list.push(endpoint);
      endpointsByPort.set(endpoint.port, list);
    }
    for (const [port, endpoints] of endpointsByPort) {
      const protocols = new Set(endpoints.map((endpoint) => endpoint.protocol ?? "tcp+udp"));
      const hosts = new Set(endpoints.map((endpoint) => endpoint.host ?? "*"));
      if (protocols.size > 1 || hosts.size > 1) {
        warnings.push({
          severity: "warning",
          code: "CONFLICTING_ENDPOINTS",
          message: `Port ${port} has conflicting endpoint declarations in ${source}. Use one consistent host/protocol declaration or pass both --host and --protocol.`,
        });
      }
    }
  }

  for (const [wtName, wt] of Object.entries(config.worktrees ?? {})) {
    if (wt.profile && (!config.profiles || !Object.hasOwn(config.profiles, wt.profile))) {
      errors.push({
        severity: "error",
        code: "UNKNOWN_WORKTREE_PROFILE",
        message: `Worktree '${wtName}' references unknown profile '${wt.profile}'.`,
      });
    }
  }

  return { ok: errors.length === 0, errors, warnings, provenance };
}

export async function migrateConfig(cwd: string, apply = false): Promise<ConfigMigrationResult> {
  const file = path.join(cwd, "port-reclaim.config.json");
  const raw = await optionalFile(file);
  if (raw === undefined) {
    throw new ConfigError(`No standalone port-reclaim.config.json found in ${cwd}.`);
  }
  const before = JSON.parse(raw.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  const warnings: string[] = [];
  const knownKeys = new Set(["$schema", "ports", "ignore", "services", "profiles", "serviceMeta", "worktrees"]);
  for (const key of Object.keys(before)) {
    if (!knownKeys.has(key)) {
      warnings.push(`Unknown field '${key}' cannot be automatically migrated and must be reviewed manually.`);
    }
  }
  const parsed = parseConfig(
    Object.fromEntries(Object.entries(before).filter(([key]) => knownKeys.has(key))),
  );
  const after: Record<string, unknown> = {
    $schema: typeof before.$schema === "string" ? before.$schema : "https://unpkg.com/port-reclaim/port-reclaim.schema.json",
    ports: toConfiguredTargets(parsed.ports, parsed.endpoints),
    ignore: parsed.ignore,
    ...(parsed.services ? { services: Object.fromEntries(Object.entries(parsed.services).map(([name, ports]) => [name, toConfiguredTargets(ports, parsed.serviceEndpoints?.[name])])) } : {}),
    ...(parsed.profiles ? { profiles: parsed.profiles } : {}),
    ...(parsed.serviceMeta ? { serviceMeta: parsed.serviceMeta } : {}),
    ...(parsed.worktrees ? { worktrees: parsed.worktrees } : {}),
  };
  const beforeStr = JSON.stringify(before, null, 2);
  const afterStr = JSON.stringify(after, null, 2);
  const changed = beforeStr !== afterStr;

  let backupFile: string | undefined;
  if (apply && changed) {
    if (warnings.length) {
      throw new ConfigError(`Refusing to apply migration with unresolved warnings: ${warnings.join(" ")}`);
    }
    backupFile = `${file}.bak`;
    await copyFile(file, backupFile);
    const tmp = `${file}.tmp-${process.pid}`;
    await writeFile(tmp, `${afterStr}\n`, "utf8");
    await rename(tmp, file);
  }

  return { file, changed, before, after, warnings, ...(backupFile ? { backupFile } : {}) };
}

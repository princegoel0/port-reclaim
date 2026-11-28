import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

export interface ReclaimConfig {
  ports: number[];
  ignore: number[];
  services?: Record<string, number[]>;
}

export class ConfigError extends Error {}

function portList(value: unknown, field: string): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ConfigError(`${field} must be an array of ports.`);
  return [...new Set(value.map((entry) => {
    const port = typeof entry === "number" ? entry : typeof entry === "string" && /^\d+$/.test(entry) ? Number(entry) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError(`${field} contains an invalid port: ${String(entry)}.`);
    return port;
  }))];
}

export function parseReclaimignore(content: string): number[] {
  const values = content.split(/\r?\n/).map((line) => line.split("#")[0].trim()).filter(Boolean);
  return portList(values, ".reclaimignore");
}

export function parseConfig(value: unknown): ReclaimConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConfigError("Configuration must be an object.");
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (!["$schema", "ports", "ignore", "services"].includes(key)) throw new ConfigError(`Unknown configuration key '${key}'.`);
  }
  if (config.$schema !== undefined && typeof config.$schema !== "string") throw new ConfigError("$schema must be a string.");
  const result: ReclaimConfig = { ports: portList(config.ports, "ports"), ignore: portList(config.ignore, "ignore") };
  if (config.services !== undefined) {
    if (!config.services || typeof config.services !== "object" || Array.isArray(config.services)) throw new ConfigError("services must be an object mapping names to port arrays.");
    result.services = Object.create(null) as Record<string, number[]>;
    for (const [name, ports] of Object.entries(config.services)) {
      if (!/^[a-zA-Z][\w-]*$/.test(name) || name === "doctor") throw new ConfigError(`Invalid service name '${name}'.`);
      const parsed = portList(ports, `services.${name}`);
      if (!parsed.length) throw new ConfigError(`services.${name} must contain at least one port.`);
      result.services[name] = parsed;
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

function merge(base: ReclaimConfig, extra: ReclaimConfig): ReclaimConfig {
  return {
    ports: extra.ports.length ? extra.ports : base.ports,
    ignore: [...new Set([...base.ignore, ...extra.ignore])],
    ...(base.services || extra.services ? { services: { ...base.services, ...extra.services } } : {}),
  };
}

/** Read only cwd by default. An explicit workspace merges root-to-cwd configs;
 * protection lists accumulate and cannot be removed by a child configuration. */
export async function loadConfig(cwd: string, workspace?: string): Promise<ReclaimConfig> {
  const current = await realpath(cwd);
  const root = workspace ? await realpath(workspace) : current;
  const relative = path.relative(root, current);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new ConfigError("Current directory must be inside --workspace.");
  const directories = [root];
  if (relative) for (const part of relative.split(path.sep)) directories.push(path.join(directories[directories.length - 1], part));
  let result: ReclaimConfig = { ports: [], ignore: [] };
  for (const directory of directories) {
    for (const name of ["package.json", "port-reclaim.config.json"]) {
      const file = path.join(directory, name);
      const content = await optionalFile(file);
      if (content === undefined) continue;
      try {
        const json: unknown = JSON.parse(content.replace(/^\uFEFF/, ""));
        result = merge(result, name === "package.json" ? parsePackageConfig(json) : parseConfig(json));
      } catch (error) { throw new ConfigError(`${file}: ${(error as Error).message}`); }
    }
    const file = path.join(directory, ".reclaimignore");
    const content = await optionalFile(file);
    if (content !== undefined) {
      try { result.ignore = [...new Set([...result.ignore, ...parseReclaimignore(content)])]; }
      catch (error) { throw new ConfigError(`${file}: ${(error as Error).message}`); }
    }
  }
  return result;
}

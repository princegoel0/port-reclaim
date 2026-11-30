import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import net from "node:net";
import { promisify } from "node:util";
import { usesNatNetworking, type Selection } from "./process.js";

const execFileAsync = promisify(execFile);

export type CapabilityStatus = "available" | "unavailable" | "denied" | "unsupported" | "unknown";

export interface CapabilityEntry {
  name: string;
  status: CapabilityStatus;
  detail?: string;
}

export interface EnvironmentReport {
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  namespace: "windows-host" | "wsl-nat" | "wsl-mirrored" | "unix";
  capabilities: CapabilityEntry[];
}

async function detectNamespace(): Promise<EnvironmentReport["namespace"]> {
  if (process.platform === "win32") return "windows-host";
  if (!process.env.WSL_DISTRO_NAME) return "unix";
  try {
    const procVersion = await readFile("/proc/version", "utf8");
    const { stdout } = await execFileAsync("wslinfo", ["--networking-mode"], { timeout: 1000 });
    return usesNatNetworking(stdout.trim(), process.env.WSL_DISTRO_NAME, procVersion) ? "wsl-nat" : "wsl-mirrored";
  } catch {
    return "wsl-nat";
  }
}

async function probeCommand(cmd: string, args: string[]): Promise<CapabilityEntry> {
  try {
    await execFileAsync(cmd, args, { windowsHide: true, timeout: 1500 });
    return { name: cmd, status: "available" };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return { name: cmd, status: "unavailable", detail: "Command not found in PATH." };
    if (err.code === "EACCES" || err.code === "EPERM") return { name: cmd, status: "denied", detail: err.message };
    // Non-zero exit from --version/-v still means the binary exists.
    if (typeof err.code === "number") return { name: cmd, status: "available" };
    return { name: cmd, status: "unknown", detail: err.message };
  }
}

async function probeLoopbackFamily(host: string, name: string): Promise<CapabilityEntry> {
  return await new Promise<CapabilityEntry>((resolve) => {
    const server = net.createServer();
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL") {
        resolve({ name, status: "unsupported", detail: err.code });
      } else if (err.code === "EACCES" || err.code === "EPERM") {
        resolve({ name, status: "denied", detail: err.code });
      } else {
        resolve({ name, status: "unknown", detail: err.code ?? err.message });
      }
    });
    server.listen({ port: 0, host }, () => {
      server.close(() => resolve({ name, status: "available" }));
    });
  });
}

export async function checkEnvironmentCapabilities(): Promise<EnvironmentReport> {
  const platform = process.platform;
  const namespace = await detectNamespace();

  const commandChecks: Array<Promise<CapabilityEntry>> = platform === "win32"
    ? [
        probeCommand("netstat", ["-?"]),
        probeCommand("powershell.exe", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"]),
      ]
    : [
        probeCommand("lsof", ["-v"]),
        probeCommand("ss", ["-V"]),
        probeCommand("ps", ["-p", String(process.pid), "-o", "pid="]),
      ];

  commandChecks.push(probeCommand("docker", ["--version"]));
  commandChecks.push(probeCommand("git", ["--version"]));
  commandChecks.push(probeLoopbackFamily("127.0.0.1", "ipv4-loopback"));
  commandChecks.push(probeLoopbackFamily("::1", "ipv6-loopback"));

  const capabilities = await Promise.all(commandChecks);
  return {
    platform,
    arch: process.arch,
    nodeVersion: process.version,
    namespace,
    capabilities,
  };
}

export interface NamespaceBindDiagnosis {
  namespace: EnvironmentReport["namespace"];
  probeEndpoint: string;
  bindingScope: "wildcard" | "loopback" | "specific-ip";
  note?: string;
}

export function diagnoseNamespaceBind(port: number, selection: Selection = {}): NamespaceBindDiagnosis {
  const namespace: EnvironmentReport["namespace"] = process.platform === "win32"
    ? "windows-host"
    : process.env.WSL_DISTRO_NAME
      ? "wsl-nat"
      : "unix";
  const host = selection.host ?? "*";
  const proto = selection.protocol ?? "tcp+udp";
  const bindingScope = !selection.host || selection.host === "0.0.0.0" || selection.host === "::"
    ? "wildcard"
    : selection.host === "127.0.0.1" || selection.host === "::1"
      ? "loopback"
      : "specific-ip";
  const note = namespace === "wsl-nat"
    ? "WSL NAT uses a separate network namespace from Windows; host and guest port views are not directly comparable."
    : !selection.host
      ? "Dual-stack wildcard sockets (:: / 0.0.0.0) may behave differently across IPv4 and IPv6; pass --host to probe a specific family."
      : undefined;
  return {
    namespace,
    probeEndpoint: `${host}:${port}/${proto}`,
    bindingScope,
    ...(note ? { note } : {}),
  };
}

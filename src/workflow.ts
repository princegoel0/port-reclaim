import { spawn } from "node:child_process";
import net from "node:net";
import http from "node:http";
import { abortableDelay } from "./policy.js";
import { createProcessRunner, type ProcessRunner, type Protocol } from "./process.js";
import { reclaimPorts, type ReclaimOptions } from "./reclaim.js";

export interface SuggestPortOptions {
  startPort?: number;
  endPort?: number;
  host?: string;
  protocol?: Protocol;
  ignore?: number[];
}

export interface SuggestPortResult {
  port: number;
  host: string;
  protocol: Protocol;
  note: string;
  frameworkExamples: {
    vite: string;
    next: string;
    python: string;
  };
}

export async function suggestFreePort(
  options: SuggestPortOptions = {},
  runner: ProcessRunner = createProcessRunner(),
): Promise<SuggestPortResult> {
  const start = options.startPort ?? 3000;
  const end = options.endPort ?? Math.min(65535, start + 100);
  const host = options.host ?? "127.0.0.1";
  const protocol = options.protocol ?? "tcp";
  const ignored = new Set(options.ignore ?? []);

  for (let port = start; port <= end; port++) {
    if (ignored.has(port)) continue;
    const state = await runner.probe(port, { host, protocol });
    if (state === "free") {
      return {
        port,
        host,
        protocol,
        note: "Discovering a free port does not reserve it; another process may bind it before your app starts.",
        frameworkExamples: {
          vite: `vite --port ${port}`,
          next: `next dev -p ${port}`,
          python: `uvicorn app:app --port ${port}`,
        },
      };
    }
  }
  throw new Error(`No free ${protocol} port found in range ${start}-${end}.`);
}

export interface ReadinessOptions {
  port: number;
  host?: string;
  protocol?: "tcp" | "http";
  path?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ReadinessResult {
  ready: boolean;
  status: "ready" | "listening-not-ready" | "not-listening" | "timeout";
  elapsedMs: number;
  detail?: string;
}

async function probeTcpOnce(port: number, host: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    socket.setTimeout(500);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
  });
}

async function probeHttpOnce(port: number, host: string, reqPath: string): Promise<{ listening: boolean; ready: boolean; detail?: string }> {
  return await new Promise((resolve) => {
    const req = http.get({ host, port, path: reqPath, timeout: 1000 }, (res) => {
      res.resume();
      const status = res.statusCode ?? 0;
      resolve({ listening: true, ready: status >= 200 && status < 400, detail: `HTTP ${status}` });
    });
    req.once("error", (err) => resolve({ listening: false, ready: false, detail: err.message }));
    req.once("timeout", () => { req.destroy(); resolve({ listening: true, ready: false, detail: "HTTP timeout" }); });
  });
}

export async function waitForReady(options: ReadinessOptions): Promise<ReadinessResult> {
  const host = options.host ?? "127.0.0.1";
  const protocol = options.protocol ?? "tcp";
  const reqPath = options.path ?? "/";
  const timeoutMs = options.timeoutMs ?? 10_000;
  const start = Date.now();
  const deadline = start + timeoutMs;
  let lastStatus: ReadinessResult["status"] = "not-listening";
  let lastDetail: string | undefined;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) break;
    if (protocol === "tcp") {
      if (await probeTcpOnce(options.port, host)) {
        return { ready: true, status: "ready", elapsedMs: Date.now() - start };
      }
      lastStatus = "not-listening";
    } else {
      const res = await probeHttpOnce(options.port, host, reqPath);
      lastDetail = res.detail;
      if (res.ready) return { ready: true, status: "ready", elapsedMs: Date.now() - start, detail: res.detail };
      lastStatus = res.listening ? "listening-not-ready" : "not-listening";
    }
    try {
      await abortableDelay(Math.min(100, Math.max(1, deadline - Date.now())), options.signal);
    } catch {
      break;
    }
  }
  return { ready: false, status: lastStatus === "not-listening" ? "timeout" : lastStatus, elapsedMs: Date.now() - start, ...(lastDetail ? { detail: lastDetail } : {}) };
}

export interface RunSessionResult {
  exitCode: number;
  pid?: number;
  ports: number[];
  readiness?: ReadinessResult;
  signal?: NodeJS.Signals;
}

export interface RunLaunchOptions extends ReclaimOptions {
  wait?: boolean | ReadinessOptions;
}

export async function runWithPort(
  ports: number[],
  command: string[],
  options: RunLaunchOptions = {},
  runner: ProcessRunner = createProcessRunner(),
): Promise<RunSessionResult> {
  if (!command.length) throw new Error("No command specified after '--'.");
  const prep = await reclaimPorts(ports, options, runner);
  if (!prep.ok) return { exitCode: 1, ports };

  const [cmd, ...args] = command;
  return await new Promise<RunSessionResult>((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: options.cwd ?? process.cwd(), stdio: "inherit" });
    const startedAt = Date.now();
    let readiness: ReadinessResult | undefined;
    let readinessFailed = false;
    let settled = false;
    let forceKill: NodeJS.Timeout | undefined;
    const readinessAbort = new AbortController();

    const cleanup = () => {
      process.removeListener("SIGINT", onSigInt);
      process.removeListener("SIGTERM", onSigTerm);
      options.signal?.removeEventListener("abort", onAbort);
      if (forceKill) clearTimeout(forceKill);
      readinessAbort.abort();
    };
    const stopChild = () => {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      forceKill = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } }, 1000);
      forceKill.unref?.();
    };
    const forward = (sig: NodeJS.Signals) => {
      try { child.kill(sig); } catch { /* already gone */ }
    };
    const onSigInt = () => forward("SIGINT");
    const onSigTerm = () => forward("SIGTERM");
    const onAbort = () => {
      if (settled) return;
      readinessFailed = true;
      stopChild();
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const childExit = code ?? (signal ? 1 : 0);
      resolve({
        // A clean child exit cannot disguise a readiness timeout or an aborted launch.
        exitCode: readinessFailed && childExit === 0 ? 1 : childExit,
        pid: child.pid,
        ports,
        ...(readiness ? { readiness } : {}),
        ...(signal ? { signal } : {}),
      });
    };

    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    // Probe while the child is starting, not from its exit handler: a long-running server would
    // otherwise never report readiness, and an early exit would wait out the whole timeout.
    if (options.wait) {
      const waitOptions: ReadinessOptions = typeof options.wait === "object"
        ? options.wait
        : { port: ports[0], host: options.host, protocol: "tcp", timeoutMs: 10_000 };
      void waitForReady({ ...waitOptions, signal: readinessAbort.signal }).then((result) => {
        if (settled) return;
        readiness = result;
        if (!result.ready) {
          readinessFailed = true;
          stopChild();
        }
      }).catch((error: Error) => {
        if (settled) return;
        readiness = { ready: false, status: "timeout", elapsedMs: Date.now() - startedAt, detail: error.message };
        readinessFailed = true;
        stopChild();
      });
    }

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      if (options.wait && !readiness) {
        readiness = {
          ready: false,
          status: "not-listening",
          elapsedMs: Date.now() - startedAt,
          detail: `Command exited before readiness (${signal ?? `exit ${code ?? "unknown"}`}).`,
        };
      }
      finish(code, signal);
    });
  });
}

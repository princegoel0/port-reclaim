import test from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import net from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildSupportBundle,
  createProcessRunner,
  generateCompletion,
  inspectPorts,
  loadConfig,
  migrateConfig,
  planReclaim,
  redactPath,
  reclaimPorts,
  ReclaimCancelledError,
  type PortProcess,
  type ProcessRunner,
} from "../src/index.js";
import { main } from "../src/cli.js";

function makeRunner(overrides: Partial<ProcessRunner> = {}): ProcessRunner {
  return {
    discover: async () => [],
    discoverListening: async () => [],
    terminate: async () => {},
    probe: async () => "free",
    hostListener: async () => null,
    ...overrides,
  };
}

function owner(pid: number, name: string, cwd: string, ports: number[]): PortProcess {
  return {
    pid,
    name,
    cwd,
    identity: `test:${pid}`,
    ports,
    sockets: ports.map((port) => ({ pid, port, protocol: "tcp" as const, address: "127.0.0.1" })),
  };
}

function capture(): { error: string[]; log: string[]; restore: () => void } {
  const error: string[] = [];
  const log: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => error.push(args.join(" "));
  console.log = (...args: unknown[]) => log.push(args.join(" "));
  return { error, log, restore: () => { console.error = originalError; console.log = originalLog; } };
}

async function inDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "port-reclaim-"));
  const original = process.cwd();
  try {
    process.chdir(dir);
    return await run(dir);
  } finally {
    process.chdir(original);
    await rm(dir, { recursive: true, force: true });
  }
}

test("suggest-port refuses to run with a protection list it could not read", async () => {
  const output = capture();
  try {
    await inDir(async () => {
      await writeFile(path.join(process.cwd(), ".reclaimignore"), "5432\nnotaport\n");
      assert.equal(await main(["suggest-port", "--start-port", "3000"], makeRunner()), 2);
      assert.match(output.error.join("\n"), /\.reclaimignore/);
      assert.match(output.error.join("\n"), /invalid port/);
    });
  } finally {
    output.restore();
  }
});

test("--force never authorises termination outside init", async () => {
  const output = capture();
  try {
    const terminated: number[] = [];
    const runner = makeRunner({
      discover: async () => [owner(42, "node", process.cwd(), [3000])],
      terminate: async (pid) => { terminated.push(pid); },
    });
    assert.equal(await main(["3000", "--force"], runner), 2);
    assert.equal(await main(["3000", "-f", "--json"], runner), 2);
    assert.match(output.error.join("\n"), /only overwrites a config for init/);
    assert.deepEqual(terminated, []);
  } finally {
    output.restore();
  }
});

test("help documents every accepted subcommand and flag", async () => {
  const output = capture();
  try {
    assert.equal(await main(["--help"], makeRunner()), 0);
    const text = output.log.join("\n");
    for (const name of ["doctor", "config", "init", "inspect", "explain", "completion", "suggest-port", "run", "history"]) {
      assert.match(text, new RegExp(`port-reclaim ${name}\\b`), name);
    }
    for (const flag of ["--dry-run", "--same-project-only", "--all", "--watch", "--duration", "--ndjson", "--bundle", "--environment", "--error-text", "--start-port", "--record-history", "--force", "--strict"]) {
      assert.ok(text.includes(flag), flag);
    }
    assert.doesNotMatch(text, /--ready-(http|tcp)/);
  } finally {
    output.restore();
  }
});

test("shell completion lists the accepted flags for every shell", () => {
  const expected = ["--force", "--port", "--start-port", "--record-history", "--bundle", "--error-text"];
  for (const shell of ["bash", "zsh", "fish", "powershell"] as const) {
    const script = generateCompletion(shell);
    for (const flag of expected) {
      assert.ok(script.includes(flag.replace(/^--/, "")) || script.includes(flag), `${shell} ${flag}`);
    }
    assert.doesNotMatch(script, /ready-(http|tcp)/, shell);
  }
});

test("config migrate preserves endpoint declarations instead of flattening them", async () => {
  await inDir(async (dir) => {
    const file = path.join(dir, "port-reclaim.config.json");
    await writeFile(file, JSON.stringify({
      ports: [{ port: 3000, host: "127.0.0.1", protocol: "tcp", label: "api" }],
      services: { web: [{ port: 8000, protocol: "udp" }] },
      ignore: [5432],
    }));
    await migrateConfig(dir, true);
    const written = JSON.parse(await readFile(file, "utf8")) as {
      ports: (number | Record<string, unknown>)[];
      services: Record<string, (number | Record<string, unknown>)[]>;
    };
    assert.deepEqual(written.ports, [{ port: 3000, protocol: "tcp", host: "127.0.0.1", label: "api" }]);
    assert.deepEqual(written.services.web, [{ port: 8000, protocol: "udp" }]);
    const reloaded = await loadConfig(dir);
    assert.deepEqual(reloaded.ports, [3000]);
    assert.deepEqual(reloaded.services?.web, [8000]);
    assert.deepEqual(reloaded.endpoints?.map((endpoint) => endpoint.port).sort((a, b) => a - b), [3000, 8000]);
  });
});

test("merged configuration keeps endpoint declarations from both files", async () => {
  await inDir(async (dir) => {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({
      name: "workspace",
      "port-reclaim": { services: { web: [{ port: 8000, protocol: "tcp" }] } },
    }));
    await writeFile(path.join(dir, "port-reclaim.config.json"), JSON.stringify({
      ports: [{ port: 3000, host: "127.0.0.1" }],
    }));
    const config = await loadConfig(dir);
    assert.deepEqual(config.endpoints?.map((endpoint) => endpoint.port).sort((a, b) => a - b), [3000, 8000]);
  });
});

test("a dry-run plan honours --match and cannot promise a release the run would miss", async () => {
  await inDir(async (dir) => {
    const node = owner(42, "node", dir, [3000]);
    const python = owner(43, "python", dir, [3000]);
    const runner = makeRunner({ discover: async () => [node, python] });

    const unfiltered = await planReclaim([3000], { cwd: dir }, runner);
    assert.equal(unfiltered.ports[0].action, "would-reclaim");
    assert.equal(unfiltered.ok, true);

    const planned = await planReclaim([3000], { cwd: dir, match: /^node$/ }, runner);
    assert.equal(planned.ports[0].action, "would-refuse");
    assert.equal(planned.ports[0].reasonCode, "STILL_OCCUPIED");
    assert.match(planned.ports[0].reason, /does not match --match/);
    assert.match(planned.ports[0].reason, /python \(PID 43\)/);
    assert.equal(planned.ok, false);
  });
});

test("read-only reports classify the owner directory instead of assuming a stranger", async () => {
  await inDir(async (dir) => {
    const mine = makeRunner({ discover: async () => [owner(42, "node", dir, [3000])] });
    const [same] = await inspectPorts([3000], { cwd: dir }, mine);
    assert.equal(same.reasonCode, "SAME_PROJECT");

    const elsewhere = path.resolve(dir, "..", "another-project");
    const foreign = makeRunner({ discover: async () => [owner(43, "node", elsewhere, [3000])] });
    const [other] = await inspectPorts([3000], { cwd: dir }, foreign);
    assert.equal(other.reasonCode, "FOREIGN_PROJECT");
  });
});

test("paths outside the project and home are hidden and the bundle reports what it did", async () => {
  const cwd = process.cwd();
  const external = path.resolve(os.homedir(), "..", "srv", "acme-payments");
  assert.equal(redactPath(external, cwd), "<EXTERNAL>");
  assert.equal(redactPath(undefined, cwd), undefined);
  assert.ok(String(redactPath(cwd, cwd)).startsWith("<CWD>"));

  // A bundle holding only project-local paths must not claim it hid external ones, which is what the
  // previously hardcoded flags did.
  const localBundle = await buildSupportBundle([3000], { cwd }, makeRunner({ discover: async () => [owner(43, "python", cwd, [3000])] }));
  assert.equal(localBundle.reports[0].processes[0].cwd, "<CWD>");
  assert.equal(localBundle.redaction.cwdReplaced, true);
  assert.equal(localBundle.redaction.externalHidden, false);

  const foreignBundle = await buildSupportBundle([3000], { cwd }, makeRunner({ discover: async () => [owner(43, "python", external, [3000])] }));
  assert.equal(foreignBundle.reports[0].processes[0].cwd, "<EXTERNAL>");
  assert.equal(foreignBundle.redaction.externalHidden, true);
  assert.equal(foreignBundle.redaction.envExcluded, true);
  assert.equal(JSON.stringify(foreignBundle.reports).includes(external), false, "the foreign path must not survive anywhere in the bundle");
});

test("a cancellation during the protected-port probe aborts instead of using partial data", async () => {
  await inDir(async (dir) => {
    const ac = new AbortController();
    let terminated: number[] = [];
    const runner = makeRunner({
      discover: async (port) => {
        if (port === 5432) {
          ac.abort();
          return [owner(70, "node", dir, [5432])];
        }
        return [owner(42, "node", dir, [3000])];
      },
      terminate: async (pid) => { terminated.push(pid); },
    });
    await assert.rejects(
      reclaimPorts([3000], { cwd: dir, ignore: [5432], yes: true, signal: ac.signal }, runner),
      (error: unknown) => error instanceof ReclaimCancelledError && error.phase === "protection-probe",
    );
    assert.deepEqual(terminated, []);
  });
});

test("batched discovery applies the selection the same way per-port discovery does", async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  const runner = createProcessRunner();
  try {
    const batched = await runner.discoverMany?.([port], { protocol: "tcp" });
    const single = await runner.discover(port, { protocol: "tcp" });
    assert.deepEqual(
      (batched?.get(port) ?? []).map((entry) => entry.pid).sort((a, b) => a - b),
      single.map((entry) => entry.pid).sort((a, b) => a - b),
    );
  } finally {
    server.close();
  }
});

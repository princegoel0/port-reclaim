import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { main } from "../src/cli.js";
import {
  inspectPorts,
  parseArgs,
  planReclaim,
  reclaimPorts,
  REPORT_SCHEMA_VERSION,
  ReclaimCancelledError,
  type PortProcess,
  type ProcessRunner,
  type ReclaimEvent,
} from "../src/index.js";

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

test("F01/F03: planReclaim evaluates policy without signalling or prompting", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave1-plan-"));
  try {
    let terminated = false;
    const sameProc: PortProcess = {
      pid: 101,
      name: "node",
      cwd: dir,
      identity: "id:101",
      ports: [3000, 9229],
      sockets: [
        { pid: 101, port: 3000, protocol: "tcp", address: "127.0.0.1" },
        { pid: 101, port: 9229, protocol: "tcp", address: "127.0.0.1" },
      ],
    };
    const foreignProc: PortProcess = {
      pid: 202,
      name: "python",
      cwd: path.join(dir, "other"),
      identity: "id:202",
      ports: [4000],
    };
    const dbProc: PortProcess = {
      pid: 303,
      name: "postgres",
      cwd: dir,
      identity: "id:303",
      ports: [5432],
    };
    const runner = makeRunner({
      discover: async (port) => {
        if (port === 3000) return [sameProc];
        if (port === 4000) return [foreignProc];
        if (port === 5432) return [dbProc];
        return [];
      },
      terminate: async () => { terminated = true; },
    });

    const plan = await planReclaim([3000, 4000, 5432, 6000], { cwd: dir, ignore: [5432] }, runner);
    assert.equal(terminated, false);
    assert.equal(plan.schemaVersion, REPORT_SCHEMA_VERSION);
    assert.equal(plan.policy, "default");
    assert.equal(plan.ok, false);

    const p3000 = plan.ports.find((p) => p.port === 3000)!;
    assert.equal(p3000.action, "would-reclaim");
    assert.equal(p3000.reasonCode, "SAME_PROJECT");
    assert.deepEqual(p3000.affectedPorts, [3000, 9229]);

    const p4000 = plan.ports.find((p) => p.port === 4000)!;
    assert.equal(p4000.action, "would-confirm");
    assert.equal(p4000.reasonCode, "FOREIGN_PROJECT");

    const p5432 = plan.ports.find((p) => p.port === 5432)!;
    assert.equal(p5432.action, "would-refuse");
    assert.equal(p5432.reasonCode, "PROTECTED_PORT");
    assert.equal(p5432.protected, true);
    assert.equal(p5432.observedState, "occupied");
    assert.equal(p5432.processes.length, 1);

    const p6000 = plan.ports.find((p) => p.port === 6000)!;
    assert.equal(p6000.action, "no-action");
    assert.equal(p6000.reasonCode, "PORT_FREE");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F02: inspectPorts diagnoses protected ports without permitting termination", async () => {
  const dbProc: PortProcess = { pid: 500, name: "postgres", identity: "id:500", ports: [5432] };
  const runner = makeRunner({
    discover: async (port) => (port === 5432 ? [dbProc] : []),
    parent: async () => ({ pid: 1, name: "systemd" }),
  });
  const reports = await inspectPorts([5432], { ignore: [5432], doctor: true }, runner);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].state, "protected");
  assert.equal(reports[0].protected, true);
  assert.equal(reports[0].observedState, "occupied");
  assert.equal(reports[0].reasonCode, "PROTECTED_PORT");
  assert.equal(reports[0].processes[0].pid, 500);
  assert.equal(reports[0].processes[0].parent?.name, "systemd");
});

test("F04: --same-project-only auto-reclaims same-directory dev server and declines foreign/data-service", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave1-spo-"));
  try {
    const killed: number[] = [];
    const sameProc: PortProcess = { pid: 11, name: "node", cwd: dir, identity: "id:11", ports: [3000] };
    const foreignProc: PortProcess = { pid: 22, name: "node", cwd: path.join(dir, "other"), identity: "id:22", ports: [4000] };
    const dbProc: PortProcess = { pid: 33, name: "redis-server", cwd: dir, identity: "id:33", ports: [6379] };

    const runner = makeRunner({
      discover: async (port) => {
        if (killed.includes(11) && port === 3000) return [];
        if (port === 3000) return [sameProc];
        if (port === 4000) return [foreignProc];
        if (port === 6379) return [dbProc];
        return [];
      },
      probe: async (port) => {
        if (port === 3000 && killed.includes(11)) return "free";
        return "occupied";
      },
      terminate: async (pid) => { killed.push(pid); },
    });

    const result = await reclaimPorts([3000, 4000, 6379], { cwd: dir, sameProjectOnly: true }, runner);
    assert.deepEqual(killed, [11]);
    assert.equal(result.ok, false);
    assert.equal(result.ports.find((p) => p.port === 3000)?.state, "released");
    assert.equal(result.ports.find((p) => p.port === 4000)?.state, "declined");
    assert.equal(result.ports.find((p) => p.port === 4000)?.reasonCode, "DECLINED_SAME_PROJECT_ONLY");
    assert.equal(result.ports.find((p) => p.port === 6379)?.state, "declined");
    assert.equal(result.ports.find((p) => p.port === 6379)?.reasonCode, "DECLINED_SAME_PROJECT_ONLY");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F04 CLI: --same-project-only conflicts with --yes and --confirm", async () => {
  assert.equal(await main(["3000", "--same-project-only", "--yes"]), 2);
  assert.equal(await main(["3000", "--same-project-only", "--confirm"]), 2);
  const parsed = parseArgs(["--service", "web", "--dry-run", "--same-project-only"]);
  assert.ok(parsed);
  assert.deepEqual(parsed.services, ["web"]);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.sameProjectOnly, true);
});

test("F05: refuses termination if process binds an unrequested new port during confirmation", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave1-f05-"));
  try {
    let calls = 0;
    let terminated = false;
    const runner = makeRunner({
      discover: async (port) => {
        calls++;
        if (port === 3000) {
          return [{
            pid: 55,
            name: "node",
            cwd: path.join(dir, "other"),
            identity: "id:55",
            ports: calls > 1 ? [3000, 9999] : [3000],
          }];
        }
        return [];
      },
      terminate: async () => { terminated = true; },
    });
    const result = await reclaimPorts([3000], { cwd: dir, confirm: async () => true }, runner);
    assert.equal(terminated, false);
    assert.equal(result.ok, false);
    assert.equal(result.ports[0].state, "refused");
    assert.equal(result.ports[0].reasonCode, "IDENTITY_CHANGED");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F25/F26: AbortSignal cancels cleanly and onEvent emits structured lifecycle events", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave1-f25-"));
  try {
    const events: ReclaimEvent[] = [];
    const ac = new AbortController();
    const runner = makeRunner({
      discover: async (port) => {
        if (port === 3000) return [{ pid: 77, name: "node", cwd: dir, identity: "id:77", ports: [3000] }];
        return [];
      },
      probe: async () => "occupied",
      terminate: async () => { ac.abort(); },
    });

    await assert.rejects(
      () => reclaimPorts([3000], { cwd: dir, signal: ac.signal, onEvent: (e) => events.push(e) }, runner),
      (err: unknown) => err instanceof ReclaimCancelledError && err.name === "AbortError",
    );
    assert.ok(events.some((e) => e.type === "discovery-started"));
    assert.ok(events.some((e) => e.type === "decision-made"));
    assert.ok(events.some((e) => e.type === "termination-requested"));
    assert.ok(events.some((e) => e.type === "cancelled"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

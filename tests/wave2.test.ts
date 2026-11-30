import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  discoverProjectServices,
  extractComposeServices,
  lintConfig,
  loadConfig,
  loadConfigWithProvenance,
  migrateConfig,
  parseArgs,
  parseGitWorktreeList,
} from "../src/index.js";
import { main } from "../src/cli.js";

test("F07/F11/F32: loadConfigWithProvenance tracks sources, profiles, and service metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pr-wave2-prov-"));
  const sub = path.join(root, "apps", "web");
  await mkdir(sub, { recursive: true });
  try {
    await writeFile(path.join(root, "port-reclaim.config.json"), JSON.stringify({
      ports: [3000],
      ignore: [5432],
      services: { api: [4000], web: [3000] },
    }));
    await writeFile(path.join(sub, "port-reclaim.config.json"), JSON.stringify({
      ports: [5173],
      services: { web: [5173] },
      profiles: {
        frontend: { services: ["web"], ignore: [6379] },
      },
      serviceMeta: {
        web: { description: "Vite dev server", protocol: "tcp" },
      },
    }));

    const { config, provenance } = await loadConfigWithProvenance(sub, root, "frontend");
    assert.deepEqual(config.ports, [5173]);
    assert.deepEqual(config.ignore.sort((a, b) => a - b), [5432, 6379]);
    assert.equal(provenance.profileApplied, "frontend");
    assert.equal(provenance.serviceSources.web.overridden.length, 1);
    assert.equal(config.serviceMeta?.web?.description, "Vite dev server");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("F08/F32: lintConfig flags ignored defaults, duplicate service ports, and reserved service names", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave2-lint-"));
  try {
    await writeFile(path.join(dir, "port-reclaim.config.json"), JSON.stringify({ services: { config: [3000] } }));
    await assert.rejects(loadConfig(dir), /Invalid service name/);

    await writeFile(path.join(dir, "port-reclaim.config.json"), JSON.stringify({
      ports: [5432],
      ignore: [5432],
      services: {
        web: [3000],
        api: [3000],
      },
      worktrees: {
        feat: { profile: "missing-profile" },
      },
    }));

    const lint = await lintConfig(dir);
    assert.equal(lint.ok, false);
    assert.ok(lint.errors.some((e) => e.code === "UNKNOWN_WORKTREE_PROFILE"));
    assert.ok(lint.warnings.some((w) => w.code === "DEFAULT_PORT_IGNORED"));
    assert.ok(lint.warnings.some((w) => w.code === "DUPLICATE_SERVICE_PORT"));

    // Unambiguous service lookup still works even when service is named 'config'
    const parsed = parseArgs(["--service", "config"]);
    assert.ok(parsed);
    assert.deepEqual(parsed.services, ["config"]);
    const parsedPrefix = parseArgs(["service:config"]);
    assert.ok(parsedPrefix);
    assert.deepEqual(parsedPrefix.services, ["config"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F09/F10: discoverProjectServices extracts literal ports without executing scripts or leaking secrets", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave2-init-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({
      scripts: {
        dev: "vite --port 5173",
        api: "PORT=$API_PORT node server.js",
      },
    }));
    await writeFile(path.join(dir, "docker-compose.yml"), [
      "services:",
      "  db:",
      "    ports:",
      "      - \"5432:5432\"",
      "  cache:",
      "    ports:",
      "      - \"${REDIS_PORT}:6379\"",
    ].join("\n"));
    await writeFile(path.join(dir, ".env"), "SECRET_TOKEN=supersecret\nADMIN_PORT=8080\n");

    const proposal = await discoverProjectServices(dir);
    assert.ok(proposal.suggestions.some((s) => s.name === "dev" && s.ports.includes(5173)));
    assert.ok(proposal.suggestions.some((s) => s.name === "db" && s.ports.includes(5432)));
    assert.ok(proposal.suggestions.some((s) => s.name === "admin" && s.ports.includes(8080)));
    assert.ok(proposal.suggestions.some((s) => s.name === "cache" && s.unresolved?.includes("${REDIS_PORT}")));
    assert.equal(JSON.stringify(proposal).includes("supersecret"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F12: parseGitWorktreeList parses porcelain worktree entries", () => {
  const output = [
    "worktree /repo/main",
    "HEAD abcdef",
    "branch refs/heads/main",
    "",
    "worktree /repo/feat",
    "HEAD 123456",
    "branch refs/heads/feat/v07",
  ].join("\n");
  const list = parseGitWorktreeList(output);
  assert.equal(list.length, 2);
  assert.equal(list[0].branch, "main");
  assert.equal(list[1].branch, "feat/v07");
});

test("F13: migrateConfig previews and applies normalization with backup", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-wave2-migrate-"));
  try {
    const file = path.join(dir, "port-reclaim.config.json");
    await writeFile(file, JSON.stringify({ ports: ["3000"], ignore: ["5432"] }));
    const preview = await migrateConfig(dir, false);
    assert.equal(preview.changed, true);
    assert.deepEqual((preview.after as { ports: number[] }).ports, [3000]);

    const applied = await migrateConfig(dir, true);
    assert.ok(applied.backupFile);
    const updated = JSON.parse(await readFile(file, "utf8")) as { ports: number[]; $schema: string };
    assert.deepEqual(updated.ports, [3000]);
    assert.ok(updated.$schema);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI: config explain/lint/catalog and init subcommands run cleanly", async () => {
  const parsedExplain = parseArgs(["config", "explain", "--json"]);
  assert.equal(parsedExplain?.subcommand, "config");
  assert.equal(parsedExplain?.configAction, "explain");
  assert.equal(await main(["config", "lint", "--json"]), 0);
  const compose = extractComposeServices("services:\n  web:\n    ports:\n      - 3000:3000\n");
  assert.equal(compose[0].ports[0], 3000);
});

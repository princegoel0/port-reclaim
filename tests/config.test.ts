import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig, parseConfig, parsePackageConfig, parseReclaimignore } from "../src/config.js";

test("parses .reclaimignore with comments and rejects invalid lines", () => {
  const content = "# databases\n5432\n\n  6379  \n5432\n";
  assert.deepEqual(parseReclaimignore(content), [5432, 6379]);
  assert.throws(() => parseReclaimignore("not-a-port"), /invalid port/);
  assert.throws(() => parseReclaimignore("70000"), /invalid port/);
});

test("parses the package.json config key", () => {
  assert.deepEqual(parsePackageConfig({ "port-reclaim": { ports: [3000, "5173"], ignore: [5432] } }), { ports: [3000, 5173], ignore: [5432] });
  assert.deepEqual(parsePackageConfig({}), { ports: [], ignore: [] });
  assert.throws(() => parsePackageConfig({ "port-reclaim": "nope" }), /must be an object/);
  assert.deepEqual(parsePackageConfig(null), { ports: [], ignore: [] });
});

test("loadConfig merges package.json key and .reclaimignore", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "port-reclaim-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "demo", "port-reclaim": { ports: [3000, "5173"], ignore: [5432] } }));
    await writeFile(path.join(dir, ".reclaimignore"), "# db\n5432\n6379\n");
    const config = await loadConfig(dir);
    assert.deepEqual(config, { ports: [3000, 5173], ignore: [5432, 6379] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig returns an empty config when nothing is configured", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "port-reclaim-"));
  try {
    assert.deepEqual(await loadConfig(dir), { ports: [], ignore: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("malformed, invalid and unreadable config files fail with their path", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "port-reclaim-"));
  try {
    const file = path.join(dir, "port-reclaim.config.json");
    await writeFile(file, "{ broken");
    await assert.rejects(loadConfig(dir), /port-reclaim.config.json/);
    await writeFile(file, '{"ignore":[70000]}');
    await assert.rejects(loadConfig(dir), /invalid port/);
    await rm(file);
    await mkdir(file);
    await assert.rejects(loadConfig(dir), /Cannot read/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("workspace protections accumulate while child defaults and services override", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "port-reclaim-"));
  const child = path.join(dir, "apps", "web");
  try {
    await mkdir(child, { recursive: true });
    await writeFile(path.join(dir, "port-reclaim.config.json"), JSON.stringify({ ports: [3000], ignore: [5432], services: { web: [3000], api: [8080] } }));
    await writeFile(path.join(child, "package.json"), JSON.stringify({ "port-reclaim": { ports: [5173], ignore: [], services: { web: [5173] } } }));
    await writeFile(path.join(child, ".reclaimignore"), "6379 # local redis\n");
    const config = await loadConfig(child, dir);
    assert.deepEqual(config.ports, [5173]);
    assert.deepEqual(config.ignore, [5432, 6379]);
    assert.deepEqual(config.services, { web: [5173], api: [8080] });
    assert.deepEqual((await loadConfig(child)).ignore, [6379], "ancestors are not implicitly trusted");
    await assert.rejects(loadConfig(dir, child), /inside --workspace/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("standalone config follows package config and never removes protection", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "port-reclaim-"));
  try {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ "port-reclaim": { ports: [3000], ignore: [5432] } }));
    await writeFile(path.join(dir, "port-reclaim.config.json"), '\uFEFF{"ports":[8000],"ignore":[6379]}');
    assert.deepEqual(await loadConfig(dir), { ports: [8000], ignore: [5432, 6379] });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("rejects misspelled protection keys and invalid named services", () => {
  assert.throws(() => parseConfig({ ingore: [5432] }), /Unknown configuration key/);
  assert.throws(() => parseConfig({ services: { web: [] } }), /at least one port/);
  assert.throws(() => parseConfig({ services: { doctor: [3000] } }), /Invalid service name/);
  assert.throws(() => parseConfig({ ignore: "5432" }), /array/);
});

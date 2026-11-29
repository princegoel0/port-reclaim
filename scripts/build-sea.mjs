import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Generates the Node.js Single Executable Application (SEA) configuration for port-reclaim.
 *
 * Node only accepts a single CommonJS file as a SEA entry point, so the compiled ESM has to be
 * bundled first, for example:
 *
 *   npx esbuild dist/src/cli.js --bundle --platform=node --format=cjs --outfile=dist/sea/cli.bundle.cjs
 *   node --experimental-sea-config sea-config.json
 *
 * The result is then combined with a copy of node.exe per the Node SEA guide.
 */
async function main() {
  const outDir = path.resolve("dist", "sea");
  await mkdir(outDir, { recursive: true });
  const config = {
    main: "dist/sea/cli.bundle.cjs",
    output: "dist/sea/port-reclaim.blob",
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  await writeFile(path.resolve("sea-config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  console.log(`Wrote sea-config.json (expects bundle ${config.main}, blob under ${outDir}).`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

import { performance } from "node:perf_hooks";
import net from "node:net";
import { inspectPorts, createProcessRunner } from "../dist/src/index.js";

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function benchCase(label, ports, iterations = 3) {
  const timings = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await inspectPorts(ports, {}, createProcessRunner());
    timings.push(performance.now() - start);
  }
  const sorted = [...timings].sort((a, b) => a - b);
  console.log(`${label}: first=${timings[0].toFixed(1)}ms median=${percentile(sorted, 50).toFixed(1)}ms slowest=${sorted[sorted.length - 1].toFixed(1)}ms`);
}

async function main() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const busyPort = server.address().port;
  try {
    const freePorts10 = Array.from({ length: 10 }, (_, i) => 59100 + i);
    const freePorts50 = Array.from({ length: 50 }, (_, i) => 59200 + i);
    await benchCase("1-port-busy", [busyPort]);
    await benchCase("1-port-free", [59099]);
    await benchCase("10-ports-mixed", [busyPort, ...freePorts10.slice(0, 9)]);
    await benchCase("50-ports-mixed", [busyPort, ...freePorts50.slice(0, 49)]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

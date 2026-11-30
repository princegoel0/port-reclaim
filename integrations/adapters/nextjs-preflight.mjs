import { planReclaim, reclaimPorts } from "port-reclaim";

const port = Number(process.env.PORT ?? 3000);
const plan = await planReclaim([port], { sameProjectOnly: true });
console.log(JSON.stringify(plan, null, 2));

if (plan.ports[0]?.action === "would-reclaim") {
  const result = await reclaimPorts([port], { sameProjectOnly: true });
  if (!result.ok) process.exit(1);
}

// This runs before Next starts, so waiting here would only observe an old listener or time out.
// Use `port-reclaim run --port <p> --wait-ready -- <command>` when readiness is part of launch.

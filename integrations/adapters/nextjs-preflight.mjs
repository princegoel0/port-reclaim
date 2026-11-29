import { planReclaim, reclaimPorts } from "port-reclaim";

const port = Number(process.env.PORT ?? 3000);
const plan = await planReclaim([port], { sameProjectOnly: true });
console.log(JSON.stringify(plan, null, 2));

if (plan.ports[0]?.action === "would-reclaim") {
  const result = await reclaimPorts([port], { sameProjectOnly: true });
  if (!result.ok) process.exit(1);
}

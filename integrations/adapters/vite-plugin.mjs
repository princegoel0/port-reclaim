import { planReclaim, reclaimPorts } from "port-reclaim";

/**
 * Vite plugin adapter that checks or reclaims the configured dev server port
 * using port-reclaim's shared policy evaluator before Vite binds.
 */
export function portReclaimVitePlugin(options = {}) {
  const port = options.port ?? 5173;
  const sameProjectOnly = options.sameProjectOnly ?? true;
  const dryRun = options.dryRun ?? false;

  return {
    name: "port-reclaim-vite",
    async configureServer() {
      if (dryRun) {
        const plan = await planReclaim([port], { sameProjectOnly });
        if (!plan.ok) {
          console.warn(`[port-reclaim] Port ${port} conflict:`, plan.ports[0]?.reason);
        }
        return;
      }
      const result = await reclaimPorts([port], { sameProjectOnly });
      if (!result.ok) {
        throw new Error(`Port ${port} could not be reclaimed: ${result.ports[0]?.message ?? result.ports[0]?.state}`);
      }
    },
  };
}

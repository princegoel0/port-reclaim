import { planReclaim, reclaimPorts, waitForReady } from "port-reclaim";

/**
 * Vite plugin adapter that checks or reclaims the configured dev server port
 * using port-reclaim's shared policy evaluator before Vite binds.
 */
export function portReclaimVitePlugin(options = {}) {
  const port = options.port ?? 5173;
  const sameProjectOnly = options.sameProjectOnly ?? true;
  const dryRun = options.dryRun ?? false;
  const readiness = options.readiness;

  return {
    name: "port-reclaim-vite",
    async configureServer(server) {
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
      if (readiness && server.httpServer) {
        const probe = () => {
          void waitForReady({
            port,
            host: readiness.host,
            protocol: readiness.protocol ?? "http",
            path: readiness.path,
            timeoutMs: readiness.timeoutMs,
          }).then((ready) => {
            if (!ready.ready) console.warn(`[port-reclaim] Port ${port} did not become ready: ${ready.status}`);
          });
        };
        // configureServer runs before Vite binds, so readiness has to start from the listening event.
        if (server.httpServer.listening) probe();
        else server.httpServer.once("listening", probe);
      }
    },
  };
}

import { loadConfig, type SecretsEnv } from "./config";
import { GitHubOAuth } from "./github/oauth";
import { handleWebhook } from "./github/webhook";
import type { WorkflowJobEvent } from "./github/workflow-job";
import type { LinkDependencies } from "./links/flow";
import type { LinkRegistry } from "./links/registry";
import { linkRoutes } from "./links/routes";

export { LinkRegistry } from "./links/registry";

export interface Env extends SecretsEnv {
  LINKS: DurableObjectNamespace<LinkRegistry>;
}

type Handler = (request: Request, env: Env) => Response | Promise<Response>;

/**
 * Delivers a job event to the Durable Object of the device linked to its installation.
 * Device presence (#5) doesn't exist yet, so events are dropped for now.
 */
const routeJob = async (_event: WorkflowJobEvent): Promise<void> => {};

function linkDependencies(env: Env): LinkDependencies {
  const { github } = loadConfig(env);
  const oauth = new GitHubOAuth(github);
  return {
    store: env.LINKS.get(env.LINKS.idFromName("registry")),
    resolveInstaller: (code, installationId) => oauth.resolveInstaller(code, installationId),
    now: Date.now,
  };
}

const routes: Record<string, Partial<Record<string, Handler>>> = {
  "/health": { GET: () => new Response("ok") },
  "/github/webhook": {
    POST: (request, env) =>
      handleWebhook(request, { secret: loadConfig(env).github.webhookSecret, routeJob }),
  },
  "/github/setup": { GET: (request, env) => linkRoutes(linkDependencies(env)).setup(request) },
  "/links/confirm": { POST: (request, env) => linkRoutes(linkDependencies(env)).confirm(request) },
  "/links/unlink": { POST: (request, env) => linkRoutes(linkDependencies(env)).unlink(request) },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const route = routes[new URL(request.url).pathname];
    if (!route) return new Response("not found", { status: 404 });

    const handle = route[request.method];
    if (!handle) {
      return new Response("method not allowed", {
        status: 405,
        headers: { allow: Object.keys(route).join(", ") },
      });
    }
    return handle(request, env);
  },
} satisfies ExportedHandler<Env>;

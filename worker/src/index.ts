import { loadConfig, type SecretsEnv } from "./config";
import { handleWebhook } from "./github/webhook";
import type { WorkflowJobEvent } from "./github/workflow-job";

export type Env = SecretsEnv;

type Handler = (request: Request, env: Env) => Response | Promise<Response>;

/**
 * Delivers a job event to the Durable Object of the device linked to its installation.
 * Linking (#4) and device presence (#5) don't exist yet, so events are dropped for now.
 */
const routeJob = async (_event: WorkflowJobEvent): Promise<void> => {};

const routes: Record<string, Partial<Record<string, Handler>>> = {
  "/health": { GET: () => new Response("ok") },
  "/github/webhook": {
    POST: (request, env) =>
      handleWebhook(request, { secret: loadConfig(env).github.webhookSecret, routeJob }),
  },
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

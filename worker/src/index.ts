import { loadConfig, type SecretsEnv } from "./config";
import type { DeviceSession } from "./devices/session";
import { GitHubOAuth } from "./github/oauth";
import { handleWebhook } from "./github/webhook";
import type { WorkflowJobEvent } from "./github/workflow-job";
import { isDeviceId } from "./links/device-key";
import type { LinkDependencies } from "./links/flow";
import type { LinkRegistry } from "./links/registry";
import { linkRoutes } from "./links/routes";

export { DeviceSession } from "./devices/session";
export { LinkRegistry } from "./links/registry";

export interface Env extends SecretsEnv {
  LINKS: DurableObjectNamespace<LinkRegistry>;
  DEVICES: DurableObjectNamespace<DeviceSession>;
}

type Handler = (request: Request, env: Env) => Response | Promise<Response>;

/** Forwards a job event to the device linked to its installation, if any. */
async function routeJob(event: WorkflowJobEvent, env: Env): Promise<void> {
  const link = await env.LINKS.get(env.LINKS.idFromName("registry")).getLink(event.installationId);
  if (!link) return;
  await env.DEVICES.get(env.DEVICES.idFromName(link.deviceId)).pushJobStatus({
    action: event.action,
    runId: event.runId,
    jobId: event.jobId,
    repository: event.repository.fullName,
  });
}

function linkDependencies(env: Env): LinkDependencies {
  const { github } = loadConfig(env);
  const oauth = new GitHubOAuth(github);
  return {
    store: env.LINKS.get(env.LINKS.idFromName("registry")),
    resolveInstaller: (code, installationId) => oauth.resolveInstaller(code, installationId),
    now: Date.now,
  };
}

/** Hands a device's WebSocket upgrade to its DeviceSession. */
function connectDevice(request: Request, env: Env): Promise<Response> | Response {
  const deviceId = new URL(request.url).searchParams.get("device") ?? "";
  if (!isDeviceId(deviceId)) return new Response("invalid device ID", { status: 400 });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("expected a WebSocket upgrade", { status: 426 });
  }
  return env.DEVICES.get(env.DEVICES.idFromName(deviceId)).fetch(request);
}

const routes: Record<string, Partial<Record<string, Handler>>> = {
  "/health": { GET: () => new Response("ok") },
  "/github/webhook": {
    POST: (request, env) =>
      handleWebhook(request, {
        secret: loadConfig(env).github.webhookSecret,
        routeJob: (event) => routeJob(event, env),
      }),
  },
  "/github/setup": { GET: (request, env) => linkRoutes(linkDependencies(env)).setup(request) },
  "/links/confirm": { POST: (request, env) => linkRoutes(linkDependencies(env)).confirm(request) },
  "/devices/connect": { GET: connectDevice },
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

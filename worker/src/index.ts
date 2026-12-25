import { waitUntil } from "cloudflare:workers";
import { loadConfig, type SecretsEnv } from "./config";
import type { DeviceSession } from "./devices/session";
import { GitHubAppClient } from "./github/app-client";
import { JwksCache } from "./github/jwks";
import { GitHubOAuth } from "./github/oauth";
import { verifyActionsToken } from "./github/oidc";
import { handleWebhook } from "./github/webhook";
import { type DispatchDependencies, dispatchJobEvent } from "./jobs/dispatch";
import type { RunRecovery } from "./jobs/run-recovery";
import { isDeviceId } from "./links/device-key";
import type { LinkDependencies } from "./links/flow";
import type { LinkRegistry } from "./links/registry";
import { linkRoutes } from "./links/routes";
import { handlePick, type PickDependencies } from "./pick/handler";

export { DeviceSession } from "./devices/session";
export { RunRecovery } from "./jobs/run-recovery";
export { LinkRegistry } from "./links/registry";

export interface Env extends SecretsEnv {
    LINKS: DurableObjectNamespace<LinkRegistry>;
    DEVICES: DurableObjectNamespace<DeviceSession>;
    RUNS: DurableObjectNamespace<RunRecovery>;
}

type Handler = (request: Request, env: Env) => Response | Promise<Response>;

function dispatchDependencies(env: Env): DispatchDependencies {
    const app = new GitHubAppClient(loadConfig(env).github);
    const registry = env.LINKS.get(env.LINKS.idFromName("registry"));
    return {
        getLink: (installationId) => registry.getLink(installationId),
        device: (deviceId) => env.DEVICES.get(env.DEVICES.idFromName(deviceId)),
        createJitConfig: (request) => app.createJitConfig(request),
        deleteRunner: (runner) => app.deleteRunner(runner),
        recoverRun: (request) =>
            env.RUNS.get(env.RUNS.idFromName(String(request.runId))).start(request),
        // Re-runs by others are allowed for now. To refuse them, set:
        //   triggeringActor: async (repository, runId) =>
        //     (await app.fetchRun(repository, runId)).run.triggeringActorId,
    };
}

function linkDependencies(env: Env): LinkDependencies {
    const { github } = loadConfig(env);
    const oauth = new GitHubOAuth(github);
    const app = new GitHubAppClient(github);
    return {
        store: env.LINKS.get(env.LINKS.idFromName("registry")),
        resolveInstaller: (code, installationId) => oauth.resolveInstaller(code, installationId),
        listRepositories: (installationId) => app.listRepositories(installationId),
        readWorkflows: (installationId, repository) =>
            app.readWorkflows(installationId, repository),
        listRunJobs: (installationId, run) => app.listRunJobs(installationId, run),
        jobLogAddress: (installationId, job) => app.jobLogAddress(installationId, job),
        now: Date.now,
    };
}

// Module scope, so GitHub's signing keys are cached across requests in this isolate.
const githubJwks = new JwksCache();

function pickDependencies(env: Env): PickDependencies {
    const { github } = loadConfig(env);
    const app = new GitHubAppClient(github);
    const registry = env.LINKS.get(env.LINKS.idFromName("registry"));
    return {
        verifyToken: (token) =>
            verifyActionsToken(token, { keys: (kid) => githubJwks.keys(kid), now: Date.now }),
        fetchRun: (repository, runId) => app.fetchRun(repository, runId),
        getLink: (installationId) => registry.getLink(installationId),
        device: (deviceId) => env.DEVICES.get(env.DEVICES.idFromName(deviceId)),
        moveOf: (runId) => env.RUNS.get(env.RUNS.idFromName(String(runId))).move(),
        inBackground: waitUntil,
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
                routeJob: async (event) => {
                    await dispatchJobEvent(event, dispatchDependencies(env));
                },
                onUninstall: (installationId) =>
                    env.LINKS.get(env.LINKS.idFromName("registry")).deleteLink(installationId),
            }),
    },
    "/github/setup": { GET: (request, env) => linkRoutes(linkDependencies(env)).setup(request) },
    "/links/confirm": {
        POST: (request, env) => linkRoutes(linkDependencies(env)).confirm(request),
    },
    "/links/unlink": { POST: (request, env) => linkRoutes(linkDependencies(env)).unlink(request) },
    "/links/repositories": {
        POST: (request, env) => linkRoutes(linkDependencies(env)).repositories(request),
    },
    "/links/workflows": {
        POST: (request, env) => linkRoutes(linkDependencies(env)).workflows(request),
    },
    "/links/run-jobs": {
        POST: (request, env) => linkRoutes(linkDependencies(env)).runJobs(request),
    },
    "/links/job-log": {
        POST: (request, env) => linkRoutes(linkDependencies(env)).jobLog(request),
    },
    "/devices/connect": { GET: connectDevice },
    "/pick": { POST: (request, env) => handlePick(request, pickDependencies(env)) },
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

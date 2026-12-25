import { isRepositoryName } from "../github/app-client";
import { InstallerNotVerifiedError } from "../github/oauth";
import {
    confirmLink,
    findJobLog,
    type LinkDependencies,
    LinkError,
    listRepositories,
    listRunJobs,
    readWorkflows,
    type SignedInstallationRequest,
    startLink,
    unlink,
} from "./flow";

const DEEP_LINK = "backyard-ci://linked";

/** The random value the desktop app puts on the install URL and checks on the deep link. */
const STATE = /^[A-Za-z0-9_-]{1,128}$/;

class BadRequest extends LinkError {
    constructor(message: string) {
        super(400, message);
    }
}

/** HTTP handlers for the linking flow. */
export function linkRoutes(deps: LinkDependencies) {
    return {
        /** GitHub's post-install redirect (the App's callback/setup URL). */
        setup: (request: Request) =>
            respond(async () => {
                const params = new URL(request.url).searchParams;
                const installationId = positiveInteger(params.get("installation_id"));
                if (installationId === undefined) throw new BadRequest("missing installation_id");
                const code = params.get("code");
                if (!code) {
                    throw new BadRequest(
                        "Please authorize Backyard CI when installing it, then try again.",
                    );
                }
                // Without it the app couldn't tell its own install from one an attacker sent it to.
                const state = params.get("state");
                if (!state || !STATE.test(state)) {
                    throw new BadRequest("Start linking from the Backyard app.");
                }

                const { nonce } = await startLink({ installationId, code }, deps);
                const location = new URL(DEEP_LINK);
                location.searchParams.set("nonce", nonce);
                location.searchParams.set("installation_id", String(installationId));
                location.searchParams.set("state", state);
                return new Response(null, { status: 302, headers: { location: location.href } });
            }),

        /** The desktop app confirms the deep link with its device key. */
        confirm: (request: Request) =>
            respond(async () => {
                const body = await jsonBody(request);
                const link = await confirmLink(
                    {
                        nonce: requiredString(body.nonce, "nonce"),
                        publicKey: requiredString(body.publicKey, "publicKey"),
                        signature: requiredString(body.signature, "signature"),
                    },
                    deps,
                );
                return Response.json(
                    { installationId: link.installationId, deviceId: link.deviceId },
                    { status: 201 },
                );
            }),

        /** The desktop app removes one of its links. */
        unlink: (request: Request) =>
            respond(async () => {
                await unlink(signedInstallationRequest(await jsonBody(request)), deps);
                return new Response(null, { status: 204 });
            }),

        /** The desktop app shows which repositories one of its links covers. */
        repositories: (request: Request) =>
            respond(async () => {
                return Response.json(
                    await listRepositories(
                        signedInstallationRequest(await jsonBody(request)),
                        deps,
                    ),
                );
            }),

        /** The desktop app checks whether a repository's workflows can use Backyard. */
        workflows: (request: Request) =>
            respond(async () => {
                const body = await jsonBody(request);
                return Response.json(
                    await readWorkflows(
                        signedInstallationRequest(body),
                        requiredRepository(body),
                        deps,
                    ),
                );
            }),

        /** The desktop app shows the jobs of a run that went to GitHub. */
        runJobs: (request: Request) =>
            respond(async () => {
                const body = await jsonBody(request);
                const run = {
                    repository: requiredRepository(body),
                    runId: requiredNumber(body.runId, "runId"),
                    ...(body.attempt === undefined
                        ? {}
                        : { attempt: requiredNumber(body.attempt, "attempt") }),
                };
                return Response.json(await listRunJobs(signedInstallationRequest(body), run, deps));
            }),

        /** The desktop app downloads the log of such a job, from the address it gets here. */
        jobLog: (request: Request) =>
            respond(async () => {
                const body = await jsonBody(request);
                const job = {
                    repository: requiredRepository(body),
                    jobId: requiredNumber(body.jobId, "jobId"),
                };
                return Response.json(await findJobLog(signedInstallationRequest(body), job, deps));
            }),
    };
}

function signedInstallationRequest(body: Record<string, unknown>): SignedInstallationRequest {
    return {
        installationId: requiredNumber(body.installationId, "installationId"),
        timestamp: requiredNumber(body.timestamp, "timestamp"),
        publicKey: requiredString(body.publicKey, "publicKey"),
        signature: requiredString(body.signature, "signature"),
    };
}

async function respond(handle: () => Promise<Response>): Promise<Response> {
    try {
        return await handle();
    } catch (error) {
        if (error instanceof LinkError)
            return new Response(error.message, { status: error.status });
        if (error instanceof InstallerNotVerifiedError) {
            return new Response(error.message, { status: 403 });
        }
        throw error;
    }
}

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
    const body: unknown = await request.json().catch(() => undefined);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new BadRequest("expected a JSON object");
    }
    return body as Record<string, unknown>;
}

function requiredString(value: unknown, field: string): string {
    if (typeof value !== "string" || value === "") throw new BadRequest(`invalid ${field}`);
    return value;
}

function requiredRepository({ repository: name }: Record<string, unknown>): string {
    const repository = requiredString(name, "repository");
    if (!isRepositoryName(repository)) throw new BadRequest("invalid repository");
    return repository;
}

function requiredNumber(value: unknown, field: string): number {
    const number = positiveInteger(value);
    if (number === undefined) throw new BadRequest(`invalid ${field}`);
    return number;
}

function positiveInteger(value: unknown): number | undefined {
    const number = typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;
    return Number.isSafeInteger(number) && (number as number) > 0 ? (number as number) : undefined;
}

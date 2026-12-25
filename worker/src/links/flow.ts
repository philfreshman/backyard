import { decodeBase64Url, randomToken } from "../encoding";
import type { JobLogAddress, NoLog, RunJobs } from "../github/run-jobs";
import type { WorkflowFolder } from "../github/workflow-files";
import { deviceIdFor, verifyDeviceSignature } from "./device-key";
import type { Link, LinkStore } from "./store";

const NONCE_TTL_MS = 10 * 60_000;
const SIGNED_REQUEST_MAX_SKEW_MS = 5 * 60_000;

/** A refused linking step, with the HTTP status to answer with. */
export class LinkError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

export interface LinkDependencies {
    store: LinkStore;
    /** Exchanges the OAuth code and returns the installer's user ID if they can access the installation. */
    resolveInstaller: (code: string, installationId: number) => Promise<number>;
    /** Full names (`owner/name`) of the repositories an installation covers. */
    listRepositories: (installationId: number) => Promise<string[]>;
    /** A repository's workflow files; nothing if the installation doesn't cover it. */
    readWorkflows: (
        installationId: number,
        repository: string,
    ) => Promise<WorkflowFolder | undefined>;
    /** The jobs of a run on GitHub; nothing if the installation doesn't cover the repository. */
    listRunJobs: (installationId: number, run: RunAttempt) => Promise<RunJobs | "gone" | undefined>;
    /** Where a job's log is; nothing if the installation doesn't cover the repository. */
    jobLogAddress: (
        installationId: number,
        job: JobOnGitHub,
    ) => Promise<JobLogAddress | NoLog | undefined>;
    now: () => number;
}

export interface RunAttempt {
    repository: string;
    runId: number;
    /** The latest one if it is missing. */
    attempt?: number;
}

export interface JobOnGitHub {
    repository: string;
    jobId: number;
}

/** What the device signs to confirm a link. */
export const linkMessage = (nonce: string) => `backyard-ci:link:${nonce}`;

/** What the device signs to remove a link. */
export const unlinkMessage = (installationId: number, timestamp: number) =>
    `backyard-ci:unlink:${installationId}:${timestamp}`;

/** What the device signs to list a linked installation's repositories. */
export const repositoriesMessage = (installationId: number, timestamp: number) =>
    `backyard-ci:repositories:${installationId}:${timestamp}`;

/** What the device signs to read the workflow files of one repository. */
export const workflowsMessage = (installationId: number, repository: string, timestamp: number) =>
    `backyard-ci:workflows:${installationId}:${repository}:${timestamp}`;

/** What the device signs to list the jobs of a run on GitHub. */
export const runJobsMessage = (
    installationId: number,
    { repository, runId, attempt }: RunAttempt,
    timestamp: number,
) =>
    `backyard-ci:run-jobs:${installationId}:${repository}:${runId}:${attempt ?? "latest"}:${timestamp}`;

/** What the device signs to get the address of a job's log. */
export const jobLogMessage = (
    installationId: number,
    { repository, jobId }: JobOnGitHub,
    timestamp: number,
) => `backyard-ci:job-log:${installationId}:${repository}:${jobId}:${timestamp}`;

/** A request the device signs over `<action>:<installationId>:<timestamp>`. */
export interface SignedInstallationRequest {
    installationId: number;
    publicKey: string;
    timestamp: number;
    signature: string;
}

/** Step 1, after GitHub's install redirect: remember who installed what under a one-time nonce. */
export async function startLink(
    { installationId, code }: { installationId: number; code: string },
    { store, resolveInstaller, now }: LinkDependencies,
): Promise<{ nonce: string }> {
    const ownerId = await resolveInstaller(code, installationId);
    const nonce = randomToken();
    await store.putPendingLink(nonce, { installationId, ownerId, expiresAt: now() + NONCE_TTL_MS });
    return { nonce };
}

/** Step 2, from the desktop app: bind the pending installation to the device that signed the nonce. */
export async function confirmLink(
    { nonce, publicKey, signature }: { nonce: string; publicKey: string; signature: string },
    { store, now }: LinkDependencies,
): Promise<Link> {
    // Taken before the signature check, so every nonce is spent by its first use.
    const pending = await store.takePendingLink(nonce);
    if (!pending || pending.expiresAt <= now()) {
        throw new LinkError(410, "link request expired or already used");
    }

    const key = await verifiedKey(publicKey, linkMessage(nonce), signature);
    const deviceId = await deviceIdFor(key);
    const link = { installationId: pending.installationId, deviceId, ownerId: pending.ownerId };

    await store.putDevice(deviceId, { publicKey: key });
    await store.putLink(link);
    return link;
}

/** Removes a link. Only the device it points to may do so. */
export async function unlink(
    request: SignedInstallationRequest,
    { store, now }: LinkDependencies,
): Promise<void> {
    const deviceId = await signingDevice(request, unlinkMessage, now);
    const link = await store.getLink(request.installationId);
    if (!link) return;
    assertLinkedTo(link, deviceId);
    await store.deleteLink(request.installationId);
}

/**
 * Where one of the device's links stands. Sent as a 200 answer, not as 404/403, so the device
 * can't mistake an error (e.g. a worker without this route) for a removed link.
 */
export type LinkStatus =
    | { state: "linked"; repositories: string[] }
    | { state: "not_linked" }
    | { state: "linked_elsewhere" };

/** Lists the repositories of an installation, for the device it is linked to. */
export async function listRepositories(
    request: SignedInstallationRequest,
    deps: LinkDependencies,
): Promise<LinkStatus> {
    const state = await linkState(request, repositoriesMessage, deps);
    if (state !== "linked") return { state };
    return { state, repositories: await deps.listRepositories(request.installationId) };
}

/** Why a device doesn't get what it asked about a repository. */
export type NoAnswer =
    /** The App may not read this repository (anymore), or there is none of that name. */
    { state: "no_access" } | { state: "not_linked" } | { state: "linked_elsewhere" };

export type WorkflowFiles = ({ state: "linked" } & WorkflowFolder) | NoAnswer;

/** Passes on a repository's workflow files to the device it is linked to, without keeping them. */
export async function readWorkflows(
    request: SignedInstallationRequest,
    repository: string,
    deps: LinkDependencies,
): Promise<WorkflowFiles> {
    const message = (installationId: number, timestamp: number) =>
        workflowsMessage(installationId, repository, timestamp);
    const state = await linkState(request, message, deps);
    if (state !== "linked") return { state };
    const folder = await fromGitHub(
        "the workflow files",
        deps.readWorkflows(request.installationId, repository),
    );
    return folder ? { state, ...folder } : { state: "no_access" };
}

export type RunJobsAnswer = ({ state: "linked" } & RunJobs) | { state: "gone" } | NoAnswer;

/** Names the jobs of a run that went to GitHub to the device its repository is linked to. */
export async function listRunJobs(
    request: SignedInstallationRequest,
    run: RunAttempt,
    deps: LinkDependencies,
): Promise<RunJobsAnswer> {
    const message = (installationId: number, timestamp: number) =>
        runJobsMessage(installationId, run, timestamp);
    const state = await linkState(request, message, deps);
    if (state !== "linked") return { state };
    const jobs = await fromGitHub(
        "the jobs of the run",
        deps.listRunJobs(request.installationId, run),
    );
    if (jobs === undefined) return { state: "no_access" };
    return jobs === "gone" ? { state: "gone" } : { state, ...jobs };
}

export type JobLogAnswer = ({ state: "linked" } & JobLogAddress) | { state: NoLog } | NoAnswer;

/** Passes on where a job's log is to the device its repository is linked to. */
export async function findJobLog(
    request: SignedInstallationRequest,
    job: JobOnGitHub,
    deps: LinkDependencies,
): Promise<JobLogAnswer> {
    const message = (installationId: number, timestamp: number) =>
        jobLogMessage(installationId, job, timestamp);
    const state = await linkState(request, message, deps);
    if (state !== "linked") return { state };
    const log = await fromGitHub("the log", deps.jobLogAddress(request.installationId, job));
    if (log === undefined) return { state: "no_access" };
    return typeof log === "string" ? { state: log } : { state, ...log };
}

/**
 * How the installation is linked, as far as the device that signed the request may know. Only when
 * it is `linked` may GitHub be asked: every other answer has to be the same for any repository.
 */
async function linkState(
    request: SignedInstallationRequest,
    message: (installationId: number, timestamp: number) => string,
    { store, now }: LinkDependencies,
): Promise<"linked" | "not_linked" | "linked_elsewhere"> {
    const deviceId = await signingDevice(request, message, now);
    const link = await store.getLink(request.installationId);
    if (!link) return "not_linked";
    return link.deviceId === deviceId ? "linked" : "linked_elsewhere";
}

/** What GitHub answered, or an error for the app that doesn't repeat GitHub's. */
async function fromGitHub<T>(what: string, answer: Promise<T>): Promise<T> {
    try {
        return await answer;
    } catch (error) {
        console.error(`asking GitHub for ${what} failed`, error);
        throw new LinkError(502, `GitHub didn't hand out ${what}, please try again later`);
    }
}

/** Checks a fresh signed request and returns the ID of the device that signed it. */
async function signingDevice(
    request: SignedInstallationRequest,
    message: (installationId: number, timestamp: number) => string,
    now: () => number,
): Promise<string> {
    if (Math.abs(now() - request.timestamp) > SIGNED_REQUEST_MAX_SKEW_MS) {
        throw new LinkError(401, "stale request");
    }
    const signed = message(request.installationId, request.timestamp);
    return deviceIdFor(await verifiedKey(request.publicKey, signed, request.signature));
}

function assertLinkedTo(link: Link, deviceId: string): void {
    if (link.deviceId !== deviceId) {
        throw new LinkError(403, "installation is linked to another device");
    }
}

async function verifiedKey(publicKey: string, message: string, signature: string) {
    const key = decodeBase64Url(publicKey);
    if (!key || !(await verifyDeviceSignature(key, message, signature))) {
        throw new LinkError(401, "invalid device signature");
    }
    return key;
}

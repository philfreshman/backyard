import { signRs256Jwt } from "../jwt";
import { importAppPrivateKey } from "./private-key";
import { type ProjectFiles, readablePackageJson, tellingFiles } from "./project-files";
import {
    isFinished,
    type JobLogAddress,
    type JobPayload,
    MAX_JOB_PAGES,
    type NoLog,
    type RunJobs,
    toRunJob,
    toSteps,
} from "./run-jobs";
import {
    type DirectoryEntry,
    type PlannedFile,
    planReads,
    WORKFLOW_FOLDER,
    type WorkflowFile,
    type WorkflowFolder,
} from "./workflow-files";

const API_URL = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Every repository has the "Default" runner group with ID 1. */
const DEFAULT_RUNNER_GROUP = 1;
/** The most items GitHub returns per page. */
const PAGE_SIZE = 100;

const ROOT_FOLDER = "";

/** Asks GitHub for a file as it is, instead of base64 in JSON. */
const RAW_CONTENT = "application/vnd.github.raw+json";
/** GitHub's answer to a token request that names a repository the installation doesn't cover. */
const NOT_COVERED = 422;
const NOT_FOUND = 404;
/** GitHub's answer for a log that it has deleted because of its age. */
const GONE = 410;
/** GitHub's answer when it names the address of a log. */
const FOUND = 302;

/** The fields of a workflow run `pick` decides on. */
export interface WorkflowRun {
    id: number;
    event: string;
    actorId: number;
    triggeringActorId: number;
    /** Login of whoever started this attempt; what `GITHUB_TRIGGERING_ACTOR` holds in the job. */
    triggeringActor: string;
    repositoryId: number;
    /** `null` when the head repository is gone (e.g. a deleted fork). */
    headRepositoryId: number | null;
    /** 1 for the first attempt, higher for re-runs. */
    attempt: number;
    /** The name of the workflow's file, such as `ci.yml`. */
    workflowFile?: string;
}

export interface JitRunnerRequest {
    installationId: number;
    repository: string;
    runnerName: string;
    label: string;
}

/** A registered JIT runner. `jitConfig` is a credential: pass it on, never store or log it. */
export interface JitRunner {
    runnerId: number;
    jitConfig: string;
}

export interface RunRef {
    installationId: number;
    repository: string;
    runId: number;
}

export interface RunnerRef {
    installationId: number;
    repository: string;
    runnerId: number;
}

interface AppCredentials {
    appId: string;
    privateKey: string;
}

/** GitHub refused a request. The message names the request and the status, never the answer. */
export class GitHubApiError extends Error {
    constructor(
        method: string,
        path: string,
        readonly status: number,
    ) {
        super(`GitHub API ${method} ${path} answered ${status}`);
    }
}

type Permissions = Record<string, "read" | "write">;

interface InstallationToken {
    token: string;
    /** The repositories the token is limited to. */
    repositories?: { full_name: string; default_branch?: string }[];
}

type Fetch = typeof fetch;

/** Calls the GitHub API as the Backyard CI App. */
export class GitHubAppClient {
    private signingKey?: Promise<CryptoKey>;

    constructor(
        private readonly credentials: AppCredentials,
        // Wrapped, because Workers' `fetch` throws when called as a method of another object.
        private readonly fetchFn: Fetch = (input, init) => fetch(input, init),
        private readonly now: () => number = Date.now,
    ) {}

    /** Fetches a run with a short-lived installation token limited to its repository. */
    async fetchRun(
        repository: string,
        runId: number,
    ): Promise<{ installationId: number; run: WorkflowRun }> {
        const { installationId, run } = await this.fetchRunPayload(repository, runId);
        return { installationId, run: toWorkflowRun(run) };
    }

    /** Whether no job of the run is still to come: GitHub has finished it or no longer knows it. */
    async isRunOver(repository: string, runId: number): Promise<boolean> {
        try {
            return (await this.fetchRunPayload(repository, runId)).run.status === "completed";
        } catch (error) {
            if (error instanceof GitHubApiError && error.status === NOT_FOUND) return true;
            throw error;
        }
    }

    private async fetchRunPayload(
        repository: string,
        runId: number,
    ): Promise<{ installationId: number; run: RunPayload }> {
        assertRepository(repository);
        const { id: installationId } = await this.request<{ id: number }>(
            await this.appJwt(),
            "GET",
            `/repos/${repository}/installation`,
        );
        const token = await this.installationToken(installationId, repository, { actions: "read" });
        const run = await this.request<RunPayload>(
            token,
            "GET",
            `/repos/${repository}/actions/runs/${runId}`,
        );
        return { installationId, run };
    }

    /** Registers a just-in-time runner that only accepts jobs with `label`. */
    async createJitConfig({
        installationId,
        repository,
        runnerName,
        label,
    }: JitRunnerRequest): Promise<JitRunner> {
        const token = await this.runnerAdminToken(installationId, repository);
        const { runner, encoded_jit_config } = await this.request<{
            runner: { id: number };
            encoded_jit_config: string;
        }>(token, "POST", `/repos/${repository}/actions/runners/generate-jitconfig`, {
            name: runnerName,
            runner_group_id: DEFAULT_RUNNER_GROUP,
            labels: [label],
            work_folder: "_work",
        });
        return { runnerId: runner.id, jitConfig: encoded_jit_config };
    }

    /** Cancels a run. A run that already finished (409) counts as cancelled. */
    async cancelRun(run: RunRef): Promise<"done" | "retry"> {
        return (await this.runAction(run, "cancel", [202, 409])) === "ok" ? "done" : "retry";
    }

    /** Re-runs all jobs of a finished run; asks to retry while the run hasn't finished yet. */
    async rerunRun(run: RunRef): Promise<"done" | "retry"> {
        return (await this.runAction(run, "rerun", [201])) === "ok" ? "done" : "retry";
    }

    /** POSTs a run action; `accepted` statuses count as success, 403/409 as "not now". */
    private async runAction(
        { installationId, repository, runId }: RunRef,
        action: "cancel" | "rerun",
        accepted: number[],
    ): Promise<"ok" | "not_now"> {
        assertRepository(repository);
        const token = await this.installationToken(installationId, repository, {
            actions: "write",
        });
        const path = `/repos/${repository}/actions/runs/${runId}/${action}`;
        const response = await this.send(token, "POST", path);
        if (accepted.includes(response.status)) return "ok";
        if (response.status === 403 || response.status === 409) return "not_now";
        throw new GitHubApiError("POST", path, response.status);
    }

    /** Removes a runner, e.g. a JIT runner whose config never reached the device. */
    async deleteRunner({ installationId, repository, runnerId }: RunnerRef): Promise<void> {
        const token = await this.runnerAdminToken(installationId, repository);
        await this.request(token, "DELETE", `/repos/${repository}/actions/runners/${runnerId}`);
    }

    /** Full names of every repository the installation covers. */
    async listRepositories(installationId: number): Promise<string[]> {
        const token = await this.installationToken(installationId, undefined, { metadata: "read" });
        const names: string[] = [];
        for (let page = 1; ; page++) {
            const { repositories } = await this.request<{ repositories: { full_name: string }[] }>(
                token,
                "GET",
                `/installation/repositories?per_page=${PAGE_SIZE}&page=${page}`,
            );
            names.push(...repositories.map((repository) => repository.full_name));
            if (repositories.length < PAGE_SIZE) return names;
        }
    }

    /**
     * The files in the default branch's `.github/workflows`, or nothing if the installation doesn't
     * cover the repository. Also what kind of project the repository has: only file names, unless it
     * has no workflow. The text of files is only passed on: never store or log it.
     */
    async readWorkflows(
        installationId: number,
        repository: string,
    ): Promise<WorkflowFolder | undefined> {
        assertRepository(repository);
        const access = await this.repositoryAccess(installationId, repository, {
            contents: "read",
        });
        if (access === undefined) return undefined;
        const { token, defaultBranch } = access;
        const planned = planReads(await this.listFolder(token, repository, WORKFLOW_FOLDER));
        if (planned.length === 0) {
            const project = await this.readProject(token, repository);
            return { defaultBranch, files: [], project };
        }
        const [files, project] = await Promise.all([
            Promise.all(planned.map((file) => this.readPlanned(token, repository, file))),
            this.listProject(token, repository),
        ]);
        return { defaultBranch, files, project };
    }

    private async readPlanned(
        token: string,
        repository: string,
        file: PlannedFile,
    ): Promise<WorkflowFile> {
        if ("skipped" in file) return file;
        return { name: file.name, text: await this.readBlob(token, repository, file.sha) };
    }

    /**
     * Only the names of the telling files. Nothing if GitHub doesn't list them: the app can do
     * without them, but not without the workflows.
     */
    private async listProject(
        token: string,
        repository: string,
    ): Promise<ProjectFiles | undefined> {
        try {
            const entries = tellingFiles(await this.listFolder(token, repository, ROOT_FOLDER));
            return { files: entries.map(({ name }) => name) };
        } catch (error) {
            // Not the error itself, as its text names the repository.
            const reason = error instanceof GitHubApiError ? `status ${error.status}` : "no answer";
            console.error(`listing the main folder of a repository failed: ${reason}`);
            return undefined;
        }
    }

    private async readProject(token: string, repository: string): Promise<ProjectFiles> {
        const entries = tellingFiles(await this.listFolder(token, repository, ROOT_FOLDER));
        const files = entries.map(({ name }) => name);
        const packageJson = readablePackageJson(entries);
        if (!packageJson) return { files };
        return { files, packageJson: await this.readBlob(token, repository, packageJson.sha) };
    }

    /**
     * A token for this repository alone with the given permissions, and the repository's default
     * branch, which GitHub names along with it. Nothing if the installation lacks the repository.
     */
    private async repositoryAccess(
        installationId: number,
        repository: string,
        permissions: Permissions,
    ): Promise<{ token: string; defaultBranch?: string } | undefined> {
        try {
            const { token, repositories } = await this.createInstallationToken(
                installationId,
                repository,
                permissions,
            );
            // GitHub was only given the name, which another owner's repository can have too.
            const isOther = repositories?.some(
                ({ full_name }) => !isSameName(full_name, repository),
            );
            if (isOther) return undefined;
            return { token, defaultBranch: repositories?.[0]?.default_branch };
        } catch (error) {
            if (error instanceof GitHubApiError && error.status === NOT_COVERED) return undefined;
            throw error;
        }
    }

    private async listFolder(
        token: string,
        repository: string,
        folder: string,
    ): Promise<DirectoryEntry[]> {
        const path = `/repos/${repository}/contents/${folder}`;
        const response = await this.send(token, "GET", path);
        // The token proves the repository is there, so only the folder is missing, or every file.
        if (response.status === 404) return [];
        if (!response.ok) throw new GitHubApiError("GET", path, response.status);
        const listing = (await response.json()) as DirectoryEntry[] | DirectoryEntry;
        return Array.isArray(listing) ? listing : [];
    }

    private async readBlob(token: string, repository: string, sha: string): Promise<string> {
        const path = `/repos/${repository}/git/blobs/${sha}`;
        const response = await this.send(token, "GET", path, { accept: RAW_CONTENT });
        if (!response.ok) throw new GitHubApiError("GET", path, response.status);
        // `text()` would drop a byte order mark, and the app offers a changed copy of this file.
        return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
    }

    /**
     * The jobs of a run, or of its latest attempt if none is given. Nothing if the installation
     * doesn't cover the repository, and `gone` if GitHub doesn't know the run or the attempt.
     */
    async listRunJobs(
        installationId: number,
        { repository, runId, attempt }: { repository: string; runId: number; attempt?: number },
    ): Promise<RunJobs | "gone" | undefined> {
        assertRepository(repository);
        const access = await this.repositoryAccess(installationId, repository, { actions: "read" });
        if (access === undefined) return undefined;
        const ofAttempt = attempt === undefined ? "" : `/attempts/${attempt}`;
        const path = `/repos/${repository}/actions/runs/${runId}${ofAttempt}/jobs`;
        const jobs: JobPayload[] = [];
        for (let page = 1; ; page++) {
            const answer = await this.requestIfThere<{ total_count: number; jobs: JobPayload[] }>(
                access.token,
                `${path}?per_page=${PAGE_SIZE}&page=${page}`,
            );
            if (answer === undefined) return "gone";
            jobs.push(...answer.jobs);
            if (answer.jobs.length < PAGE_SIZE || page === MAX_JOB_PAGES) {
                return { jobs: jobs.map(toRunJob), total: answer.total_count };
            }
        }
    }

    /**
     * Where the log of a finished job can be downloaded without a login. Asks GitHub only for the
     * address, never for the log. Nothing if the installation doesn't cover the repository.
     */
    async jobLogAddress(
        installationId: number,
        { repository, jobId }: { repository: string; jobId: number },
    ): Promise<JobLogAddress | NoLog | undefined> {
        assertRepository(repository);
        const access = await this.repositoryAccess(installationId, repository, { actions: "read" });
        if (access === undefined) return undefined;
        const path = `/repos/${repository}/actions/jobs/${jobId}`;
        const job = await this.requestIfThere<JobPayload>(access.token, path);
        if (job === undefined) return "gone";
        if (!isFinished(job)) return "not_finished";
        // Last, because the address is only valid for a minute.
        const address = await this.redirectOf(access.token, `${path}/logs`);
        if (address === undefined) return "gone";
        return { address, job: toRunJob(job), steps: toSteps(job) };
    }

    /** Where GitHub sends the reader of `path`, without going there. Nothing if it isn't there. */
    private async redirectOf(token: string, path: string): Promise<string | undefined> {
        const response = await this.send(token, "GET", path, { redirect: "manual" });
        await response.body?.cancel();
        if (response.status === NOT_FOUND || response.status === GONE) return undefined;
        const address = response.headers.get("location");
        if (response.status !== FOUND || !address) {
            throw new GitHubApiError("GET", path, response.status);
        }
        return address;
    }

    private async requestIfThere<T>(token: string, path: string): Promise<T | undefined> {
        try {
            return await this.request<T>(token, "GET", path);
        } catch (error) {
            if (error instanceof GitHubApiError && error.status === NOT_FOUND) return undefined;
            throw error;
        }
    }

    private runnerAdminToken(installationId: number, repository: string): Promise<string> {
        assertRepository(repository);
        return this.installationToken(installationId, repository, { administration: "write" });
    }

    /** An installation token with the given permissions, limited to `repository` if given. */
    private async installationToken(
        installationId: number,
        repository: string | undefined,
        permissions: Permissions,
    ): Promise<string> {
        return (await this.createInstallationToken(installationId, repository, permissions)).token;
    }

    private async createInstallationToken(
        installationId: number,
        repository: string | undefined,
        permissions: Permissions,
    ): Promise<InstallationToken> {
        const scope = repository ? { repositories: [repository.split("/")[1]] } : {};
        return this.request<InstallationToken>(
            await this.appJwt(),
            "POST",
            `/app/installations/${installationId}/access_tokens`,
            { ...scope, permissions },
        );
    }

    /** A JWT identifying the App, valid for 9 minutes (GitHub allows 10) with 60 s of clock skew. */
    private async appJwt(): Promise<string> {
        this.signingKey ??= importAppPrivateKey(this.credentials.privateKey);
        const issuedAt = Math.floor(this.now() / 1000) - 60;
        return signRs256Jwt(
            { iss: this.credentials.appId, iat: issuedAt, exp: issuedAt + 600 },
            await this.signingKey,
        );
    }

    private async request<T>(token: string, method: string, path: string, body?: unknown) {
        const response = await this.send(token, method, path, { body });
        if (!response.ok) throw new GitHubApiError(method, path, response.status);
        if (response.status === 204) return undefined as T;
        return (await response.json()) as T;
    }

    private send(
        token: string,
        method: string,
        path: string,
        {
            body,
            accept = "application/vnd.github+json",
            redirect = "follow",
        }: { body?: unknown; accept?: string; redirect?: "follow" | "manual" } = {},
    ): Promise<Response> {
        return this.fetchFn(`${API_URL}${path}`, {
            method,
            redirect,
            headers: {
                accept,
                authorization: `Bearer ${token}`,
                "user-agent": "backyard-ci",
                "x-github-api-version": "2022-11-28",
                ...(body ? { "content-type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
        });
    }
}

const isSameName = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();

/** Whether `name` is a plain `owner/name` that is safe in an API path, where dots go up or vanish. */
export const isRepositoryName = (name: string): boolean =>
    REPOSITORY.test(name) && !name.split("/").some((part) => part === "." || part === "..");

function assertRepository(repository: string): void {
    if (!isRepositoryName(repository)) throw new Error(`invalid repository name: ${repository}`);
}

interface RunPayload {
    id: number;
    event: string;
    status: string;
    actor: { id: number };
    triggering_actor: { id: number; login: string };
    repository: { id: number };
    head_repository: { id: number } | null;
    run_attempt?: number;
    /** Where the workflow's file is, sometimes with `@` and the branch behind it. */
    path?: string;
}

function toWorkflowRun(run: RunPayload): WorkflowRun {
    const workflowFile = fileNameOf(run.path);
    return {
        id: run.id,
        event: run.event,
        actorId: run.actor.id,
        triggeringActorId: run.triggering_actor.id,
        triggeringActor: run.triggering_actor.login,
        repositoryId: run.repository.id,
        headRepositoryId: run.head_repository?.id ?? null,
        attempt: run.run_attempt ?? 1,
        ...(workflowFile ? { workflowFile } : {}),
    };
}

const fileNameOf = (path: string | undefined) => path?.split("@")[0]?.split("/").at(-1);

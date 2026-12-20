import { signRs256Jwt } from "../jwt";
import { importAppPrivateKey } from "./private-key";

const API_URL = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Every repository has the "Default" runner group with ID 1. */
const DEFAULT_RUNNER_GROUP = 1;
/** The most items GitHub returns per page. */
const PAGE_SIZE = 100;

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

export interface AppCredentials {
  appId: string;
  privateKey: string;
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
    return { installationId, run: toWorkflowRun(run) };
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
    const token = await this.installationToken(installationId, repository, { actions: "write" });
    const path = `/repos/${repository}/actions/runs/${runId}/${action}`;
    const response = await this.send(token, "POST", path);
    if (accepted.includes(response.status)) return "ok";
    if (response.status === 403 || response.status === 409) return "not_now";
    throw new Error(`GitHub API POST ${path} answered ${response.status}`);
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

  private runnerAdminToken(installationId: number, repository: string): Promise<string> {
    assertRepository(repository);
    return this.installationToken(installationId, repository, { administration: "write" });
  }

  /** An installation token with the given permissions, limited to `repository` if given. */
  private async installationToken(
    installationId: number,
    repository: string | undefined,
    permissions: Record<string, "read" | "write">,
  ): Promise<string> {
    const scope = repository ? { repositories: [repository.split("/")[1]] } : {};
    const { token } = await this.request<{ token: string }>(
      await this.appJwt(),
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      { ...scope, permissions },
    );
    return token;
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
    const response = await this.send(token, method, path, body);
    if (!response.ok) throw new Error(`GitHub API ${method} ${path} answered ${response.status}`);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  private send(token: string, method: string, path: string, body?: unknown): Promise<Response> {
    return this.fetchFn(`${API_URL}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "user-agent": "backyard-ci",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
}

function assertRepository(repository: string): void {
  if (!REPOSITORY.test(repository) || repository.split("/").includes("..")) {
    throw new Error(`invalid repository name: ${repository}`);
  }
}

interface RunPayload {
  id: number;
  event: string;
  actor: { id: number };
  triggering_actor: { id: number; login: string };
  repository: { id: number };
  head_repository: { id: number } | null;
}

const toWorkflowRun = (run: RunPayload): WorkflowRun => ({
  id: run.id,
  event: run.event,
  actorId: run.actor.id,
  triggeringActorId: run.triggering_actor.id,
  triggeringActor: run.triggering_actor.login,
  repositoryId: run.repository.id,
  headRepositoryId: run.head_repository?.id ?? null,
});

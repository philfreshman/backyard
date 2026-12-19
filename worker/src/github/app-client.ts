import { signRs256Jwt } from "../jwt";
import { importAppPrivateKey } from "./private-key";

const API_URL = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Every repository has the "Default" runner group with ID 1. */
const DEFAULT_RUNNER_GROUP = 1;

/** The fields of a workflow run `pick` decides on. */
export interface WorkflowRun {
  id: number;
  event: string;
  actorId: number;
  triggeringActorId: number;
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

/** Calls the GitHub API as the backyard-ci App. */
export class GitHubAppClient {
  private signingKey?: Promise<CryptoKey>;

  constructor(
    private readonly credentials: AppCredentials,
    private readonly fetchFn: Fetch = fetch,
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

  /** Removes a runner, e.g. a JIT runner whose config never reached the device. */
  async deleteRunner({ installationId, repository, runnerId }: RunnerRef): Promise<void> {
    const token = await this.runnerAdminToken(installationId, repository);
    await this.request(token, "DELETE", `/repos/${repository}/actions/runners/${runnerId}`);
  }

  private runnerAdminToken(installationId: number, repository: string): Promise<string> {
    assertRepository(repository);
    return this.installationToken(installationId, repository, { administration: "write" });
  }

  /** An installation token limited to one repository and the given permissions. */
  private async installationToken(
    installationId: number,
    repository: string,
    permissions: Record<string, "read" | "write">,
  ): Promise<string> {
    const { token } = await this.request<{ token: string }>(
      await this.appJwt(),
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      { repositories: [repository.split("/")[1]], permissions },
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
    const response = await this.fetchFn(`${API_URL}${path}`, {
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
    if (!response.ok) throw new Error(`GitHub API ${method} ${path} answered ${response.status}`);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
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
  triggering_actor: { id: number };
  repository: { id: number };
  head_repository: { id: number } | null;
}

const toWorkflowRun = (run: RunPayload): WorkflowRun => ({
  id: run.id,
  event: run.event,
  actorId: run.actor.id,
  triggeringActorId: run.triggering_actor.id,
  repositoryId: run.repository.id,
  headRepositoryId: run.head_repository?.id ?? null,
});

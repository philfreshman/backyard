import { describe, expect, test } from "vite-plus/test";
import { FakeGates } from "../adapters/gates/fake.ts";
import { GateError, RUNNER_VERSION } from "../adapters/gates/gates.ts";
import { FakeGitHub } from "../adapters/github/fake.ts";
import { GitHubError, type RepoName } from "../adapters/github/github.ts";
import { MemoryStore, MemoryTokens } from "../adapters/storage/fake.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import { CoreError } from "./core-error.ts";
import { type RepoServer, ServedRepos } from "./served-repos.ts";

type Repo = RepoList["repos"][number];

function repo(name: string, paused = false): Repo {
	return { name, paused, dockerAccess: false };
}

/** Serves repos as the job loop does, and notes what it was told. */
class FakeLoop implements RepoServer {
	served: readonly Repo[] = [];
	readonly removed: RepoName[] = [];
	#removeFailure: Error | undefined;

	async setRepos(repos: readonly Repo[]): Promise<void> {
		this.served = repos;
	}

	/** Like the job loop, stops serving the repo before its gate is removed. */
	async removeRepo(name: RepoName): Promise<void> {
		this.served = this.served.filter((served) => served.name !== name);
		const failure = this.#removeFailure;
		this.#removeFailure = undefined;
		if (failure) throw failure;
		this.removed.push(name);
	}

	failNextRemove(error: Error): void {
		this.#removeFailure = error;
	}
}

/** Served repos loaded from a repo list holding `repos`, on fakes. */
async function servedWith(
	repos: Repo[],
	tokens = new MemoryTokens({ runnerStatus: "status-token" }),
) {
	const store = new MemoryStore<RepoList>({ repos });
	const gates = new FakeGates();
	// Core installs the runner before any change.
	await gates.install(RUNNER_VERSION);
	const github = new FakeGitHub();
	const served = new ServedRepos({ repos: store, tokens, github, gates });
	await served.load();
	const loop = new FakeLoop();
	loop.served = served.list;
	return { served, loop, store, gates, github, tokens };
}

describe("ServedRepos", () => {
	test("add sets the repo's RUNNER_STATUS_TOKEN, registers its gate, keeps it in the repo list and serves it", async () => {
		const { served, loop, store, gates, github } = await servedWith([
			repo("me/app"),
		]);

		const added = await served.add(loop, "me/new", { dockerAccess: true });

		expect(added).toEqual({
			name: "me/new",
			paused: false,
			dockerAccess: true,
		});
		expect(github.secrets.get("me/new")).toBe("status-token");
		expect(gates.added).toEqual(new Set(["me/new"]));
		expect(store.value.repos).toEqual([repo("me/app"), added]);
		expect(served.list).toEqual([repo("me/app"), added]);
		expect(loop.served).toEqual([repo("me/app"), added]);
	});

	test("add refuses a repo Backyard serves already, named in any case, as on GitHub", async () => {
		const { served, loop, github } = await servedWith([repo("me/app")]);

		await expect(
			served.add(loop, "Me/App", { dockerAccess: false }),
		).rejects.toEqual(
			new CoreError("repo-exists", "Backyard serves Me/App already"),
		);
		expect(github.secrets.size).toBe(0);
		expect(served.list).toEqual([repo("me/app")]);
	});

	test("add needs the RUNNER_STATUS_TOKEN value first, and changes nothing without it", async () => {
		const { served, loop, store, github, gates } = await servedWith(
			[],
			new MemoryTokens(),
		);

		await expect(
			served.add(loop, "me/new", { dockerAccess: false }),
		).rejects.toEqual(
			new CoreError(
				"no-runner-status-token",
				"Give Backyard the RUNNER_STATUS_TOKEN value first: it sets it as a secret in every repo it serves",
			),
		);
		expect(github.secrets.size).toBe(0);
		expect(gates.added.size).toBe(0);
		expect(store.value.repos).toEqual([]);
		expect(loop.served).toEqual([]);
	});

	test("add whose gate cannot be registered leaves the repo list as it was", async () => {
		const { served, loop, store, gates } = await servedWith([]);
		gates.failNext("add", new GateError("GitHub refused the registration"));

		await expect(
			served.add(loop, "me/new", { dockerAccess: false }),
		).rejects.toThrow("GitHub refused the registration");
		expect(store.value.repos).toEqual([]);
		expect(served.list).toEqual([]);
		expect(loop.served).toEqual([]);
	});

	test("add removes the gate it registered when the repo list cannot be saved", async () => {
		const { served, loop, store, gates } = await servedWith([]);
		store.save = () => Promise.reject(new Error("The disk is full"));

		await expect(
			served.add(loop, "me/new", { dockerAccess: false }),
		).rejects.toThrow("The disk is full");
		expect(gates.added).toEqual(new Set());
		expect(served.list).toEqual([]);
		expect(loop.served).toEqual([]);
	});

	test("remove, named in any case, has the loop stop serving the repo, takes it off the repo list and has GitHub forget it", async () => {
		const { served, loop, store, github } = await servedWith([
			repo("me/app"),
			repo("me/site"),
		]);

		await served.remove(loop, "Me/Site");

		expect(loop.removed).toEqual(["me/site"]);
		expect(store.value.repos).toEqual([repo("me/app")]);
		expect(served.list).toEqual([repo("me/app")]);
		expect(github.calls).toContainEqual({
			method: "forget",
			args: ["me/site"],
		});
	});

	test("remove refuses a repo Backyard does not serve", async () => {
		const { served, loop } = await servedWith([repo("me/app")]);

		await expect(served.remove(loop, "me/other")).rejects.toEqual(
			new CoreError("unknown-repo", "Backyard does not serve me/other"),
		);
	});

	test("remove whose gate cannot be removed keeps the repo and serves it again, so the removal can be tried again", async () => {
		const { served, loop, store } = await servedWith([repo("me/app")]);
		loop.failNextRemove(new GateError("GitHub refused the remove token"));

		await expect(served.remove(loop, "me/app")).rejects.toThrow(
			"GitHub refused the remove token",
		);
		expect(store.value.repos).toEqual([repo("me/app")]);
		expect(served.list).toEqual([repo("me/app")]);
		expect(loop.served).toEqual([repo("me/app")]);
	});

	test("remove whose repo list cannot be saved serves the repo again, so the removal can be tried again", async () => {
		const { served, loop, store, github } = await servedWith([repo("me/app")]);
		const save = store.save.bind(store);
		store.save = () => Promise.reject(new Error("The disk is full"));

		await expect(served.remove(loop, "me/app")).rejects.toThrow(
			"The disk is full",
		);
		expect(served.list).toEqual([repo("me/app")]);
		expect(loop.served).toEqual([repo("me/app")]);
		expect(github.calls).not.toContainEqual({
			method: "forget",
			args: ["me/app"],
		});

		store.save = save;
		await served.remove(loop, "me/app");
		expect(store.value.repos).toEqual([]);
		expect(loop.served).toEqual([]);
	});

	test("change of a repo, named in any case, keeps it in the repo list and serves the changed list", async () => {
		const { served, loop, store } = await servedWith([
			repo("me/app"),
			repo("me/site"),
		]);

		await served.change(loop, "ME/APP", { paused: true, dockerAccess: true });

		const changed = { name: "me/app", paused: true, dockerAccess: true };
		expect(store.value.repos).toEqual([changed, repo("me/site")]);
		expect(served.list).toEqual([changed, repo("me/site")]);
		expect(loop.served).toEqual([changed, repo("me/site")]);
	});

	test("change of a repo Backyard does not serve is refused, and changes nothing", async () => {
		const { served, loop, store } = await servedWith([repo("me/app")]);

		await expect(
			served.change(loop, "me/other", { paused: true }),
		).rejects.toEqual(
			new CoreError("unknown-repo", "Backyard does not serve me/other"),
		);
		expect(store.value.repos).toEqual([repo("me/app")]);
	});

	test("setRunnerStatusToken keeps the token and sets it in every repo, and names the repos where that failed", async () => {
		const tokens = new MemoryTokens();
		const { served, loop, github } = await servedWith(
			[repo("me/app"), repo("me/site")],
			tokens,
		);
		github.failNext("setRunnerStatusToken", forbidden("me/app"));

		const failed = await served.setRunnerStatusToken(loop, "new-status-token");

		expect(tokens.tokens.get("runnerStatus")).toBe("new-status-token");
		expect(github.secrets.get("me/site")).toBe("new-status-token");
		expect(failed).toEqual([
			{ repo: "me/app", message: forbidden("me/app").message },
		]);
	});

	test("setRunnerStatusToken keeps, for each repo, why it could not be set there, until it is", async () => {
		const { served, loop, store, github } = await servedWith([
			repo("me/app"),
			repo("me/site"),
		]);
		github.failNext("setRunnerStatusToken", forbidden("me/app"));

		await served.setRunnerStatusToken(loop, "new-status-token");

		const failed = {
			...repo("me/app"),
			runnerStatusTokenError: forbidden("me/app").message,
		};
		expect(store.value.repos).toEqual([failed, repo("me/site")]);
		expect(served.list).toEqual([failed, repo("me/site")]);
		expect(loop.served).toEqual([failed, repo("me/site")]);

		await served.setRunnerStatusToken(loop, "newer-status-token");

		expect(store.value.repos).toEqual([repo("me/app"), repo("me/site")]);
	});
});

/** GitHub's answer when the token may not set the repo's secrets. */
function forbidden(name: RepoName): GitHubError {
	return new GitHubError(
		`PUT /repos/${name}/actions/secrets: 403 Forbidden`,
		403,
	);
}

import type { Gates } from "../adapters/gates/gates.ts";
import type { GitHub, RepoName } from "../adapters/github/github.ts";
import type { RepoList } from "../adapters/storage/repo-list.ts";
import type { Loaded, Store } from "../adapters/storage/store.ts";
import type { Tokens } from "../adapters/storage/tokens.ts";
import { messageOf } from "../rules/errors.ts";
import { CoreError } from "./core-error.ts";

type Repo = RepoList["repos"][number];

/** The adapters the served repos work with, passed in so tests can use fakes. */
export interface ServedReposAdapters {
	repos: Store<RepoList>;
	tokens: Tokens;
	github: Pick<GitHub, "setRunnerStatusToken" | "forget">;
	gates: Pick<Gates, "add" | "remove">;
}

/** A repo whose `RUNNER_STATUS_TOKEN` secret could not be set, and why. */
export interface TokenFailure {
	repo: RepoName;
	message: string;
}

/**
 * What serves the repos: the job loop, which runs their gates. It is passed
 * to each change, as it exists only while core runs.
 */
export interface RepoServer {
	/** Serves `repos` from now on, in place of the ones before. */
	setRepos(repos: readonly Repo[]): Promise<void>;
	/** Stops serving `repo` and removes its gate; throws when it cannot. */
	removeRepo(repo: RepoName): Promise<void>;
}

/**
 * The repos Backyard serves, as the repo list holds them, and the changes to
 * them: each keeps the repo list, the repos' `RUNNER_STATUS_TOKEN` secrets
 * and the server in step, or leaves them as they were when a step fails.
 * Two changes must not overlap: core runs them one after the other.
 */
export class ServedRepos {
	readonly #adapters: ServedReposAdapters;
	#repos: Repo[] = [];

	constructor(adapters: ServedReposAdapters) {
		this.#adapters = adapters;
	}

	/** The repos Backyard serves, as the repo list holds them. */
	get list(): readonly Repo[] {
		return this.#repos;
	}

	/** Loads the repo list; answers it with where an unreadable one was kept. */
	async load(): Promise<Loaded<RepoList>> {
		const loaded = await this.#adapters.repos.load();
		this.#repos = loaded.value.repos;
		return loaded;
	}

	/**
	 * Adds `repo`: sets its `RUNNER_STATUS_TOKEN` secret, registers its gate
	 * and keeps it in the repo list, then has `server` serve it. Answers the
	 * repo as the list holds it. When the list cannot be saved, it removes
	 * the gate again; the secret stays, which does no harm.
	 */
	async add(
		server: RepoServer,
		name: RepoName,
		options: { dockerAccess: boolean },
	): Promise<Repo> {
		if (this.#repos.some((repo) => sameRepo(repo.name, name))) {
			throw new CoreError("repo-exists", `Backyard serves ${name} already`);
		}
		const { github, gates } = this.#adapters;
		await github.setRunnerStatusToken(name, await this.#runnerStatusToken());
		await gates.add(name);
		const added = { name, paused: false, dockerAccess: options.dockerAccess };
		await this.#save(server, [...this.#repos, added]).catch(
			async (error: unknown) => {
				await gates.remove(name).catch(() => undefined);
				throw error;
			},
		);
		return added;
	}

	/**
	 * Removes `repo`: has `server` stop serving it, which removes its gate
	 * with its registration, and takes it off the repo list. When the gate
	 * cannot be removed or the repo list cannot be saved, the repo stays and
	 * `server` serves it again, so the removal can be tried again.
	 */
	async remove(server: RepoServer, name: RepoName): Promise<void> {
		const removed = this.get(name);
		const others = this.#repos.filter((repo) => repo !== removed);
		try {
			await server.removeRepo(removed.name);
			await this.#adapters.repos.save({ repos: others });
		} catch (error) {
			await server.setRepos(this.#repos);
			throw error;
		}
		this.#repos = others;
		this.#adapters.github.forget(removed.name);
	}

	/**
	 * Keeps `token` as the value of `RUNNER_STATUS_TOKEN` and sets it in
	 * every repo Backyard serves. Answers the repos where that failed, and
	 * keeps why in the repo list until it is set there.
	 */
	async setRunnerStatusToken(
		server: RepoServer,
		token: string,
	): Promise<TokenFailure[]> {
		await this.#adapters.tokens.set("runnerStatus", token);
		const repos: Repo[] = [];
		for (const repo of this.#repos) {
			repos.push(await this.#setSecret(repo, token));
		}
		await this.#save(server, repos);
		return repos.flatMap(({ name, runnerStatusTokenError }) =>
			runnerStatusTokenError === undefined
				? []
				: [{ repo: name, message: runnerStatusTokenError }],
		);
	}

	/**
	 * Makes `change` to the repo Backyard serves by that name, such as a
	 * pause, keeps it in the repo list and has `server` serve it so.
	 */
	async change(
		server: RepoServer,
		name: RepoName,
		change: Partial<Omit<Repo, "name">>,
	): Promise<void> {
		const changed = this.get(name);
		const repos = this.#repos.map((repo) =>
			repo === changed ? { ...repo, ...change } : repo,
		);
		return this.#save(server, repos);
	}

	/**
	 * The repo Backyard serves by that name, in any case; a `CoreError` when
	 * it serves none.
	 */
	get(name: RepoName): Repo {
		const served = this.#repos.find((repo) => sameRepo(repo.name, name));
		if (served) return served;
		throw new CoreError("unknown-repo", `Backyard does not serve ${name}`);
	}

	/** Sets `repo`'s `RUNNER_STATUS_TOKEN` secret; answers the repo with why that failed, or without an earlier failure. */
	async #setSecret(repo: Repo, token: string): Promise<Repo> {
		const { runnerStatusTokenError: _earlier, ...rest } = repo;
		try {
			await this.#adapters.github.setRunnerStatusToken(repo.name, token);
			return rest;
		} catch (error) {
			return { ...rest, runnerStatusTokenError: messageOf(error) };
		}
	}

	async #runnerStatusToken(): Promise<string> {
		const token = await this.#adapters.tokens.get("runnerStatus");
		if (token !== undefined) return token;
		throw new CoreError(
			"no-runner-status-token",
			"Give Backyard the RUNNER_STATUS_TOKEN value first: it sets it as a secret in every repo it serves",
		);
	}

	/** Keeps `repos` in the repo list, then has `server` serve them. */
	async #save(server: RepoServer, repos: Repo[]): Promise<void> {
		await this.#adapters.repos.save({ repos });
		this.#repos = repos;
		await server.setRepos(repos);
	}
}

/** Whether two names are of the same repo: GitHub ignores their case. */
function sameRepo(a: RepoName, b: RepoName): boolean {
	return a.toLowerCase() === b.toLowerCase();
}

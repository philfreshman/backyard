import type { Status } from "@backyard/core";
import { useQuery } from "@tanstack/react-query";
import type { BackyardApi } from "../../../shared/api.ts";
import { useCoreChange } from "../core-change.ts";
import { statusQuery } from "../status.ts";
import { AddRepo } from "./add-repo.tsx";
import { DockerAccess } from "./docker-access.tsx";
import { RemoveRepo } from "./remove-repo.tsx";
import { RunnerStatusToken } from "./runner-status-token.tsx";
import { RunnerUpdate } from "./runner-update.tsx";
import "../styles/controls.css";
import "../styles/jobs.css";
import "../styles/repos.css";

type Repo = Status["repos"][number];

/** How each gate state shows, as a glyph and its colour. */
const gateLooks: Record<Repo["gate"], { text: string; tone: string }> = {
	online: { text: "● online", tone: "tone-running" },
	starting: { text: "◷ starting", tone: "tone-waiting" },
	offline: { text: "✕ offline", tone: "tone-failed" },
	error: { text: "✕ error", tone: "tone-failed" },
};

/** The Repos screen: the repos Backyard serves, and what I can change of each. */
export function ReposScreen({ api }: { api: BackyardApi }) {
	const { data: status } = useQuery(statusQuery(api));
	const repos = status?.repos ?? [];
	return (
		<>
			{status?.runnerUpdate && (
				<RunnerUpdate update={status.runnerUpdate} now={Date.now()} />
			)}
			<AddRepo api={api} />
			<div className="table-frame">
				<table aria-label="repos">
					<thead>
						<tr>
							<th>REPO</th>
							<th>GATE</th>
							<th>STATUS TOKEN</th>
							<th>DOCKER ACCESS</th>
							<th />
						</tr>
					</thead>
					<tbody>
						{repos.map((repo) => (
							<RepoRow key={repo.name} api={api} repo={repo} />
						))}
					</tbody>
				</table>
			</div>
			<div className="repo-notes muted">
				<p># fork pull requests always run on github</p>
				<p># a paused repo keeps its gate offline, so its jobs run on github</p>
			</div>
			<RunnerStatusToken api={api} />
		</>
	);
}

interface RepoProps {
	api: BackyardApi;
	repo: Repo;
}

/**
 * A repo: its gate, whether its RUNNER_STATUS_TOKEN is set, its Docker
 * access, and what I can do with it.
 */
function RepoRow({ api, repo }: RepoProps) {
	return (
		<tr>
			<td className="strong">{repo.name}</td>
			<Gate repo={repo} />
			<StatusToken repo={repo} />
			<DockerAccess api={api} repo={repo} />
			<RepoActions api={api} repo={repo} />
		</tr>
	);
}

/** Pause or resume the repo, remove it, and why core refused it. */
function RepoActions({ api, repo }: RepoProps) {
	const { change, error, pending } = useCoreChange(api);
	const pause = repo.paused ? "resume" : "pause";
	return (
		<td>
			<div className="repo-actions">
				<button
					type="button"
					className="button"
					disabled={pending}
					onClick={() => void change({ type: pause, repo: repo.name })}
				>
					{pause}
				</button>
				<RemoveRepo
					repo={repo.name}
					disabled={pending}
					onRemove={() => void change({ type: "remove-repo", repo: repo.name })}
				/>
				{error && (
					<span role="alert" className="tone-failed">
						{error}
					</span>
				)}
			</div>
		</td>
	);
}

/** `‖ paused` for a repo I paused, else its gate's state. */
function Gate({ repo }: { repo: Repo }) {
	if (repo.paused) return <td className="muted">‖ paused</td>;
	const { text, tone } = gateLooks[repo.gate];
	return <td className={tone}>{text}</td>;
}

/** `✓ set`, or why the repo's RUNNER_STATUS_TOKEN secret could not be set. */
function StatusToken({ repo }: { repo: Repo }) {
	const error = repo.runnerStatusTokenError;
	if (error === undefined) return <td className="tone-running">✓ set</td>;
	return <td className="tone-waiting repo-token-error">! not set: {error}</td>;
}

import type { Status } from "@backyard/core";
import type { BackyardApi } from "../../../shared/api.ts";
import { RepoCache } from "./clear-cache.tsx";
import { SettingRow, SettingsSection } from "./settings-section.tsx";

interface DockerSettingsProps {
	api: BackyardApi;
	status: Pick<Status, "dockerReady" | "images" | "repos">;
}

/**
 * Docker as core knows it, without asking Docker anything new: whether it
 * is ready, the images jobs start from, and each repo's cache volume.
 */
export function DockerSettings({ api, status }: DockerSettingsProps) {
	const { dockerReady, images, repos } = status;
	return (
		<SettingsSection id="settings-docker" title="docker">
			<SettingRow
				label="engine"
				hint="docker answers and has the job images; until then every job runs on github"
			>
				{dockerReady ? (
					<span className="tone-running">✓ ready</span>
				) : (
					<span className="tone-failed">✕ not ready</span>
				)}
			</SettingRow>
			<SettingRow
				label="job image"
				hint="each job runs in a fresh container of it; this version of backyard pins it"
			>
				<code>{images.job}</code>
			</SettingRow>
			<SettingRow
				label="docker-in-docker image"
				hint="the job's own docker, for repos with docker access"
			>
				<code>{images.dind}</code>
			</SettingRow>
			<SettingRow
				label="cache volumes"
				hint="one per repo, kept between its jobs: bun's packages, playwright's browsers, the tool cache"
			>
				{repos.length === 0 && <span className="muted">no repo yet</span>}
			</SettingRow>
			{repos.map(({ name }) => (
				<RepoCache key={name} api={api} repo={name} />
			))}
		</SettingsSection>
	);
}

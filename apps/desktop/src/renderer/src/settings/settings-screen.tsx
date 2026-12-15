import { useQuery } from "@tanstack/react-query";
import type { BackyardApi } from "../../../shared/api.ts";
import { statusQuery } from "../status.ts";
import { AppSettings } from "./app-settings.tsx";
import { CapacitySettings } from "./capacity-settings.tsx";
import { DockerSettings } from "./docker-settings.tsx";
import { GitHubSettings } from "./github-settings.tsx";
import { LogsSettings } from "./logs-settings.tsx";
import "../styles/settings.css";

/**
 * The Settings screen: every setting as core keeps it. Each change goes to
 * core on its own, which checks it and keeps it, or refuses it with a
 * message the setting's row shows.
 */
export function SettingsScreen({ api }: { api: BackyardApi }) {
	const { data: status } = useQuery(statusQuery(api));
	if (!status) return null;
	const { settings } = status;
	return (
		<>
			<CapacitySettings api={api} capacity={settings.capacity} />
			<AppSettings
				api={api}
				app={settings.app}
				startAtLogin={status.startAtLogin}
			/>
			<GitHubSettings api={api} github={settings.github} />
			<DockerSettings api={api} status={status} />
			<LogsSettings api={api} logs={settings.logs} />
		</>
	);
}

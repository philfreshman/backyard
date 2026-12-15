import type { Status } from "@backyard/core";
import type { BackyardApi } from "../../../shared/api.ts";
import { AppToken } from "./app-token.tsx";
import { NumberSetting } from "./number-setting.tsx";
import { useSettingChange } from "./setting-change.ts";
import { SettingRow, SettingsSection } from "./settings-section.tsx";

interface GitHubSettingsProps {
	api: BackyardApi;
	github: Status["settings"]["github"];
}

/** The app's GitHub token, and how often core asks GitHub for waiting jobs. */
export function GitHubSettings({ api, github }: GitHubSettingsProps) {
	const { change, error, pending } = useSettingChange(api);
	return (
		<SettingsSection id="settings-github" title="github">
			<AppToken api={api} />
			<SettingRow
				label="check for waiting jobs every"
				controlId="poll-seconds"
				error={error}
				hint="unchanged answers don't count against the github api limit; a new interval counts from the next check"
			>
				<NumberSetting
					id="poll-seconds"
					value={github.pollSeconds}
					fewer="more often"
					more="less often"
					disabled={pending}
					onChange={(pollSeconds) => change({ github: { pollSeconds } })}
				/>
				<span className="muted">s</span>
			</SettingRow>
		</SettingsSection>
	);
}

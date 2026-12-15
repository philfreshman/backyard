import type { Status } from "@backyard/core";
import type { BackyardApi } from "../../../shared/api.ts";
import { NumberSetting } from "./number-setting.tsx";
import { useSettingChange } from "./setting-change.ts";
import { SettingRow, SettingsSection } from "./settings-section.tsx";

interface LogsSettingsProps {
	api: BackyardApi;
	logs: Status["settings"]["logs"];
}

/** How long job logs are kept. */
export function LogsSettings({ api, logs }: LogsSettingsProps) {
	const { change, error, pending } = useSettingChange(api);
	return (
		<SettingsSection id="settings-logs" title="logs">
			<SettingRow
				label="delete job logs after"
				controlId="keep-log-days"
				error={error}
				hint="the history keeps the job, without its log"
			>
				<NumberSetting
					id="keep-log-days"
					value={logs.keepDays}
					fewer="fewer days"
					more="more days"
					disabled={pending}
					onChange={(keepDays) => change({ logs: { keepDays } })}
				/>
				<span className="muted">days</span>
			</SettingRow>
		</SettingsSection>
	);
}

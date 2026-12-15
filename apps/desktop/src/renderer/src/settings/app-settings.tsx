import type { Status } from "@backyard/core";
import type { BackyardApi } from "../../../shared/api.ts";
import { SettingsSection } from "./settings-section.tsx";
import { SwitchSetting } from "./switch-setting.tsx";

interface AppSettingsProps {
	api: BackyardApi;
	app: Status["settings"]["app"];
}

/**
 * The app's switches. Core keeps them, but keep awake and drain on quit
 * come with #37 and the menu bar icon with #38, so each says so.
 */
export function AppSettings({ api, app }: AppSettingsProps) {
	return (
		<SettingsSection id="settings-app" title="app">
			<SwitchSetting
				api={api}
				label="keep the mac awake while it has accepted jobs"
				on={app.keepAwake}
				toRequest={(keepAwake) => ({
					type: "set-settings",
					settings: { app: { keepAwake } },
				})}
				hint="not built yet (#37)"
			/>
			<SwitchSetting
				api={api}
				label="drain on quit"
				on={app.drainOnQuit}
				toRequest={(drainOnQuit) => ({
					type: "set-settings",
					settings: { app: { drainOnQuit } },
				})}
				hint="cancel jobs still waiting for the mac and re-run them, so they run on github · not built yet (#37)"
			/>
			<SwitchSetting
				api={api}
				label="show menu bar icon"
				on={app.menuBarIcon}
				toRequest={(menuBarIcon) => ({
					type: "set-settings",
					settings: { app: { menuBarIcon } },
				})}
				hint="a small summary of what runs, in the macos menu bar · not built yet (#38)"
			/>
		</SettingsSection>
	);
}

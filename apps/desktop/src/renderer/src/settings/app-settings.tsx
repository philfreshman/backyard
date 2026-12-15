import type { Status } from "@backyard/core";
import type { BackyardApi } from "../../../shared/api.ts";
import { SettingsSection } from "./settings-section.tsx";
import { SwitchSetting } from "./switch-setting.tsx";

interface AppSettingsProps {
	api: BackyardApi;
	app: Status["settings"]["app"];
	startAtLogin: boolean;
}

/**
 * The app's switches. Start at login is the app's login item, which macOS
 * keeps. Core keeps the others; keep awake and drain on quit say what they
 * do, and the menu bar icon, which comes with #38, says so.
 */
export function AppSettings({ api, app, startAtLogin }: AppSettingsProps) {
	return (
		<SettingsSection id="settings-app" title="app">
			<SwitchSetting
				api={api}
				label="start at login"
				on={startAtLogin}
				toRequest={(on) => ({ type: "set-start-at-login", startAtLogin: on })}
			/>
			<SwitchSetting
				api={api}
				label="keep the mac awake while it has accepted jobs"
				on={app.keepAwake}
				toRequest={(keepAwake) => ({
					type: "set-settings",
					settings: { app: { keepAwake } },
				})}
				hint="while a job runs or waits for the mac, it does not go to sleep; the display still may"
			/>
			<SwitchSetting
				api={api}
				label="drain on quit"
				on={app.drainOnQuit}
				toRequest={(drainOnQuit) => ({
					type: "set-settings",
					settings: { app: { drainOnQuit } },
				})}
				hint="on quit, cancel the jobs still waiting for the mac and re-run their runs, so they run on github"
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

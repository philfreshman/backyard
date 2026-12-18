import type { Status } from "@backyard/core";
import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type { BackyardApi } from "../../../shared/api.ts";
import { useSettingChange } from "./setting-change.ts";
import { SettingRow, SettingsSection } from "./settings-section.tsx";
import { SwitchSetting } from "./switch-setting.tsx";

type AppSettingsValues = Status["settings"]["app"];

interface AppSettingsProps {
	api: BackyardApi;
	app: AppSettingsValues;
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
				hint="a small summary of what runs, with pause and quit, in the macos menu bar"
			/>
			{app.menuBarIcon && <MenuBarShows api={api} app={app} />}
		</SettingsSection>
	);
}

type Shows = AppSettingsValues["menuBarShows"];

const showsLabels: Record<Shows, string> = {
	icon: "icon only",
	running: "running",
	"running-waiting": "running/waiting",
};

const showsHints: Record<Shows, string> = {
	icon: "only the icon, whatever runs",
	running: "how many jobs run, next to the icon",
	"running-waiting": "how many jobs run and wait, as 2/1, next to the icon",
};

/** What the menu bar icon shows next to it. */
function MenuBarShows({
	api,
	app,
}: {
	api: BackyardApi;
	app: AppSettingsValues;
}) {
	const { change, error, pending } = useSettingChange(api);
	const choose = ([menuBarShows]: Shows[]) => {
		// Pressing the chosen one again chooses none: nothing changes.
		if (menuBarShows) void change({ app: { menuBarShows } });
	};
	return (
		<SettingRow
			label="menu bar icon shows"
			error={error}
			hint={showsHints[app.menuBarShows]}
		>
			<ToggleGroup
				aria-label="menu bar icon shows"
				className="segments"
				value={[app.menuBarShows]}
				onValueChange={choose}
				disabled={pending}
			>
				{(Object.keys(showsLabels) as Shows[]).map((shows) => (
					<Toggle key={shows} value={shows} className="segment">
						{showsLabels[shows]}
					</Toggle>
				))}
			</ToggleGroup>
		</SettingRow>
	);
}

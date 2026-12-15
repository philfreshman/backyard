import { type LoginItem, memoryLoginItem } from "@backyard/core";

/** What the login item uses of Electron's `app`. */
export interface LoginItemApp {
	readonly isPackaged: boolean;
	/** `status` is macOS's answer, such as `enabled` or `requires-approval`. */
	getLoginItemSettings(): { openAtLogin: boolean; status?: string };
	setLoginItemSettings(settings: { openAtLogin: boolean }): void;
}

/**
 * Start at login: the packaged app's login item, which macOS keeps. A run
 * from source gets one in memory instead, because there the app is Electron
 * itself, which must not open at every login.
 */
export function chooseLoginItem(app: LoginItemApp): LoginItem {
	if (!app.isPackaged) return memoryLoginItem();
	return {
		isOn: () => app.getLoginItemSettings().openAtLogin,
		turn: (on) => {
			app.setLoginItemSettings({ openAtLogin: on });
			const { openAtLogin, status } = app.getLoginItemSettings();
			if (openAtLogin !== on) throw new Error(refusal(on, status));
		},
	};
}

/**
 * Why macOS kept the login item as it was. Electron does not throw when
 * macOS refuses, so without this the switch would just flip back.
 */
function refusal(on: boolean, status: string | undefined): string {
	if (status === "requires-approval") {
		return "macOS asks you to allow Backyard first: turn it on in System Settings → General → Login Items";
	}
	return `macOS did not turn start at login ${on ? "on" : "off"} (${status ?? "no answer"})`;
}

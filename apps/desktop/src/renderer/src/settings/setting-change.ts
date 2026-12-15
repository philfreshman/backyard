import type { CallRequest } from "@backyard/core";
import type { BackyardApi } from "../../../shared/api.ts";
import { useCoreChange } from "../core-change.ts";

/** A change to some settings, as `set-settings` carries it. */
type SettingsChange = Extract<
	CallRequest,
	{ type: "set-settings" }
>["settings"];

/**
 * Sends a change of settings to core (`set-settings`), which checks it;
 * keeps core's message when it refused. `change` answers whether core made
 * it.
 */
export function useSettingChange(api: BackyardApi) {
	const { change, error, pending } = useCoreChange(api);
	return {
		change: (settings: SettingsChange) =>
			change({ type: "set-settings", settings }),
		error,
		pending,
	};
}

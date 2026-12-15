import type { CallRequest } from "@backyard/core";
import { Switch } from "@base-ui/react/switch";
import type { BackyardApi } from "../../../shared/api.ts";
import { useCoreChange } from "../core-change.ts";
import "../styles/controls.css";
import { SettingRow } from "./settings-section.tsx";

interface SwitchSettingProps {
	api: BackyardApi;
	/** The setting's name, which also names its switch. */
	label: string;
	/** Whether core keeps it on. */
	on: boolean;
	/** The message that turns it on or off. */
	toRequest: (on: boolean) => CallRequest;
	hint?: string;
}

/** A setting that is on or off, as a switch; each turn goes to core at once. */
export function SwitchSetting({
	api,
	label,
	on,
	toRequest,
	hint,
}: SwitchSettingProps) {
	const { change, error, pending } = useCoreChange(api);
	return (
		<SettingRow label={label} error={error} {...(hint && { hint })}>
			<Switch.Root
				className="switch"
				aria-label={label}
				checked={on}
				disabled={pending}
				onCheckedChange={(next) => void change(toRequest(next))}
			>
				<Switch.Thumb className="switch-thumb" />
			</Switch.Root>
			<span className="muted">{on ? "on" : "off"}</span>
		</SettingRow>
	);
}

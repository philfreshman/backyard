import type { Status } from "@backyard/core";
import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type { BackyardApi } from "../../../shared/api.ts";
import { NumberSetting } from "./number-setting.tsx";
import { useSettingChange } from "./setting-change.ts";
import { SettingRow, SettingsSection } from "./settings-section.tsx";

type Capacity = Status["settings"]["capacity"];

interface CapacityProps {
	api: BackyardApi;
	capacity: Capacity;
}

/**
 * How many jobs the Mac takes (see "Capacity settings" in docs/app.md):
 * max parallel jobs, what happens when they are all busy, and in Queue mode
 * max total jobs.
 */
export function CapacitySettings({ api, capacity }: CapacityProps) {
	return (
		<SettingsSection id="settings-capacity" title="capacity">
			<ParallelJobs api={api} capacity={capacity} />
			<WhenFull api={api} capacity={capacity} />
			{capacity.whenFull === "queue" && (
				<TotalJobs api={api} capacity={capacity} />
			)}
		</SettingsSection>
	);
}

function ParallelJobs({ api, capacity }: CapacityProps) {
	const { change, error, pending } = useSettingChange(api);
	return (
		<SettingRow
			label="max parallel jobs"
			controlId="max-parallel-jobs"
			error={error}
			hint="each job runs in its own fresh container"
		>
			<NumberSetting
				id="max-parallel-jobs"
				value={capacity.maxParallelJobs}
				fewer="fewer parallel jobs"
				more="more parallel jobs"
				disabled={pending}
				onChange={(maxParallelJobs) =>
					change({ capacity: { maxParallelJobs } })
				}
			/>
		</SettingRow>
	);
}

/** What the Mac does when every slot is busy, and what that means for a new job. */
const whenFullHints: Record<Capacity["whenFull"], string> = {
	offline: "new jobs see the mac as offline and run on github right away",
	queue: "new jobs wait for a free slot, up to the total below",
};

function WhenFull({ api, capacity }: CapacityProps) {
	const { change, error, pending } = useSettingChange(api);
	const choose = ([whenFull]: Capacity["whenFull"][]) => {
		// Pressing the chosen mode again chooses none: nothing changes.
		if (whenFull) void change({ capacity: { whenFull } });
	};
	return (
		<SettingRow
			label="when all slots are busy"
			error={error}
			hint={whenFullHints[capacity.whenFull]}
		>
			<ToggleGroup
				aria-label="when all slots are busy"
				className="segments"
				value={[capacity.whenFull]}
				onValueChange={choose}
				disabled={pending}
			>
				<Toggle value="offline" className="segment">
					offline
				</Toggle>
				<Toggle value="queue" className="segment">
					queue
				</Toggle>
			</ToggleGroup>
		</SettingRow>
	);
}

function TotalJobs({ api, capacity }: CapacityProps) {
	const { change, error, pending } = useSettingChange(api);
	const { maxParallelJobs, maxTotalJobs } = capacity;
	return (
		<SettingRow
			label="max total jobs"
			controlId="max-total-jobs"
			error={error}
			hint="anything beyond this sees the mac as offline → github"
		>
			<NumberSetting
				id="max-total-jobs"
				value={maxTotalJobs}
				fewer="fewer total jobs"
				more="more total jobs"
				disabled={pending}
				onChange={(total) => change({ capacity: { maxTotalJobs: total } })}
			/>
			<span className="muted">
				= {maxParallelJobs} running + {maxTotalJobs - maxParallelJobs} waiting
			</span>
		</SettingRow>
	);
}

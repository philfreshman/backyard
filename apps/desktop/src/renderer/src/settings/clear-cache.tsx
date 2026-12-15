import { useState } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { ConfirmDialog } from "../confirm-dialog.tsx";
import { useCoreChange } from "../core-change.ts";
import { SettingRow } from "./settings-section.tsx";

/**
 * A repo's cache volume, with "clear", which asks first: the repo's next
 * job downloads everything again. Core refuses while a job of the repo
 * runs, and the row shows why.
 */
export function RepoCache({ api, repo }: { api: BackyardApi; repo: string }) {
	const { change, error, pending } = useCoreChange(api);
	const [cleared, setCleared] = useState(false);
	const clear = async () =>
		setCleared(await change({ type: "clear-cache", repo }));
	return (
		<SettingRow label={repo} error={error}>
			<ConfirmDialog
				trigger="clear"
				triggerLabel={`clear cache of ${repo}`}
				disabled={pending}
				title={`Clear the cache of ${repo}?`}
				confirm="clear cache"
				onConfirm={() => void clear()}
			>
				Backyard removes the repo's cache volume: bun's packages, Playwright's
				browsers and the tools its jobs downloaded. Its next job downloads them
				again, which can take minutes. A job of the repo that runs keeps its
				cache: Backyard refuses until it is done.
			</ConfirmDialog>
			{cleared && (
				<span role="status" className="tone-running">
					✓ cleared
				</span>
			)}
		</SettingRow>
	);
}

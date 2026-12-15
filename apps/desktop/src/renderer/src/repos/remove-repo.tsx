import { ConfirmDialog } from "../confirm-dialog.tsx";

interface RemoveRepoProps {
	repo: string;
	disabled: boolean;
	onRemove: () => void;
}

/**
 * "remove": asks first, because core then removes the repo's gate and its
 * registration, and its jobs go to GitHub from then on.
 */
export function RemoveRepo({ repo, disabled, onRemove }: RemoveRepoProps) {
	return (
		<ConfirmDialog
			trigger="remove"
			disabled={disabled}
			title={`Remove ${repo}?`}
			confirm="remove"
			onConfirm={onRemove}
		>
			Backyard removes its gate and the gate's registration on GitHub, so its
			jobs run on GitHub from now on. Jobs that run on the Mac finish. Its
			RUNNER_STATUS_TOKEN secret stays in the repo.
		</ConfirmDialog>
	);
}

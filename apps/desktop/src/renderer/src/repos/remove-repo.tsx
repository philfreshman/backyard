import { AlertDialog } from "@base-ui/react/alert-dialog";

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
		<AlertDialog.Root>
			<AlertDialog.Trigger className="button button-danger" disabled={disabled}>
				remove
			</AlertDialog.Trigger>
			<AlertDialog.Portal>
				<AlertDialog.Backdrop className="dialog-backdrop" />
				<AlertDialog.Popup className="dialog">
					<AlertDialog.Title className="dialog-title">
						Remove {repo}?
					</AlertDialog.Title>
					<AlertDialog.Description className="dialog-text">
						Backyard removes its gate and the gate's registration on GitHub, so
						its jobs run on GitHub from now on. Jobs that run on the Mac finish.
						Its RUNNER_STATUS_TOKEN secret stays in the repo.
					</AlertDialog.Description>
					<div className="dialog-actions">
						<AlertDialog.Close className="button">keep it</AlertDialog.Close>
						<AlertDialog.Close
							className="button button-danger"
							onClick={onRemove}
						>
							remove
						</AlertDialog.Close>
					</div>
				</AlertDialog.Popup>
			</AlertDialog.Portal>
		</AlertDialog.Root>
	);
}

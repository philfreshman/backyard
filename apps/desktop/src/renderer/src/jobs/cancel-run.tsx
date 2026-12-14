import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useState } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { callCore } from "../core-call.ts";

interface CancelRunProps {
	api: BackyardApi;
	repo: string;
	runId: number;
	workflowName: string | null;
}

/**
 * "cancel run": asks first, because GitHub cancels only whole runs, so the
 * other jobs of the run end too, wherever they run.
 */
export function CancelRun({ api, repo, runId, workflowName }: CancelRunProps) {
	const [error, setError] = useState<string>();
	const cancel = async () => {
		try {
			await callCore(api, { type: "cancel-run", repo, runId });
			setError(undefined);
		} catch (failure) {
			setError((failure as Error).message);
		}
	};
	return (
		<AlertDialog.Root>
			<AlertDialog.Trigger className="detail-button detail-button-danger">
				cancel run
			</AlertDialog.Trigger>
			{error && (
				<span role="alert" className="tone-failed">
					Could not cancel: {error}
				</span>
			)}
			<AlertDialog.Portal>
				<AlertDialog.Backdrop className="dialog-backdrop" />
				<AlertDialog.Popup className="dialog">
					<AlertDialog.Title className="dialog-title">
						Cancel the run?
					</AlertDialog.Title>
					<AlertDialog.Description className="dialog-text">
						GitHub cancels whole runs: every job of {workflowName ?? "the run"}{" "}
						in {repo} ends, on the Mac and on GitHub.
					</AlertDialog.Description>
					<div className="dialog-actions">
						<AlertDialog.Close className="detail-button">
							keep running
						</AlertDialog.Close>
						<AlertDialog.Close
							className="detail-button detail-button-danger"
							onClick={() => void cancel()}
						>
							cancel run
						</AlertDialog.Close>
					</div>
				</AlertDialog.Popup>
			</AlertDialog.Portal>
		</AlertDialog.Root>
	);
}

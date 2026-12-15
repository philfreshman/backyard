import { AlertDialog } from "@base-ui/react/alert-dialog";
import type { ReactNode } from "react";

interface ConfirmDialogProps {
	/** The text of the button that opens it. */
	trigger: string;
	/** The button's name, when its text alone does not say what it does. */
	triggerLabel?: string;
	disabled: boolean;
	title: string;
	/** What the change does, and what stays. */
	children: ReactNode;
	/** The text of the button that makes the change. */
	confirm: string;
	onConfirm: () => void;
}

/**
 * A button for a change that cannot be undone, which asks first: "keep it"
 * closes the dialog and changes nothing.
 */
export function ConfirmDialog({
	trigger,
	triggerLabel,
	disabled,
	title,
	children,
	confirm,
	onConfirm,
}: ConfirmDialogProps) {
	return (
		<AlertDialog.Root>
			<AlertDialog.Trigger
				className="button button-danger"
				aria-label={triggerLabel}
				disabled={disabled}
			>
				{trigger}
			</AlertDialog.Trigger>
			<AlertDialog.Portal>
				<AlertDialog.Backdrop className="dialog-backdrop" />
				<AlertDialog.Popup className="dialog">
					<AlertDialog.Title className="dialog-title">
						{title}
					</AlertDialog.Title>
					<AlertDialog.Description className="dialog-text">
						{children}
					</AlertDialog.Description>
					<div className="dialog-actions">
						<AlertDialog.Close className="button">keep it</AlertDialog.Close>
						<AlertDialog.Close
							className="button button-danger"
							onClick={onConfirm}
						>
							{confirm}
						</AlertDialog.Close>
					</div>
				</AlertDialog.Popup>
			</AlertDialog.Portal>
		</AlertDialog.Root>
	);
}

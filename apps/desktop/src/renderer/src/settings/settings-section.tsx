import type { ReactNode } from "react";

interface SettingsSectionProps {
	/** Its heading's id. */
	id: string;
	title: string;
	children: ReactNode;
}

/** A group of settings with its heading, `[capacity]`, read as only its word. */
export function SettingsSection({ id, title, children }: SettingsSectionProps) {
	return (
		<section aria-labelledby={id}>
			<h2 id={id} className="settings-heading">
				<span aria-hidden="true">[</span>
				{title}
				<span aria-hidden="true">]</span>
			</h2>
			{children}
		</section>
	);
}

interface SettingRowProps {
	/** The setting's name, which labels the control with id `controlId`. */
	label: string;
	controlId?: string;
	/** Why core refused the last change. */
	error?: string | undefined;
	/** What the setting means, as a comment under it. */
	hint?: string;
	children: ReactNode;
}

/** One setting: its name, its control, why core refused a change, and a hint. */
export function SettingRow({
	label,
	controlId,
	error,
	hint,
	children,
}: SettingRowProps) {
	return (
		<div className="setting-row">
			{controlId ? (
				<label className="setting-key" htmlFor={controlId}>
					{label}
				</label>
			) : (
				<span className="setting-key">{label}</span>
			)}
			{children}
			{error && (
				<span role="alert" className="setting-line tone-failed">
					{error}
				</span>
			)}
			{hint && <span className="setting-line muted"># {hint}</span>}
		</div>
	);
}

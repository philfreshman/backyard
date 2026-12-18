// How long something took, as the window and the menu bar icon show it.

/** A duration as `mm:ss`, or `h:mm:ss` from an hour on; never below zero. */
export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const rest = seconds % 60;
	const mmss = `${pad(minutes)}:${pad(rest)}`;
	return hours > 0 ? `${hours}:${mmss}` : mmss;
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

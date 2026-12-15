import { useEffect, useState } from "react";

/** The time now, as `Date.now()`, again every second, for the durations that tick. */
export function useNow(): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

/** A duration as `mm:ss`, or `h:mm:ss` from an hour on; never below zero. */
export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const rest = seconds % 60;
	const mmss = `${pad(minutes)}:${pad(rest)}`;
	return hours > 0 ? `${hours}:${mmss}` : mmss;
}

/** `10:02:41`, in the Mac's time zone. */
export function formatClockTime(at: Date): string {
	return at.toLocaleTimeString("en-GB", { hour12: false });
}

/** `11 Dec, 10:02`, in the Mac's time zone. */
export function formatDayTime(at: Date): string {
	return at.toLocaleString("en-GB", {
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

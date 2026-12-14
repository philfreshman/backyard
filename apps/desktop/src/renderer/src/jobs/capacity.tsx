import type { Status } from "@backyard/core";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { statusQuery } from "../status.ts";

/** What runs and waits on the Mac against the capacity settings. */
export function Capacity({ api }: { api: BackyardApi }) {
	const { data: status } = useQuery(statusQuery(api));
	if (!status) return null;
	const { load } = status;
	const { maxParallelJobs, whenFull, maxTotalJobs } = status.settings.capacity;
	const waitingSlots =
		whenFull === "queue" ? maxTotalJobs - maxParallelJobs : undefined;
	return (
		<section aria-label="capacity" className="capacity">
			<Card label="RUNNING" tone="tone-running">
				<Count value={load.running} limit={maxParallelJobs} />
				<Slots used={load.running} limit={maxParallelJobs} />
			</Card>
			<Card label="WAITING" tone="tone-waiting">
				<Count value={load.waiting} limit={waitingSlots} />
				{waitingSlots !== undefined && (
					<Slots used={load.waiting} limit={waitingSlots} />
				)}
			</Card>
			<Card label="WHEN FULL" tone="strong">
				<p className="capacity-mode">{whenFull}</p>
				<p className="muted">{whenFullNote(status)}</p>
			</Card>
		</section>
	);
}

function Card({
	label,
	tone,
	children,
}: {
	label: string;
	tone: string;
	children: ReactNode;
}) {
	return (
		<div
			role="group"
			aria-label={label.toLowerCase()}
			className="capacity-card"
		>
			<p className="capacity-label">{label}</p>
			<div className={tone}>{children}</div>
		</div>
	);
}

/** `2/3`, or `2` when there is no limit. */
function Count({ value, limit }: { value: number; limit?: number }) {
	return (
		<p className="capacity-count">
			{value}
			{limit !== undefined && <span className="muted">/{limit}</span>}
		</p>
	);
}

/** A bar of the slots, `██ ██ ░░`, drawn by the stylesheet so it is no text. */
function Slots({ used, limit }: { used: number; limit: number }) {
	return (
		<p className="capacity-slots" aria-hidden="true">
			{Array.from({ length: Math.max(limit, used) }, (_, slot) => (
				<span key={slot} className={slot < used ? "slot slot-used" : "slot"} />
			))}
		</p>
	);
}

/** What happens when the Mac is full, in the mode the settings choose. */
function whenFullNote(status: Status): string {
	const { maxParallelJobs, whenFull, maxTotalJobs } = status.settings.capacity;
	return whenFull === "queue"
		? `max total ${maxTotalJobs} · then offline`
		: `gates go offline at ${maxParallelJobs}`;
}

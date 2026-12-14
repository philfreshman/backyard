import type { ReadEvent } from "@backyard/core";
import type { EventLog } from "../event-log.ts";
import { SectionHeading } from "../section-heading.tsx";

/** Core's events since the window opened, newest first. */
export function Events({ log }: { log: EventLog }) {
	const events = log.use();
	return (
		<section aria-labelledby="events-heading">
			<SectionHeading id="events-heading" title="events" />
			<div className="list-frame events">
				<ul>
					{events.map(({ at, event }, index) => {
						const { text, tone } = describe(event);
						return (
							// The newest event comes first, so an index counts from the oldest.
							<li key={events.length - index}>
								<time className="muted" dateTime={at.toISOString()}>
									{clockTime(at)}
								</time>{" "}
								<span className={tone}>{text}</span>
							</li>
						);
					})}
				</ul>
			</div>
		</section>
	);
}

interface Line {
	text: string;
	tone?: string;
}

type Describers = {
	[Type in ReadEvent["type"]]: (
		event: Extract<ReadEvent, { type: Type }>,
	) => Line;
};

const gateTones = {
	starting: "tone-waiting",
	online: "tone-running",
	offline: "tone-waiting",
	error: "tone-failed",
} as const;

/** Each kind of event as a line of the log, and its colour. */
const describers: Describers = {
	gate: ({ state, repo, message }) => ({
		text: `gate ${state} · ${repo}${message ? `: ${message}` : ""}`,
		tone: gateTones[state],
	}),
	docker: ({ ready }) =>
		ready
			? { text: "docker ready", tone: "tone-running" }
			: { text: "docker not ready", tone: "tone-failed" },
	"container-started": ({ repo }) => ({ text: `container started · ${repo}` }),
	"job-finished": ({ entry: { result, repo, workflow, job } }) => ({
		text: `job ${result} · ${repo} · ${workflow} › ${job}`,
		tone: result === "failed" ? "tone-failed" : undefined,
	}),
	"unreadable-file": ({ backup }) => ({
		text: `unreadable file moved to ${backup}`,
		tone: "tone-waiting",
	}),
	error: ({ message }) => ({ text: message, tone: "tone-failed" }),
};

/** An event as a line of the log, and its colour. */
function describe(event: ReadEvent): Line {
	const describer = describers[event.type] as (event: ReadEvent) => Line;
	return describer(event);
}

/** `10:02:41`, in the Mac's time zone. */
function clockTime(at: Date): string {
	return at.toLocaleTimeString("en-GB", { hour12: false });
}

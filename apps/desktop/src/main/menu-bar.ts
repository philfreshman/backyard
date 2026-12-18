// What the menu bar icon shows and offers (see "Menu bar icon (optional)"
// in docs/app.md), worked out from core's status and jobs. Plain functions,
// so the tests need no Electron; `keep-menu-bar.ts` puts them in a `Tray`.
import type { JobList, Status } from "@backyard/core";
import { formatDuration } from "../shared/duration.ts";

/** The state the icon shows. */
export type MenuBarState = "idle" | "running" | "paused" | "offline" | "error";

/** The image of each state: idle and running share one, as do offline and error. */
export type MenuBarIcon = "on" | "paused" | "off";

/** The icon, the title next to it and the menu, for one look at core. */
export interface MenuBarView {
	state: MenuBarState;
	icon: MenuBarIcon;
	/** Next to the icon; empty for none. */
	title: string;
	toolTip: string;
	items: MenuBarItem[];
}

/** A line of the menu, in the shape Electron's `Menu.buildFromTemplate` takes. */
export type MenuBarItem =
	| { type: "separator" }
	| { label: string; enabled: false }
	| { label: string; click: () => void };

/** What a click in the menu does. */
export interface MenuBarActions {
	/** Opens the window, at the screen of `path` when given. */
	open(path?: string): void;
	pause(): void;
	resume(): void;
	/** Quits as `Cmd+Q` does, draining the queue when the setting is on. */
	quit(): void;
}

/** At most this many running jobs, and as many waiting ones, are listed. */
const MAX_LISTED = 8;

/**
 * A longer label is cut, so a long job name or error cannot widen the menu
 * without end.
 */
const MAX_LABEL = 56;

/** Splits a label into characters as the eye sees them, for cutting it. */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** The state of Backyard as the icon shows it, and why for offline and error. */
export function menuBarState(status: Status): {
	state: MenuBarState;
	reason?: string;
} {
	if (status.state === "failed") {
		return { state: "error", reason: status.error ?? "core could not start" };
	}
	const broken = status.repos.find(
		(repo) => !repo.paused && repo.gate === "error",
	);
	if (broken) return { state: "error", reason: `gate of ${broken.name}` };
	if (status.paused) return { state: "paused" };
	// Jobs may run while the gates are offline, such as when the Mac is full.
	if (status.load.running > 0) return { state: "running" };
	if (status.state !== "running")
		return { state: "offline", reason: status.state };
	if (!status.dockerReady) {
		return { state: "offline", reason: "docker is not ready" };
	}
	const served = status.repos.filter((repo) => !repo.paused);
	if (served.length === 0) {
		return {
			state: "offline",
			reason: status.repos.length === 0 ? "no repo" : "every repo is paused",
		};
	}
	if (!served.some((repo) => repo.gate === "online")) {
		return { state: "offline", reason: "no gate online" };
	}
	return { state: "idle" };
}

const icons: Record<MenuBarState, MenuBarIcon> = {
	idle: "on",
	running: "on",
	paused: "paused",
	offline: "off",
	error: "off",
};

/**
 * The text next to the icon, as the setting asks: nothing, the running
 * jobs, or the running and the waiting ones. Nothing while no job runs or
 * waits, so an idle Mac shows only the icon.
 */
export function menuBarTitle(
	shows: Status["settings"]["app"]["menuBarShows"],
	load: Status["load"],
): string {
	if (shows === "icon") return "";
	if (shows === "running") return load.running > 0 ? String(load.running) : "";
	return load.running + load.waiting > 0
		? `${load.running}/${load.waiting}`
		: "";
}

/** The icon, its title and its menu for `status` and `jobs` at `now`. */
export function menuBarView(
	status: Status,
	jobs: JobList,
	now: Date,
	actions: MenuBarActions,
): MenuBarView {
	const { state, reason } = menuBarState(status);
	const headline = describeState(state, reason);
	return {
		state,
		icon: icons[state],
		title: menuBarTitle(status.settings.app.menuBarShows, status.load),
		toolTip: `backyard · ${headline}`,
		items: [
			// The tooltip keeps the whole headline, so a cut error can still be read.
			{ label: fit(`backyard · ${headline}`, MAX_LABEL), enabled: false },
			{ label: describeLoad(status), enabled: false },
			...jobItems(jobs, now, actions),
			{ type: "separator" },
			{ label: "open backyard", click: () => actions.open() },
			status.paused
				? { label: "resume backyard", click: () => actions.resume() }
				: pauseItem(status, actions),
			{
				label: status.settings.app.drainOnQuit ? "quit · drains queue" : "quit",
				click: () => actions.quit(),
			},
		],
	};
}

/** "pause backyard", which core takes only while it runs. */
function pauseItem(status: Status, actions: MenuBarActions): MenuBarItem {
	const label = "pause backyard";
	return status.state === "running"
		? { label, click: () => actions.pause() }
		: { label, enabled: false };
}

function describeState(state: MenuBarState, reason?: string): string {
	switch (state) {
		case "idle":
			return "● accepting";
		case "running":
			return "▶ running";
		case "paused":
			return "‖ paused";
		case "offline":
			return `✕ offline: ${reason}`;
		case "error":
			return `✕ error: ${reason}`;
	}
}

/** "running 2/3 · waiting 1 · queue mode", as the capacity rule counts them. */
function describeLoad(status: Status): string {
	const { running, waiting } = status.load;
	const { maxParallelJobs, whenFull } = status.settings.capacity;
	return `running ${running}/${maxParallelJobs} · waiting ${waiting} · ${whenFull} mode`;
}

/**
 * The running jobs, then the waiting ones, each opening the window: a
 * running job at its job detail, a waiting one, which has no container
 * yet, at the Jobs screen.
 */
function jobItems(
	jobs: JobList,
	now: Date,
	actions: MenuBarActions,
): MenuBarItem[] {
	if (jobs.running.length + jobs.waiting.length === 0) return [];
	const running = jobs.running
		.slice(0, MAX_LISTED)
		.map((entry): MenuBarItem => ({
			label: entry.job
				? cut(
						`▶ ${shortName(entry.repo)} · ${entry.job.name}`,
						since(entry.since, now),
					)
				: cut(`◷ ${shortName(entry.repo)} · starting`, since(entry.since, now)),
			click: () => actions.open(`/jobs/${encodeURIComponent(entry.container)}`),
		}));
	const waiting = jobs.waiting.slice(0, MAX_LISTED).map((job): MenuBarItem => ({
		label: cut(
			`◷ ${shortName(job.repo)} · ${job.name}`,
			`waiting ${since(job.queuedAt, now)}`,
		),
		click: () => actions.open("/"),
	}));
	const more =
		Math.max(0, jobs.running.length - MAX_LISTED) +
		Math.max(0, jobs.waiting.length - MAX_LISTED);
	return [
		{ type: "separator" },
		...running,
		...waiting,
		...(more > 0
			? [{ label: `… ${more} more`, click: () => actions.open("/") }]
			: []),
	];
}

/** The repo's name without its owner, as the mockup shows it. */
function shortName(repo: string): string {
	return repo.slice(repo.indexOf("/") + 1);
}

/** `text`, cut to fit, then `tail`. */
function cut(text: string, tail: string): string {
	return `${fit(text, MAX_LABEL - tail.length - 3)}   ${tail}`;
}

/** `text`, or its start and `…` when it is longer than `room` characters. */
function fit(text: string, room: number): string {
	// Not `slice`, which counts UTF-16 units and would cut an emoji in half.
	const characters = Array.from(
		graphemes.segment(text),
		(entry) => entry.segment,
	);
	return characters.length > room
		? `${characters.slice(0, room - 1).join("")}…`
		: text;
}

/** How long since `start`: `02:41`, or `1:02:41` from an hour on. */
function since(start: Date, now: Date): string {
	return formatDuration(now.getTime() - start.getTime());
}

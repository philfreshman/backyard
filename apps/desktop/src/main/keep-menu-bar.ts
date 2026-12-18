import type { CoreEvent, JobList, Status } from "@backyard/core";
import {
	type MenuBarIcon,
	type MenuBarItem,
	type MenuBarView,
	menuBarView,
} from "./menu-bar.ts";

/** What the menu bar icon uses of core. */
export interface MenuBarCore {
	status(): Status;
	jobs(): JobList;
	pause(): Promise<void>;
	resume(): Promise<void>;
	onEvent(listener: (event: CoreEvent) => void): () => void;
}

/** What the menu bar icon uses of Electron's `Tray`, so tests can stand in for it. */
export interface MenuBarTray {
	setIcon(icon: MenuBarIcon): void;
	setTitle(title: string): void;
	setToolTip(toolTip: string): void;
	setMenu(items: MenuBarItem[]): void;
	destroy(): void;
}

export interface MenuBarOptions {
	core: MenuBarCore;
	/** Puts a new icon in the menu bar. */
	createTray: (icon: MenuBarIcon) => MenuBarTray;
	/** Opens the window, at the screen of `path` when given. */
	open: (path?: string) => void;
	/** Quits as `Cmd+Q` does. */
	quit: () => void;
	now?: () => Date;
	log: (line: string) => void;
}

/**
 * How often the icon looks at core again: core sends no event when a
 * setting changes or a repo is paused, and the menu shows how long each
 * job runs.
 */
export const MENU_BAR_REFRESH_MS = 2000;

/** The menu bar icon while the app runs, and how to look at core again at once. */
export interface MenuBar {
	refresh(): void;
	stop(): void;
}

/**
 * Keeps the menu bar icon in step with core: shown while the setting is
 * on, added or removed within `MENU_BAR_REFRESH_MS` of a change, and
 * updated on each event of core and on each refresh.
 */
export function keepMenuBar(options: MenuBarOptions): MenuBar {
	const { core, log } = options;
	const now = options.now ?? (() => new Date());
	let tray: MenuBarTray | undefined;
	let shown: MenuBarView | undefined;
	let stopped = false;
	const actions = {
		open: (path?: string) => options.open(path),
		quit: () => options.quit(),
		pause: () => change("pause", () => core.pause()),
		resume: () => change("resume", () => core.resume()),
	};
	const change = (name: string, call: () => Promise<void>) => {
		call().then(refresh, (error: unknown) =>
			log(`The menu bar icon could not ${name} Backyard: ${messageOf(error)}`),
		);
	};
	const hide = () => {
		tray?.destroy();
		tray = undefined;
		shown = undefined;
	};
	const show = (view: MenuBarView) => {
		const current = tray ?? options.createTray(view.icon);
		tray = current;
		applyView(current, view, shown);
		shown = view;
	};
	const update = () => {
		const status = core.status();
		if (status.settings.app.menuBarIcon) {
			show(menuBarView(status, core.jobs(), now(), actions));
		} else {
			hide();
		}
	};
	// Called from core's events, a timer and the window's calls: a failure
	// here is logged, and never reaches core's job loop or the window.
	const refresh = () => {
		if (stopped) return;
		try {
			update();
		} catch (error) {
			log(`The menu bar icon could not be updated: ${messageOf(error)}`);
		}
	};
	const stopEvents = core.onEvent(refresh);
	const timer = setInterval(refresh, MENU_BAR_REFRESH_MS);
	refresh();
	return {
		refresh,
		stop() {
			stopped = true;
			clearInterval(timer);
			stopEvents();
			hide();
		},
	};
}

/**
 * Shows `view` on `tray`, which shows `shown`: only what changed. A new
 * menu only when a line changed: replacing the menu while it is open would
 * leave the open one without its clicks.
 */
function applyView(
	tray: MenuBarTray,
	view: MenuBarView,
	shown: MenuBarView | undefined,
): void {
	if (!shown) {
		tray.setIcon(view.icon);
		tray.setTitle(view.title);
		tray.setToolTip(view.toolTip);
		tray.setMenu(view.items);
		return;
	}
	if (view.icon !== shown.icon) tray.setIcon(view.icon);
	if (view.title !== shown.title) tray.setTitle(view.title);
	if (view.toolTip !== shown.toolTip) tray.setToolTip(view.toolTip);
	if (labelsOf(view.items) !== labelsOf(shown.items)) tray.setMenu(view.items);
}

/** The menu's lines as one string, to tell whether any changed. */
function labelsOf(items: MenuBarItem[]): string {
	return items
		.map((item) =>
			"label" in item
				? `${item.label}${"click" in item ? "" : " (off)"}`
				: "---",
		)
		.join("\n");
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

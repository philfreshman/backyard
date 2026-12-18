import type { CoreEvent, JobList, Status } from "@backyard/core";
import { statusWith } from "@backyard/core/testing";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import {
	keepMenuBar,
	MENU_BAR_REFRESH_MS,
	type MenuBarCore,
	type MenuBarMenuEvents,
	type MenuBarTray,
} from "./keep-menu-bar.ts";
import type { MenuBarIcon, MenuBarItem } from "./menu-bar.ts";

/** Stands in for core: a status a test changes, and its events. */
class FakeCore implements MenuBarCore {
	current: Status;
	jobList: JobList = { running: [], waiting: [] };
	readonly listeners = new Set<(event: CoreEvent) => void>();
	/** The next pause or resume fails with this. */
	failNext: Error | undefined;

	constructor(status: Status) {
		this.current = status;
	}

	status(): Status {
		return this.current;
	}

	jobs(): JobList {
		return this.jobList;
	}

	async pause(): Promise<void> {
		this.#fail();
		this.current = { ...this.current, paused: true };
	}

	async resume(): Promise<void> {
		this.#fail();
		this.current = { ...this.current, paused: false };
	}

	onEvent(listener: (event: CoreEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(event: CoreEvent): void {
		for (const listener of this.listeners) listener(event);
	}

	#fail(): void {
		const error = this.failNext;
		this.failNext = undefined;
		if (error) throw error;
	}
}

/** Stands in for Electron's `Tray`, keeping what it shows. */
class FakeTray implements MenuBarTray {
	icon: MenuBarIcon;
	title = "";
	toolTip = "";
	items: MenuBarItem[] = [];
	destroyed = false;
	iconChanges = 0;

	constructor(icon: MenuBarIcon) {
		this.icon = icon;
	}

	setIcon(icon: MenuBarIcon): void {
		this.icon = icon;
		this.iconChanges += 1;
	}

	setTitle(title: string): void {
		this.title = title;
	}

	setToolTip(toolTip: string): void {
		this.toolTip = toolTip;
	}

	menus = 0;
	#events: MenuBarMenuEvents | undefined;
	/** The menu that is open, with how it tells its opening and closing. */
	#open: { items: MenuBarItem[]; events: MenuBarMenuEvents } | undefined;
	/** Set when the open menu was replaced, which takes away its clicks in Electron. */
	#openLost = false;

	setMenu(items: MenuBarItem[], events: MenuBarMenuEvents): void {
		if (this.#open) this.#openLost = true;
		this.items = items;
		this.#events = events;
		this.menus += 1;
	}

	openMenu(): void {
		if (!this.#events) throw new Error("No menu to open");
		this.#open = { items: this.items, events: this.#events };
		this.#openLost = false;
		this.#events.opened();
	}

	/**
	 * Picks the line of the open menu that starts with `prefix`, as macOS and
	 * Electron do: the menu says it closed first, then the line's click runs,
	 * but only while the menu it belongs to was not replaced. Says whether
	 * the click ran.
	 */
	choose(prefix: string): boolean {
		const open = this.#open;
		if (!open) throw new Error("No menu is open");
		open.events.closed();
		const lost = this.#openLost;
		this.#open = undefined;
		if (lost) return false;
		const item = open.items.find(
			(entry) => "label" in entry && entry.label.startsWith(prefix),
		);
		if (!item || !("click" in item))
			throw new Error(`No item to click: ${prefix}`);
		item.click();
		return true;
	}

	/** Closes the open menu without picking a line. */
	dismiss(): void {
		this.#open?.events.closed();
		this.#open = undefined;
	}

	destroy(): void {
		this.destroyed = true;
	}

	click(label: string): void {
		const item = this.items.find(
			(entry) => "label" in entry && entry.label === label,
		);
		if (!item || !("click" in item))
			throw new Error(`No item to click: ${label}`);
		item.click();
	}
}

function withIcon(on: boolean, changes: Partial<Status> = {}): Status {
	const status = statusWith(changes);
	return {
		...status,
		settings: {
			...status.settings,
			app: { ...status.settings.app, menuBarIcon: on },
		},
	};
}

const online = [
	{
		name: "me/app",
		paused: false,
		dockerAccess: false,
		gate: "online" as const,
	},
];

function keep(status: Status, createTray?: (icon: MenuBarIcon) => FakeTray) {
	const core = new FakeCore(status);
	const trays: FakeTray[] = [];
	const opened: Array<string | undefined> = [];
	const lines: string[] = [];
	let quits = 0;
	const menuBar = keepMenuBar({
		core,
		createTray: (icon) => {
			const tray = createTray ? createTray(icon) : new FakeTray(icon);
			trays.push(tray);
			return tray;
		},
		open: (path) => opened.push(path),
		quit: () => (quits += 1),
		// The fake timers' clock, so a job's time moves on with them.
		now: () => new Date(),
		log: (line) => lines.push(line),
	});
	return { core, trays, opened, lines, menuBar, quits: () => quits };
}

/** A job that has run on the Mac since `since`, with its time in the menu. */
function runningJob(since: Date): JobList["running"][number] {
	return {
		container: "backyard-job-1",
		repo: "me/app",
		since,
		job: {
			id: 1,
			repo: "me/app",
			queuedAt: since,
			name: "e2e",
			runId: 10,
			workflowName: "CI",
			headBranch: "main",
			event: "push",
			headRepository: "me/app",
			runUrl: "https://github.com/me/app/actions/runs/10",
		},
		steps: [],
	};
}

/** Core with a job running, whose time changes the menu every second. */
function keepWithJob() {
	const kept = keep(
		withIcon(true, { repos: online, load: { running: 1, waiting: 0 } }),
	);
	kept.core.jobList = { running: [runningJob(new Date())], waiting: [] };
	kept.menuBar.refresh();
	return kept;
}

beforeEach(() => {
	vi.useFakeTimers({ now: new Date("2026-12-18T10:00:00Z") });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("keepMenuBar", () => {
	test("shows no icon while the setting is off, as by default", () => {
		const { trays, menuBar } = keep(withIcon(false, { repos: online }));

		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS * 3);

		expect(trays).toHaveLength(0);
		menuBar.stop();
	});

	test("shows the icon at once when the setting is on", () => {
		const { trays, menuBar } = keep(withIcon(true, { repos: online }));

		expect(trays).toHaveLength(1);
		expect(trays[0]).toMatchObject({
			icon: "on",
			title: "",
			toolTip: "backyard · ● accepting",
		});
		menuBar.stop();
	});

	test("adds and removes the icon live when the setting changes", () => {
		const { core, trays, menuBar } = keep(withIcon(false, { repos: online }));

		core.current = withIcon(true, { repos: online });
		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS);
		expect(trays).toHaveLength(1);

		core.current = withIcon(false, { repos: online });
		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS);
		expect(trays[0]?.destroyed).toBe(true);

		core.current = withIcon(true, { repos: online });
		menuBar.refresh();
		expect(trays).toHaveLength(2);
		menuBar.stop();
	});

	test("follows core's events at once: a job starts and the title counts it", () => {
		const { core, trays, menuBar } = keep(withIcon(true, { repos: online }));

		core.current = withIcon(true, {
			repos: online,
			load: { running: 1, waiting: 0 },
		});
		core.emit({
			type: "container-started",
			name: "backyard-job-1",
			repo: "me/app",
		});

		expect(trays[0]).toMatchObject({ icon: "on", title: "1" });
		menuBar.stop();
	});

	test("changes the image only when the state's image changes", () => {
		const { core, trays, menuBar } = keep(withIcon(true, { repos: online }));
		const tray = trays[0];
		const before = tray?.iconChanges ?? 0;

		core.current = withIcon(true, {
			repos: online,
			load: { running: 1, waiting: 0 },
		});
		menuBar.refresh();
		expect(tray?.iconChanges).toBe(before);

		core.current = withIcon(true, { repos: online, dockerReady: false });
		menuBar.refresh();
		expect(tray).toMatchObject({ icon: "off", iconChanges: before + 1 });
		menuBar.stop();
	});

	test("pause and resume reach core and show at once", async () => {
		const { trays, menuBar } = keep(withIcon(true, { repos: online }));

		trays[0]?.click("pause backyard");
		await vi.waitFor(() => expect(trays[0]?.icon).toBe("paused"));
		trays[0]?.click("resume backyard");
		await vi.waitFor(() => expect(trays[0]?.icon).toBe("on"));
		menuBar.stop();
	});

	test("a pause core refuses is logged, and the icon stays as it was", async () => {
		const { core, trays, lines, menuBar } = keep(
			withIcon(true, { repos: online }),
		);
		core.failNext = new Error("Backyard is stopping");

		trays[0]?.click("pause backyard");

		await vi.waitFor(() =>
			expect(lines).toEqual([
				"The menu bar icon could not pause Backyard: Backyard is stopping",
			]),
		);
		expect(trays[0]?.icon).toBe("on");
		menuBar.stop();
	});

	test("open and quit go to the window and the one quit path", () => {
		const { trays, opened, quits, menuBar } = keep(
			withIcon(true, { repos: online }),
		);

		trays[0]?.click("open backyard");
		trays[0]?.click("quit · drains queue");

		expect(opened).toEqual([undefined]);
		expect(quits()).toBe(1);
		menuBar.stop();
	});

	test("once stopped, it removes the icon and no event, timer or late answer brings it back", async () => {
		const { core, trays, menuBar } = keep(withIcon(true, { repos: online }));
		trays[0]?.click("pause backyard");

		menuBar.stop();
		core.emit({ type: "docker", ready: false });
		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS * 3);
		await vi.waitFor(() => expect(core.current.paused).toBe(true));
		await Promise.resolve();

		expect(trays).toHaveLength(1);
		expect(trays[0]?.destroyed).toBe(true);
		expect(core.listeners.size).toBe(0);
	});

	test("builds no new menu while no line changed, so an open menu keeps its clicks", () => {
		const { trays, menuBar } = keep(withIcon(true, { repos: online }));

		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS * 3);
		menuBar.refresh();

		expect(trays[0]?.menus).toBe(1);
		menuBar.stop();
	});

	test("keeps an open menu while a job's time changes, so a click in it still works", () => {
		const { trays, opened, menuBar } = keepWithJob();
		const tray = trays[0];
		const menus = tray?.menus;

		tray?.openMenu();
		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS * 5);

		expect(tray?.menus).toBe(menus);
		expect(tray?.choose("▶ app · e2e")).toBe(true);
		expect(opened).toEqual(["/jobs/backyard-job-1"]);
		menuBar.stop();
	});

	test("shows what changed while the menu was open once it has closed, after the click", () => {
		const { trays, opened, menuBar } = keepWithJob();
		const tray = trays[0];
		tray?.openMenu();
		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS * 5);

		expect(tray?.choose("▶ app · e2e")).toBe(true);
		vi.advanceTimersByTime(0);

		expect(opened).toEqual(["/jobs/backyard-job-1"]);
		expect(tray?.items).toContainEqual(
			expect.objectContaining({ label: expect.stringMatching(/00:10$/) }),
		);
		menuBar.stop();
	});

	test("goes on building new menus after one was closed without a click", () => {
		const { trays, menuBar } = keepWithJob();
		const tray = trays[0];
		tray?.openMenu();
		tray?.dismiss();
		const menus = tray?.menus ?? 0;

		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS);

		expect(tray?.menus).toBe(menus + 1);
		menuBar.stop();
	});

	test("a menu open when the icon goes does not hold back the next icon's menu", () => {
		const { core, trays, menuBar } = keepWithJob();
		trays[0]?.openMenu();

		core.current = withIcon(false, { repos: online });
		menuBar.refresh();
		core.current = withIcon(true, {
			repos: online,
			load: { running: 1, waiting: 0 },
		});
		menuBar.refresh();
		const menus = trays[1]?.menus ?? 0;
		vi.advanceTimersByTime(MENU_BAR_REFRESH_MS);

		expect(trays[1]?.menus).toBe(menus + 1);
		menuBar.stop();
	});

	test("a tray that fails is logged and never reaches core's events", () => {
		const { core, lines, menuBar } = keep(
			withIcon(false, { repos: online }),
			() => {
				throw new Error("no menu bar");
			},
		);
		core.current = withIcon(true, { repos: online });

		expect(() => core.emit({ type: "docker", ready: true })).not.toThrow();
		expect(() => vi.advanceTimersByTime(MENU_BAR_REFRESH_MS)).not.toThrow();
		expect(lines[0]).toBe(
			"The menu bar icon could not be updated: no menu bar",
		);
		menuBar.stop();
	});
});

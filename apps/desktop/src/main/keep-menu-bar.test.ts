import type { CoreEvent, JobList, Status } from "@backyard/core";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vite-plus/test";
import { statusWith } from "../renderer/src/fake-api.ts";
import {
	keepMenuBar,
	MENU_BAR_REFRESH_MS,
	type MenuBarCore,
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

	setMenu(items: MenuBarItem[]): void {
		this.items = items;
		this.menus += 1;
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
		now: () => new Date("2026-12-18T10:00:00Z"),
		log: (line) => lines.push(line),
	});
	return { core, trays, opened, lines, menuBar, quits: () => quits };
}

beforeEach(() => {
	vi.useFakeTimers();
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

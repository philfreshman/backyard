import type { JobList, Status } from "@backyard/core";
import { statusWith } from "@backyard/core/testing";
import { describe, expect, test } from "vite-plus/test";
import { drawIcon } from "./menu-bar-icon.ts";
import {
	type MenuBarActions,
	type MenuBarItem,
	menuBarState,
	menuBarTitle,
	menuBarView,
} from "./menu-bar.ts";

type Repo = Status["repos"][number];

function repo(name: string, changes: Partial<Repo> = {}): Repo {
	return {
		name,
		paused: false,
		dockerAccess: false,
		gate: "online",
		...changes,
	};
}

const NOW = new Date("2026-12-18T10:00:00Z");

function ago(seconds: number): Date {
	return new Date(NOW.getTime() - seconds * 1000);
}

function waitingJob(
	id: number,
	repoName: string,
	name: string,
	queuedAt: Date,
) {
	return {
		id,
		repo: repoName,
		queuedAt,
		name,
		runId: id * 10,
		workflowName: "CI",
		headBranch: "main",
		event: "push",
		headRepository: repoName,
		runUrl: `https://github.com/${repoName}/actions/runs/${id * 10}`,
	};
}

const noJobs: JobList = { running: [], waiting: [] };

/** Keeps each action asked for, with its arguments. */
function actions() {
	const calls = {
		open: [] as Array<[string?]>,
		pause: 0,
		resume: 0,
		quit: 0,
	};
	const recorded: MenuBarActions = {
		open: (...args: [string?]) => void calls.open.push(args),
		pause: () => void (calls.pause += 1),
		resume: () => void (calls.resume += 1),
		quit: () => void (calls.quit += 1),
	};
	return Object.assign(recorded, { calls });
}

function labels(items: MenuBarItem[]): string[] {
	return items.map((item) => ("label" in item ? item.label : "---"));
}

function click(items: MenuBarItem[], label: string): void {
	const item = items.find((entry) => "label" in entry && entry.label === label);
	if (!item || !("click" in item))
		throw new Error(`No item to click: ${label}`);
	item.click();
}

describe("menuBarState", () => {
	const online = [repo("me/app")];

	test.each<[string, Partial<Status>, ReturnType<typeof menuBarState>]>([
		["idle with a gate online", { repos: online }, { state: "idle" }],
		[
			"running while a job runs",
			{ repos: online, load: { running: 2, waiting: 1 } },
			{ state: "running" },
		],
		[
			"running while the Mac is full and its gates are offline",
			{
				repos: [repo("me/app", { gate: "offline" })],
				load: { running: 3, waiting: 0 },
			},
			{ state: "running" },
		],
		[
			"paused, also while jobs still run",
			{ repos: online, paused: true, load: { running: 1, waiting: 0 } },
			{ state: "paused" },
		],
		[
			"offline while core starts",
			{ repos: online, state: "starting" },
			{ state: "offline", reason: "starting" },
		],
		[
			"offline while core stops for a quit",
			{ repos: online, state: "stopping" },
			{ state: "offline", reason: "stopping" },
		],
		[
			"offline while Docker is not ready",
			{ repos: online, dockerReady: false },
			{ state: "offline", reason: "docker is not ready" },
		],
		["offline with no repo", {}, { state: "offline", reason: "no repo" }],
		[
			"offline with every repo paused",
			{ repos: [repo("me/app", { paused: true, gate: "offline" })] },
			{ state: "offline", reason: "every repo is paused" },
		],
		[
			"offline with no gate online",
			{ repos: [repo("me/app", { gate: "starting" })] },
			{ state: "offline", reason: "no gate online" },
		],
		[
			"error when core could not start",
			{ state: "failed", error: "Docker is not installed" },
			{ state: "error", reason: "Docker is not installed" },
		],
		[
			"error when a gate failed, also while jobs run",
			{
				repos: [repo("me/app"), repo("me/web", { gate: "error" })],
				load: { running: 1, waiting: 0 },
			},
			{ state: "error", reason: "gate of me/web" },
		],
		[
			"not error for the gate of a paused repo",
			{
				repos: [
					repo("me/app"),
					repo("me/web", { paused: true, gate: "error" }),
				],
			},
			{ state: "idle" },
		],
	])("%s", (_name, changes, expected) => {
		expect(menuBarState(statusWith(changes))).toEqual(expected);
	});
});

describe("menuBarTitle", () => {
	test.each([
		["icon", 2, 1, ""],
		["running", 0, 0, ""],
		["running", 0, 3, ""],
		["running", 2, 1, "2"],
		["running-waiting", 0, 0, ""],
		["running-waiting", 2, 1, "2/1"],
		["running-waiting", 0, 3, "0/3"],
	] as const)(
		"%s with %i running and %i waiting: %j",
		(shows, running, waiting, title) => {
			expect(menuBarTitle(shows, { running, waiting })).toBe(title);
		},
	);
});

describe("menuBarView", () => {
	test("idle: the filled icon, no title and a menu without jobs", () => {
		const view = menuBarView(
			statusWith({ repos: [repo("me/app")] }),
			noJobs,
			NOW,
			actions(),
		);

		expect(view).toMatchObject({
			state: "idle",
			icon: "on",
			title: "",
			toolTip: "backyard · ● accepting",
		});
		expect(labels(view.items)).toEqual([
			"backyard · ● accepting",
			"running 0/3 · waiting 0 · offline mode",
			"---",
			"open backyard",
			"pause backyard",
			"quit · drains queue",
		]);
	});

	test("lists the running jobs, a starting runner and the waiting jobs, each with how long", () => {
		const status = statusWith({
			repos: [repo("me/fundo"), repo("me/diffpack"), repo("me/nightbar")],
			load: { running: 2, waiting: 1 },
			settings: {
				...statusWith().settings,
				capacity: { maxParallelJobs: 3, whenFull: "queue", maxTotalJobs: 6 },
			},
		});
		const jobs: JobList = {
			running: [
				{
					container: "backyard-job-1",
					repo: "me/fundo",
					since: ago(161),
					job: waitingJob(1, "me/fundo", "e2e", ago(170)),
					steps: [],
				},
				{
					container: "backyard-job-2",
					repo: "me/diffpack",
					since: ago(3),
					steps: [],
				},
			],
			waiting: [waitingJob(3, "me/nightbar", "unit", ago(3725))],
		};

		const view = menuBarView(status, jobs, NOW, actions());

		expect(view).toMatchObject({ state: "running", icon: "on", title: "2" });
		expect(labels(view.items)).toEqual([
			"backyard · ▶ running",
			"running 2/3 · waiting 1 · queue mode",
			"---",
			"▶ fundo · e2e   02:41",
			"◷ diffpack · starting   00:03",
			"◷ nightbar · unit   waiting 1:02:05",
			"---",
			"open backyard",
			"pause backyard",
			"quit · drains queue",
		]);
	});

	test("a running job opens its job detail, a waiting one the Jobs screen, and open backyard the window as it is", () => {
		const jobs: JobList = {
			running: [
				{
					container: "backyard-job-1",
					repo: "me/fundo",
					since: ago(10),
					job: waitingJob(1, "me/fundo", "e2e", ago(20)),
					steps: [],
				},
			],
			waiting: [waitingJob(3, "me/nightbar", "unit", ago(5))],
		};
		const act = actions();
		const { items } = menuBarView(
			statusWith({ load: { running: 1, waiting: 1 } }),
			jobs,
			NOW,
			act,
		);

		click(items, "▶ fundo · e2e   00:10");
		click(items, "◷ nightbar · unit   waiting 00:05");
		click(items, "open backyard");

		expect(act.calls.open).toEqual([["/jobs/backyard-job-1"], ["/"], []]);
	});

	test("lists at most 8 running and 8 waiting jobs, then how many more", () => {
		const jobs: JobList = {
			running: Array.from({ length: 9 }, (_, index) => ({
				container: `backyard-job-${index}`,
				repo: "me/app",
				since: ago(1),
				steps: [],
			})),
			waiting: Array.from({ length: 10 }, (_, index) =>
				waitingJob(index + 1, "me/app", `job ${index}`, ago(1)),
			),
		};
		const act = actions();

		const { items } = menuBarView(statusWith(), jobs, NOW, act);

		const jobLabels = labels(items).filter((label) => /^[▶◷…]/.test(label));
		expect(jobLabels).toHaveLength(17);
		expect(jobLabels.at(-1)).toBe("… 3 more");
		click(items, "… 3 more");
		expect(act.calls.open).toEqual([["/"]]);
	});

	test("cuts a long job name, so the menu keeps its width", () => {
		const jobs: JobList = {
			running: [],
			waiting: [waitingJob(1, "me/app", "x".repeat(200), ago(1))],
		};

		const { items } = menuBarView(statusWith(), jobs, NOW, actions());

		const label = labels(items).find((entry) => entry.startsWith("◷"));
		expect(label).toMatch(/^◷ app · x+…   waiting 00:01$/);
		expect(label?.length).toBe(56);
	});

	test("cuts a long error in the menu, and keeps all of it in the tooltip", () => {
		const error = `cannot create ${"/very/long/path".repeat(10)}`;

		const view = menuBarView(
			statusWith({ state: "failed", error }),
			noJobs,
			NOW,
			actions(),
		);

		const headline = labels(view.items)[0];
		expect(headline).toMatch(/^backyard · ✕ error: cannot create \/very.*…$/);
		expect(headline?.length).toBe(56);
		expect(view.toolTip).toBe(`backyard · ✕ error: ${error}`);
	});

	test("counts an emoji as one character and never cuts one in half", () => {
		const jobs: JobList = {
			running: [],
			waiting: [waitingJob(1, "me/app", "👍🏽".repeat(100), ago(1))],
		};

		const { items } = menuBarView(statusWith(), jobs, NOW, actions());

		const label = labels(items).find((entry) => entry.startsWith("◷")) ?? "";
		expect(label).toMatch(/^◷ app · (?:👍🏽)+…   waiting 00:01$/u);
		const segmenter = new Intl.Segmenter(undefined, {
			granularity: "grapheme",
		});
		expect(Array.from(segmenter.segment(label))).toHaveLength(56);
	});

	test("pause and resume reach core; pause only while core runs", () => {
		const act = actions();
		const running = menuBarView(statusWith(), noJobs, NOW, act);
		const paused = menuBarView(statusWith({ paused: true }), noJobs, NOW, act);
		const starting = menuBarView(
			statusWith({ state: "starting" }),
			noJobs,
			NOW,
			act,
		);

		click(running.items, "pause backyard");
		click(paused.items, "resume backyard");

		expect(act.calls.pause).toBe(1);
		expect(act.calls.resume).toBe(1);
		expect(paused).toMatchObject({
			state: "paused",
			icon: "paused",
			toolTip: "backyard · ‖ paused",
		});
		expect(starting.items).toContainEqual({
			label: "pause backyard",
			enabled: false,
		});
	});

	test("offline and error show the hollow icon and why", () => {
		const offline = menuBarView(
			statusWith({ dockerReady: false, repos: [repo("me/app")] }),
			noJobs,
			NOW,
			actions(),
		);
		const error = menuBarView(
			statusWith({ state: "failed", error: "no runner" }),
			noJobs,
			NOW,
			actions(),
		);

		expect(offline).toMatchObject({
			icon: "off",
			toolTip: "backyard · ✕ offline: docker is not ready",
		});
		expect(error).toMatchObject({
			icon: "off",
			toolTip: "backyard · ✕ error: no runner",
		});
	});

	test("quit goes the one quit path, and says it drains the queue only with drain on quit", () => {
		const act = actions();
		const drainOff = statusWith({
			settings: {
				...statusWith().settings,
				app: { ...statusWith().settings.app, drainOnQuit: false },
			},
		});

		const { items } = menuBarView(drainOff, noJobs, NOW, act);
		click(items, "quit");

		expect(labels(items)).not.toContain("quit · drains queue");
		expect(act.calls.quit).toBe(1);
	});

	test("the title follows the setting", () => {
		const status = statusWith({
			load: { running: 2, waiting: 1 },
			settings: {
				...statusWith().settings,
				app: { ...statusWith().settings.app, menuBarShows: "running-waiting" },
			},
		});

		expect(menuBarView(status, noJobs, NOW, actions()).title).toBe("2/1");
	});
});

describe("drawIcon", () => {
	/** The image as rows of `#` (inked fully) and `.`, for 18 × 16 points at 2x. */
	function picture(icon: Parameters<typeof drawIcon>[0]): string[] {
		const { pixels, width, height } = drawIcon(icon);
		return Array.from({ length: height }, (_, y) =>
			Array.from({ length: width }, (_, x) =>
				pixels[(y * width + x) * 4 + 3] === 255 ? "#" : ".",
			).join(""),
		);
	}

	/** The alpha of each pixel, row after row. */
	function alphas(icon: Parameters<typeof drawIcon>[0]): number[][] {
		const { pixels, width, height } = drawIcon(icon);
		const alpha = Array.from(pixels.filter((_, index) => index % 4 === 3));
		return Array.from({ length: height }, (_, y) =>
			alpha.slice(y * width, (y + 1) * width),
		);
	}

	/** Where the bar sits, in pixels from the left. */
	const bar = { left: 22, right: 34 };

	test("draws 36 × 32 pixels at 2x, black with alpha only, as a template image wants", () => {
		const { pixels, width, height, scaleFactor } = drawIcon("on");

		expect({ width, height, scaleFactor, bytes: pixels.length }).toEqual({
			width: 36,
			height: 32,
			scaleFactor: 2,
			bytes: 36 * 32 * 4,
		});
		const colour = pixels.filter((_, index) => index % 4 !== 3);
		expect(colour.every((value) => value === 0)).toBe(true);
	});

	test("on is a filled bar, paused has a ‖ cut in it, off is hollow", () => {
		const middle = 16;
		const barOf = (icon: Parameters<typeof drawIcon>[0], row: number) =>
			picture(icon)
				.at(row)
				?.slice(bar.left - 1, bar.right + 1);

		expect(barOf("on", middle)).toBe(`.${"#".repeat(12)}.`);
		expect(barOf("paused", middle)).toBe(".###..##..###.");
		expect(barOf("off", middle)).toBe(".###......###.");
		expect(barOf("off", 4)).toBe(`.${"#".repeat(12)}.`);
		expect(barOf("on", 3)).toBe(".".repeat(14));
	});

	test("draws the prompt's chevron before the bar", () => {
		const image = alphas("on");
		/** The chevron's inked columns in `row`, left of the bar. */
		const inked = (row: number) =>
			(image.at(row) ?? []).flatMap((alpha, x) =>
				alpha >= 128 && x < bar.left ? [x] : [],
			);
		/** Where the empty columns between the chevron and the bar start. */
		const gapStart = 18;

		// The arms start at the left near the top and the bottom...
		expect(Math.min(...inked(6))).toBeLessThan(4);
		expect(Math.max(...inked(6))).toBeLessThan(10);
		// ...and meet at the tip, in the middle row, before the bar.
		expect(Math.max(...inked(16))).toBeGreaterThan(14);
		// A chevron points right, so it is the same upside down.
		const chevronRows = image.map((row) => row.slice(0, bar.left));
		expect(chevronRows).toEqual(chevronRows.toReversed());
		// A gap between the chevron and the bar.
		for (const row of image) {
			expect(row.slice(gapStart, bar.left).every((alpha) => alpha === 0)).toBe(
				true,
			);
		}
	});

	test("centres the mark, as macOS centres the image in its slot", () => {
		const columns = alphas("on")[0]?.map((_, x) =>
			alphas("on").some((row) => (row[x] ?? 0) > 0),
		);
		const first = columns?.indexOf(true) ?? -1;
		const last = columns?.lastIndexOf(true) ?? -1;
		const marginLeft = first;
		const marginRight = (columns?.length ?? 0) - 1 - last;

		expect(first).toBeGreaterThanOrEqual(0);
		expect(Math.abs(marginLeft - marginRight)).toBeLessThanOrEqual(1);
	});

	test("smooths the chevron's slanted edges but keeps the bar's edges sharp", () => {
		for (const icon of ["on", "paused", "off"] as const) {
			const image = alphas(icon);
			const chevron = image.flatMap((row) => row.slice(0, bar.left));
			const barPixels = image.flatMap((row) => row.slice(bar.left));

			expect(chevron.some((alpha) => alpha > 0 && alpha < 255)).toBe(true);
			expect(barPixels.every((alpha) => alpha === 0 || alpha === 255)).toBe(
				true,
			);
		}
	});

	test("the chevron is the same whatever state the bar shows", () => {
		const chevron = (icon: Parameters<typeof drawIcon>[0]) =>
			alphas(icon).map((row) => row.slice(0, bar.left));

		expect(chevron("paused")).toEqual(chevron("on"));
		expect(chevron("off")).toEqual(chevron("on"));
	});
});

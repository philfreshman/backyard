import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import {
	completedStep,
	finished,
	job,
	NOW,
	onlyRunning,
	onlyWaiting,
	queuedStep,
	running,
	runningStep,
} from "./jobs-data.ts";

test.beforeEach(async ({ page }) => {
	await page.clock.setFixedTime(NOW);
});

test("lists the jobs waiting for the Mac, with how long they wait", async ({
	page,
	core,
}) => {
	await core.open("/", { jobs: onlyWaiting(job(1, "test")) });

	await expect(firstRow(page, "waiting")).toHaveText([
		"◷ 1",
		"me/app",
		"CI › test",
		"feat/invoices",
		"02:41",
	]);
});

test("lists the jobs running on the Mac, with their current step and how long they run", async ({
	page,
	core,
}) => {
	const steps = [
		completedStep(1, "Set up job", "10:00:05", "10:00:07"),
		runningStep(2, "Run tests", "10:00:07"),
		queuedStep(3, "Complete job"),
	];
	await core.open("/", {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test", steps })),
	});

	await expect(firstRow(page, "running")).toHaveText([
		"▶ running",
		"me/app",
		"CI › test",
		"feat/invoices",
		"Run tests",
		"02:41",
		"logs →",
	]);
});

test("lists a container still waiting for its job as starting", async ({
	page,
	core,
}) => {
	await core.open("/", { jobs: onlyRunning(running(1, "10:02:30")) });

	await expect(firstRow(page, "running")).toHaveText([
		"◷ starting",
		"me/app",
		"",
		"",
		"",
		"00:11",
		"logs →",
	]);
});

test("a job moves from waiting to running to done", async ({ page, core }) => {
	await core.open("/", { jobs: onlyWaiting(job(1, "test")) });
	const waiting = page.getByRole("region", { name: "waiting" });
	const runningJobs = page.getByRole("region", { name: "running" });
	const recent = page.getByRole("region", { name: "recent" });
	await expect(waiting).toContainText("CI › test");

	await core.set({
		jobs: onlyRunning(
			running(1, "10:01:00", {
				name: "test",
				steps: [runningStep(1, "Set up job", "10:01:05")],
			}),
		),
	});
	await core.emit({
		type: "container-started",
		name: "backyard-me-app-1",
		repo: "me/app",
	});
	// Well before the window asks again on its own, after 2 s.
	await expect(runningJobs).toContainText("CI › test", { timeout: 1000 });
	await expect(waiting).not.toContainText("CI › test");

	const done = finished(1, "test", "passed", 72_000);
	await core.set({
		jobs: onlyRunning(),
		history: [done],
	});
	await core.emit({ type: "job-finished", entry: done });
	await expect(runningJobs).not.toContainText("CI › test", { timeout: 1000 });
	await expect(recent.getByRole("listitem")).toHaveText([
		"✓ me/app · CI › test · mac · 01:12",
	]);
});

test("shows the capacity at a glance: what runs and waits against the limits", async ({
	page,
	core,
}) => {
	await core.open("/", {
		status: {
			load: { running: 2, waiting: 1 },
			settings: {
				capacity: { maxParallelJobs: 3, whenFull: "queue", maxTotalJobs: 6 },
				app: {
					keepAwake: true,
					drainOnQuit: true,
					menuBarIcon: false,
					menuBarShows: "running",
				},
				github: { pollSeconds: 2 },
				logs: {
					keepDays: 30,
					maxCopyMegabytes: 100,
					maxJobFolderMegabytes: 1024,
				},
			},
		},
	});

	const capacity = page.getByRole("region", { name: "capacity" });
	await expect(capacity.getByRole("group")).toHaveText([
		"RUNNING2/3",
		"WAITING1/3",
		"WHEN FULLqueuemax total 6 · then offline",
	]);
});

test("in offline mode, shows the jobs that wait without a limit of their own", async ({
	page,
	core,
}) => {
	await core.open("/", { status: { load: { running: 3, waiting: 2 } } });

	const capacity = page.getByRole("region", { name: "capacity" });
	await expect(capacity.getByRole("group")).toHaveText([
		"RUNNING3/3",
		"WAITING2",
		"WHEN FULLofflinegates go offline at 3",
	]);
});

test("logs core's events as they come, newest first", async ({
	page,
	core,
}) => {
	await core.open("/");
	const events = page.getByRole("region", { name: "events" });
	// The window keeps the events that come once it has started.
	await expect(events).toBeVisible();

	await core.emit({ type: "docker", ready: true });
	await core.emit({ type: "gate", repo: "me/app", state: "online" });
	await core.emit({
		type: "container-started",
		name: "backyard-me-app-1",
		repo: "me/app",
	});
	await core.emit({
		type: "job-finished",
		entry: finished(1, "test", "failed", 1000),
	});
	await core.emit({ type: "gate", repo: "me/app", state: "offline" });
	await core.emit({ type: "error", message: "GitHub did not answer" });

	await expect(events.getByRole("listitem")).toHaveText([
		"10:02:41 GitHub did not answer",
		"10:02:41 gate offline · me/app",
		"10:02:41 job failed · me/app · CI › test",
		"10:02:41 container started · me/app",
		"10:02:41 gate online · me/app",
		"10:02:41 docker ready",
	]);
});

/** The cells of the first row under the heading of a table's section. */
function firstRow(page: Page, section: string) {
	return page
		.getByRole("region", { name: section })
		.getByRole("row")
		.nth(1)
		.getByRole("cell");
}

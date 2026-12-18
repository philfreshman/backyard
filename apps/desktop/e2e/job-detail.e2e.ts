import { expect, test } from "./fixtures.ts";
import {
	completedStep,
	finished,
	logOf,
	numberedLines,
	NOW,
	onlyRunning,
	queuedStep,
	running,
	runningStep,
} from "./jobs-data.ts";

const CONTAINER = "backyard-me-app-1";

/** `--color-failed` in base.css, as the browser reports it. */
const FAILED_RED = "rgb(255, 107, 107)";

test.beforeEach(async ({ page }) => {
	await page.clock.setFixedTime(NOW);
});

test("a running job's row opens its detail: what the job is, where and since when", async ({
	page,
	core,
}) => {
	await core.open("/", {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
	});

	await page.getByRole("link", { name: "logs →" }).click();

	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"me/app · CI › test",
	);
	await expect(page.getByRole("main")).toContainText(
		"branch feat/invoicescontainer backyard-me-app-1started 10:00:00",
	);
	await expect(page.getByRole("status")).toHaveText("▶ running 02:41");
});

test("lists the job's steps, each with how long it took or runs", async ({
	page,
	core,
}) => {
	const steps = [
		completedStep(1, "Set up job", "10:00:05", "10:00:07"),
		completedStep(2, "Lint", "10:00:07", "10:00:10", "failure"),
		completedStep(3, "Deploy", "10:00:10", "10:00:10", "skipped"),
		runningStep(4, "Run tests", "10:00:10"),
		queuedStep(5, "Complete job"),
	];
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test", steps })),
	});

	const list = page.getByRole("list", { name: "steps" });
	await expect(list.getByRole("listitem")).toHaveText([
		"✓ Set up job00:02",
		"✕ Lint00:03",
		"– Deploy",
		"▶ Run tests02:31",
		"· Complete job",
	]);
});

test("shows the job's log, each line numbered, without the runner's times and codes", async ({
	page,
	core,
}) => {
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
		logs: {
			[CONTAINER]: logOf([
				"##[group]Run bun test",
				"\u001b[32m✓\u001b[0m adds two numbers",
			]),
		},
	});

	const lines = page.getByRole("list", { name: "log" });
	await expect(lines.getByRole("listitem")).toHaveText([
		"1##[group]Run bun test",
		"2✓ adds two numbers",
	]);
});

test("follows the log as new lines come, and stops following when you scroll up", async ({
	page,
	core,
}) => {
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
		logs: { [CONTAINER]: logOf(numberedLines(200)) },
	});
	const log = page.getByRole("list", { name: "log" });
	const follow = page.getByRole("checkbox", { name: "follow" });
	await expect(log.getByText("line 200", { exact: true })).toBeInViewport();
	await expect(follow).toBeChecked();

	core.writeLog(CONTAINER, logOf(numberedLines(210)));
	await expect(log.getByText("line 210", { exact: true })).toBeInViewport();

	await log.hover();
	await page.mouse.wheel(0, -1000);
	await expect(follow).not.toBeChecked();
	core.writeLog(CONTAINER, logOf(numberedLines(220)));
	// The window has read the new lines, and stays where it was.
	await expect(log.getByRole("listitem").first()).toHaveAttribute(
		"aria-setsize",
		"220",
	);
	await expect(log.getByText("line 220", { exact: true })).not.toBeInViewport();
});

test("says when the log cannot be read, until core answers again", async ({
	page,
	core,
}) => {
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
		logs: { [CONTAINER]: logOf(["all 48 passed"]) },
	});
	await expect(page.getByRole("list", { name: "log" })).toContainText(
		"all 48 passed",
	);
	const failure = page.getByText("Could not read the log");

	core.setAnswering(false);
	await expect(failure).toBeVisible();

	core.setAnswering(true);
	await expect(failure).toBeHidden();
});

test("search finds a line in a 50 000-line log and shows it", async ({
	page,
	core,
}) => {
	const lines = numberedLines(50_000);
	lines[41_233] = "error: the needle in the haystack";
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
		logs: { [CONTAINER]: logOf(lines) },
	});
	const log = page.getByRole("list", { name: "log" });
	await expect(log.getByRole("listitem").first()).toHaveAttribute(
		"aria-setsize",
		"50000",
	);

	await page.getByRole("searchbox", { name: "search log" }).fill("NEEDLE");

	const found = log.getByRole("listitem").filter({ hasText: "needle" });
	await expect(found).toBeInViewport();
	await expect(found).toHaveText("41234error: the needle in the haystack");
	await expect(page.getByText("1/1", { exact: true })).toBeVisible();
});

test("wraps long lines when you ask, and copies the log as it shows", async ({
	page,
	context,
	core,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const long = `error: ${"x".repeat(400)}`;
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
		logs: { [CONTAINER]: logOf(["\u001b[1mfirst\u001b[0m", long]) },
	});
	const line = page.getByRole("listitem").filter({ hasText: "error:" });
	const oneRow = (await line.boundingBox())?.height ?? 0;

	await page.getByRole("checkbox", { name: "wrap" }).check();
	await expect
		.poll(async () => (await line.boundingBox())?.height)
		.toBeGreaterThan(oneRow * 2);

	await page.getByRole("button", { name: "copy" }).click();
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toBe(`first\n${long}`);
});

test("says so when the clipboard refuses the copy", async ({ page, core }) => {
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
		logs: { [CONTAINER]: logOf(["first"]) },
	});
	await expect(page.getByRole("listitem")).toContainText(["first"]);
	await page.evaluate(() => {
		navigator.clipboard.writeText = () =>
			Promise.reject(
				new DOMException("Write permission denied.", "NotAllowedError"),
			);
	});

	await page.getByRole("button", { name: "copy" }).click();

	await expect(page.getByRole("alert")).toHaveText(
		"! could not copy: Write permission denied.",
	);
});

test("opens the job on GitHub", async ({ page, core }) => {
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
	});

	await expect(
		page.getByRole("link", { name: "open on github ↗" }),
	).toHaveAttribute("href", "https://github.com/me/app/actions/runs/101/job/1");
});

test("cancels the job's run once you confirm it", async ({ page, core }) => {
	await core.open(`/jobs/${CONTAINER}`, {
		repos: [{ name: "me/app", paused: false, dockerAccess: false }],
		jobs: onlyRunning(running(1, "10:00:00", { name: "test" })),
	});
	const cancel = page.getByRole("button", { name: "cancel run" });
	await expect(cancel).toHaveCSS("color", FAILED_RED);

	await cancel.click();
	const confirm = page.getByRole("alertdialog", { name: "Cancel the run?" });
	await expect(confirm).toContainText("every job of CI");
	await expect(confirm.getByRole("button", { name: "cancel run" })).toHaveCSS(
		"color",
		FAILED_RED,
	);
	await confirm.getByRole("button", { name: "keep running" }).click();
	await expect(confirm).toBeHidden();
	expect(core.sent("cancel-run")).toEqual([]);

	await cancel.click();
	await confirm.getByRole("button", { name: "cancel run" }).click();
	await expect(confirm).toBeHidden();
	expect(core.sent("cancel-run")).toEqual([
		{ type: "cancel-run", repo: "me/app", runId: 101 },
	]);
});

test("shows how the job ended once it is done, and keeps its steps and log", async ({
	page,
	core,
}) => {
	await core.open(`/jobs/${CONTAINER}`, {
		jobs: onlyRunning(
			running(1, "10:00:00", {
				name: "test",
				steps: [completedStep(1, "Set up job", "10:00:05", "10:00:07")],
			}),
		),
		logs: { [CONTAINER]: logOf(["all 48 passed"]) },
	});
	await expect(page.getByRole("status")).toHaveText("▶ running 02:41");

	const done = {
		...finished(1, "test", "failed", 72_000),
		logPath: `/data/logs/${CONTAINER}.log`,
	};
	core.setJobs({ running: [], waiting: [] });
	core.addHistory(done);
	core.emit({ type: "job-finished", entry: done });

	await expect(page.getByRole("status")).toHaveText("✕ failed 01:12");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"me/app · CI › test",
	);
	await expect(page.getByRole("list", { name: "steps" })).toContainText(
		"Set up job",
	);
	await expect(page.getByRole("list", { name: "log" })).toContainText(
		"all 48 passed",
	);
	await expect(page.getByRole("button", { name: "cancel run" })).toBeHidden();
	await expect(
		page.getByRole("link", { name: "open on github ↗" }),
	).toBeVisible();
});

test("opened after its job ended, shows the job and how it ended from the history", async ({
	page,
	core,
}) => {
	const done = {
		...finished(1, "test", "passed", 95_000),
		logPath: `/data/logs/${CONTAINER}.log`,
	};
	await core.open(`/jobs/${CONTAINER}`, {
		history: [done],
		logs: { [CONTAINER]: logOf(["all 48 passed"]) },
	});

	await expect(page.getByRole("status")).toHaveText("✓ passed 01:35");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"me/app · CI › test",
	);
	await expect(page.getByRole("main")).toContainText("branch feat/invoices");
	await expect(
		page.getByRole("link", { name: "open on github ↗" }),
	).toHaveAttribute("href", "https://github.com/me/app/actions/runs/101/job/1");
	await expect(page.getByRole("button", { name: "cancel run" })).toBeHidden();
	await expect(page.getByRole("list", { name: "log" })).toContainText(
		"all 48 passed",
	);
});

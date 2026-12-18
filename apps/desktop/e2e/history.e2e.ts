import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { finished } from "./jobs-data.ts";

test("lists the finished jobs, newest first, with where they ran, how long they waited and ran, and links", async ({
	page,
	core,
}) => {
	const onMac = {
		...finished(1, "test", "passed", 72_000),
		finishedAt: new Date("2026-12-11T09:58:00Z"),
		logPath: "/data/logs/backyard-me-app-1.log",
	};
	const forkPr = {
		...finished(2, "lint", "cancelled", 0),
		finishedAt: new Date("2026-12-11T10:01:00Z"),
		branch: "patch-1",
		place: "github" as const,
		githubReason: "fork-pr" as const,
		waitedMs: 4000,
	};
	await core.open("/history", { history: [forkPr, onMac] });

	await expect(rows(page)).toHaveCount(2);
	await expect(rows(page).nth(0).getByRole("cell")).toHaveText([
		"11 Dec, 10:01",
		"⊘ cancelled",
		"me/app",
		"CI › lint",
		"patch-1",
		"github · fork PR",
		"00:04",
		"00:00",
		"github ↗",
	]);
	await expect(rows(page).nth(1).getByRole("cell")).toHaveText([
		"11 Dec, 09:58",
		"✓ passed",
		"me/app",
		"CI › test",
		"feat/invoices",
		"mac",
		"01:00",
		"01:12",
		"logs → github ↗",
	]);
	const macRow = rows(page).nth(1);
	await expect(macRow.getByRole("link", { name: "github ↗" })).toHaveAttribute(
		"href",
		"https://github.com/me/app/actions/runs/101/job/1",
	);

	await macRow.getByRole("link", { name: "logs →" }).click();

	await expect(page.getByRole("main")).toContainText(
		"container backyard-me-app-1",
	);
});

test("says why each job ran on GitHub", async ({ page, core }) => {
	const onGitHub = (reason: "mac-full" | "mac-offline" | "drained") => ({
		place: "github" as const,
		githubReason: reason,
	});
	await core.open("/history", {
		history: [
			{ ...finished(3, "e2e", "passed", 30_000), ...onGitHub("mac-full") },
			{ ...finished(2, "lint", "passed", 20_000), ...onGitHub("mac-offline") },
			{ ...finished(1, "test", "cancelled", 0), ...onGitHub("drained") },
		],
	});

	await expect(rows(page).getByRole("cell", { name: /^github · / })).toHaveText(
		["github · mac full", "github · mac offline", "github · drained on quit"],
	);
});

test("filters the jobs by result", async ({ page, core }) => {
	await core.open("/history", {
		history: [
			finished(3, "e2e", "failed", 30_000),
			finished(2, "lint", "passed", 20_000),
			finished(1, "test", "failed", 10_000),
		],
	});
	await expect(rows(page)).toHaveCount(3);

	await choose(page, "result", "failed");

	await expect(jobNames(page)).toHaveText(["CI › e2e", "CI › test"]);
});

test("filters the jobs by where they ran", async ({ page, core }) => {
	const onGitHub = {
		place: "github" as const,
		githubReason: "fork-pr" as const,
	};
	await core.open("/history", {
		history: [
			{ ...finished(3, "e2e", "cancelled", 0), ...onGitHub },
			finished(2, "lint", "passed", 20_000),
			{ ...finished(1, "test", "cancelled", 0), ...onGitHub },
		],
	});
	await expect(rows(page)).toHaveCount(3);

	await choose(page, "ran on", "github");

	await expect(jobNames(page)).toHaveText(["CI › e2e", "CI › test"]);
});

test("filters the jobs by repo, among the repos the history holds, and with other filters", async ({
	page,
	core,
}) => {
	const ofSite = { repo: "me/site" };
	await core.open("/history", {
		history: [
			{ ...finished(4, "e2e", "failed", 30_000), ...ofSite },
			finished(3, "lint", "failed", 20_000),
			{ ...finished(2, "lint", "passed", 20_000), ...ofSite },
			{ ...finished(1, "test", "failed", 10_000), ...ofSite },
		],
	});
	await expect(rows(page)).toHaveCount(4);

	await choose(page, "repo", "me/site");
	await expect(jobNames(page)).toHaveText([
		"CI › e2e",
		"CI › lint",
		"CI › test",
	]);
	await choose(page, "result", "failed");

	await expect(jobNames(page)).toHaveText(["CI › e2e", "CI › test"]);
});

test("pages through the jobs: core answers 50 at a time, and load more asks for the next 50", async ({
	page,
	core,
}) => {
	await core.open("/history", { history: jobsDownFrom(60) });

	await expect(rows(page)).toHaveCount(50);
	await expect(jobNames(page).last()).toHaveText("CI › job 11");
	await expect(page.getByText("50 of 60 jobs")).toBeVisible();

	await page.getByRole("button", { name: "load more ↓" }).click();

	await expect(rows(page)).toHaveCount(60);
	await expect(jobNames(page).last()).toHaveText("CI › job 1");
	await expect(page.getByText("60 of 60 jobs")).toBeVisible();
	await expect(page.getByRole("button", { name: "load more ↓" })).toBeHidden();
	// The window asks core for one page at a time, never for every job.
	const asked = core.sent("list-history");
	expect(asked).toContainEqual(
		expect.objectContaining({
			after: expect.objectContaining({ id: 11 }),
			limit: 50,
		}),
	);
	for (const { limit } of asked) expect(limit).toBeLessThanOrEqual(50);
});

test("a job that finishes comes in at the top, with no job shown twice on the pages loaded", async ({
	page,
	core,
}) => {
	const history = jobsDownFrom(60);
	await core.open("/history", { history });
	await page.getByRole("button", { name: "load more ↓" }).click();
	await expect(rows(page)).toHaveCount(60);

	const newest = finished(61, "job 61", "failed", 1000);
	core.addHistory(newest);
	core.emit({ type: "job-finished", entry: newest });

	await expect(page.getByText("61 of 61 jobs")).toBeVisible();
	await expect(rows(page)).toHaveCount(61);
	await expect(jobNames(page).first()).toHaveText("CI › job 61");
	await expect(jobNames(page).nth(50)).toHaveText("CI › job 11");
	await expect(jobNames(page).last()).toHaveText("CI › job 1");
});

test("a job that finishes just before load more moves no job onto the next page", async ({
	page,
	core,
}) => {
	await core.open("/history", { history: jobsDownFrom(60) });
	await expect(rows(page)).toHaveCount(50);

	// Recorded with no event yet, as when load more comes first.
	core.addHistory(finished(61, "job 61", "failed", 1000));
	await page.getByRole("button", { name: "load more ↓" }).click();

	await expect(jobNames(page).last()).toHaveText("CI › job 1");
	await expect(rows(page)).toHaveCount(60);
	await expect(jobNames(page).nth(49)).toHaveText("CI › job 11");
	await expect(jobNames(page).nth(50)).toHaveText("CI › job 10");
});

test("the log link of a job far down the history opens its detail with how it ended", async ({
	page,
	core,
}) => {
	const history = jobsDownFrom(60).map((entry) => ({
		...entry,
		logPath: `/data/logs/backyard-me-app-${entry.id}.log`,
	}));
	await core.open("/history", { history });
	await page.getByRole("button", { name: "load more ↓" }).click();
	const oldJob = rows(page).filter({
		has: page.getByRole("cell", { name: "CI › job 5", exact: true }),
	});

	await oldJob.getByRole("link", { name: "logs →" }).click();

	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"me/app · CI › job 5",
	);
	await expect(page.getByRole("status")).toHaveText("✓ passed 00:01");
	await expect(
		page.getByRole("link", { name: "open on github ↗" }),
	).toHaveAttribute("href", "https://github.com/me/app/actions/runs/105/job/5");
});

/** Jobs `job <count>` down to `job 1`, newest first, all passed. */
function jobsDownFrom(count: number) {
	return Array.from({ length: count }, (_, index) =>
		finished(count - index, `job ${count - index}`, "passed", 1000),
	);
}

/** Picks `option` in the filter named `filter`. */
async function choose(page: Page, filter: string, option: string) {
	await page.getByRole("combobox", { name: filter }).click();
	await page.getByRole("option", { name: option, exact: true }).click();
}

/** The workflow and job of each row of the history's table. */
function jobNames(page: Page) {
	return rows(page).locator("td:nth-child(4)");
}

/** The rows of the history's table, without its header. */
function rows(page: Page) {
	return page
		.getByRole("table", { name: "history" })
		.getByRole("row")
		.filter({ hasNot: page.getByRole("columnheader") });
}

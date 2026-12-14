import { expect, test } from "./fixtures.ts";
import {
	completedStep,
	NOW,
	onlyRunning,
	queuedStep,
	running,
	runningStep,
} from "./jobs-data.ts";

const CONTAINER = "backyard-me-app-1";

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

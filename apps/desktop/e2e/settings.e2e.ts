import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const defaults = {
	capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
	app: { keepAwake: true, drainOnQuit: true, menuBarIcon: false },
	github: { pollSeconds: 2 },
	logs: { keepDays: 30, maxCopyMegabytes: 100, maxJobFolderMegabytes: 1024 },
} as const;

test("changes the capacity: each change reaches core, and max total jobs shows only in Queue mode", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const capacity = section(page, "capacity");
	const parallel = capacity.getByRole("textbox", { name: "max parallel jobs" });
	const total = capacity.getByRole("textbox", { name: "max total jobs" });
	await expect(parallel).toHaveValue("3");
	await expect(total).toBeHidden();

	await capacity.getByRole("button", { name: "more parallel jobs" }).click();
	await expect(parallel).toHaveValue("4");
	await capacity.getByRole("button", { name: "queue" }).click();

	await expect(
		capacity.getByRole("button", { name: "queue", pressed: true }),
	).toBeVisible();
	await expect(total).toHaveValue("6");
	await expect(capacity).toContainText("= 4 running + 2 waiting");
	expect(await core.sent("set-settings")).toEqual([
		{ type: "set-settings", settings: { capacity: { maxParallelJobs: 4 } } },
		{ type: "set-settings", settings: { capacity: { whenFull: "queue" } } },
	]);
});

test("shows core's message when it refuses fewer total jobs than parallel jobs, and shows the value core kept", async ({
	page,
	core,
}) => {
	await core.open("/settings", {
		status: {
			settings: {
				...defaults,
				capacity: { maxParallelJobs: 3, whenFull: "queue", maxTotalJobs: 3 },
			},
		},
	});
	const capacity = section(page, "capacity");

	await capacity.getByRole("button", { name: "fewer total jobs" }).click();

	await expect(capacity.getByRole("alert")).toHaveText(
		"capacity.maxTotalJobs: Max total jobs must be at least max parallel jobs",
	);
	await expect(
		capacity.getByRole("textbox", { name: "max total jobs" }),
	).toHaveValue("3");
});

/** A group of settings on the screen, such as `capacity`. */
function section(page: Page, name: string) {
	return page.getByRole("region", { name });
}

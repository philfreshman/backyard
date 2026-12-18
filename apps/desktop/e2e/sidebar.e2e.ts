import { expect, test } from "./fixtures.ts";

test("the sidebar leads to each screen", async ({ page, core }) => {
	await core.open();
	const sidebar = page.getByRole("navigation", { name: "Main" });
	await expect(sidebar).toContainText("core ▶ running");

	for (const [link, title] of [
		["history", "History"],
		["repos", "Repos"],
		["settings", "Settings"],
		["jobs", "Jobs"],
	] as const) {
		await sidebar.getByRole("link", { name: link }).click();

		await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
		await expect(sidebar.getByRole("link", { name: link })).toHaveAttribute(
			"aria-current",
			"page",
		);
	}
});

test("the sidebar shows a gate coming online", async ({ page, core }) => {
	const repo = { name: "me/app", paused: false, dockerAccess: false };
	await core.open("/", {
		repos: [repo],
		before: ({ gates }) => {
			gates.holdStarts = true;
		},
	});
	const sidebar = page.getByRole("navigation", { name: "Main" });
	await expect(sidebar).toContainText("gates 0/1 online");

	core.backyard.gates.comeOnline("me/app");

	// Well before the window asks again on its own, after 5 s.
	await expect(sidebar).toContainText("gates 1/1 online", { timeout: 1000 });
});

// What the `core` fixture guarantees every window test. Each test here is
// marked `test.fail`: it passes only when the fixture fails it.
import { expect, test } from "./fixtures.ts";

test.fail(
	"a style the app's policy refuses fails the test",
	async ({ page, core }) => {
		await core.open();

		await page.evaluate(() => {
			const style = document.createElement("style");
			style.textContent = "body { color: red; }";
			document.head.append(style);
		});

		await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
	},
);

test.fail("an error in the window fails the test", async ({ page, core }) => {
	await core.open();

	await page.evaluate(() => {
		setTimeout(() => {
			throw new Error("The window broke");
		});
	});

	await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
});

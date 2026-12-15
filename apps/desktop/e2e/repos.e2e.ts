import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const app = { name: "me/app", paused: false, dockerAccess: false };

test("lists each repo with its gate, its token status and its Docker access", async ({
	page,
	core,
}) => {
	await core.open("/repos", {
		status: {
			repos: [
				{ ...app, gate: "online" },
				{
					name: "me/site",
					paused: true,
					dockerAccess: true,
					runnerStatusTokenError:
						"PUT /repos/me/site/actions/secrets/RUNNER_STATUS_TOKEN: 403 Forbidden",
					gate: "offline",
				},
				{ name: "me/docs", paused: false, dockerAccess: false, gate: "error" },
			],
		},
	});

	await expect(rows(page)).toHaveCount(3);
	await expect(cells(page, 0)).toHaveText([
		"me/app",
		"● online",
		"✓ set",
		"off",
	]);
	await expect(cells(page, 1)).toHaveText([
		"me/site",
		"‖ paused",
		"! not set: PUT /repos/me/site/actions/secrets/RUNNER_STATUS_TOKEN: 403 Forbidden",
		"on",
	]);
	await expect(cells(page, 2)).toHaveText([
		"me/docs",
		"✕ error",
		"✓ set",
		"off",
	]);
});

test("pauses a repo, and resumes it", async ({ page, core }) => {
	await core.open("/repos", {
		status: { repos: [{ ...app, gate: "online" }] },
	});
	const row = rows(page).first();

	await row.getByRole("button", { name: "pause" }).click();

	await expect(row.getByRole("cell").nth(1)).toHaveText("‖ paused");
	expect(await core.sent("pause")).toEqual([{ type: "pause", repo: "me/app" }]);

	await row.getByRole("button", { name: "resume" }).click();

	await expect(row.getByRole("cell").nth(1)).toHaveText("● online");
	expect(await core.sent("resume")).toEqual([
		{ type: "resume", repo: "me/app" },
	]);
});

test("shows why core refused a change, and leaves the repo as it was", async ({
	page,
	core,
}) => {
	await core.open("/repos", {
		status: { repos: [{ ...app, gate: "online" }] },
	});
	await core.failNext("pause", "failed", "repos.json could not be saved");
	const row = rows(page).first();

	await row.getByRole("button", { name: "pause" }).click();

	await expect(row.getByRole("alert")).toHaveText(
		"repos.json could not be saved",
	);
	await expect(row.getByRole("cell").nth(1)).toHaveText("● online");
});

test("removes a repo once you confirm it", async ({ page, core }) => {
	await core.open("/repos", {
		status: {
			repos: [
				{ ...app, gate: "online" },
				{ ...app, name: "me/site", gate: "online" },
			],
		},
	});
	const row = rows(page).first();

	await row.getByRole("button", { name: "remove" }).click();
	const dialog = page.getByRole("alertdialog", { name: "Remove me/app?" });
	await dialog.getByRole("button", { name: "keep it" }).click();

	await expect(dialog).toBeHidden();
	expect(await core.sent("remove-repo")).toEqual([]);

	await row.getByRole("button", { name: "remove" }).click();
	await dialog.getByRole("button", { name: "remove" }).click();

	await expect(rows(page).getByRole("cell").first()).toHaveText("me/site");
	expect(await core.sent("remove-repo")).toEqual([
		{ type: "remove-repo", repo: "me/app" },
	]);
});

test("adds a repo: core sets its secret and registers its gate", async ({
	page,
	core,
}) => {
	await core.open("/repos");
	const name = page.getByRole("textbox", { name: "+ add repo" });

	await name.fill("me/new");
	await page
		.getByRole("button", { name: "register gate + set secret" })
		.click();

	await expect(cells(page, 0)).toHaveText([
		"me/new",
		"◷ starting",
		"✓ set",
		"off",
	]);
	await expect(name).toHaveValue("");
	expect(await core.sent("add-repo")).toEqual([
		{ type: "add-repo", repo: "me/new", dockerAccess: false },
	]);
});

test("shows why core refused to add a repo: a bad name, or one it serves already", async ({
	page,
	core,
}) => {
	await core.open("/repos", {
		status: { repos: [{ ...app, gate: "online" }] },
	});
	const form = page.getByRole("form", { name: "add repo" });
	const name = form.getByRole("textbox", { name: "+ add repo" });
	const add = form.getByRole("button", { name: "register gate + set secret" });

	await name.fill("not a repo");
	await add.click();

	await expect(form.getByRole("alert")).toHaveText("repo: Must be owner/name");
	await expect(name).toHaveValue("not a repo");

	await name.fill("Me/App");
	await add.click();

	await expect(form.getByRole("alert")).toHaveText(
		"Backyard serves Me/App already",
	);
	await expect(rows(page)).toHaveCount(1);
});

function rows(page: Page) {
	return page
		.getByRole("table", { name: "repos" })
		.getByRole("row")
		.filter({
			has: page.getByRole("cell"),
		});
}

/** The cells of row `index` that describe the repo, without its buttons. */
function cells(page: Page, index: number) {
	return rows(page)
		.nth(index)
		.getByRole("cell")
		.filter({
			hasNot: page.getByRole("button"),
		});
}

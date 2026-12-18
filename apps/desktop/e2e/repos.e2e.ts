import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { saveToken, token } from "./token-form.ts";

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

test.describe("the runner update", () => {
	const NOW = new Date("2026-12-11T10:00:00Z");
	const update = (deadline: string) => ({
		pinned: "2.338.2",
		latest: "2.340.0",
		deadline: new Date(deadline),
	});

	test.beforeEach(async ({ page }) => {
		await page.clock.setFixedTime(NOW);
	});

	test("warns before the deadline, with how many days are left and what to run", async ({
		page,
		core,
	}) => {
		await core.open("/repos", {
			status: {
				repos: [{ ...app, gate: "online" }],
				runnerUpdate: update("2026-12-20T10:00:00Z"),
			},
		});

		const warning = page.getByRole("status", { name: "runner update" });
		await expect(warning).toHaveText(
			[
				"! runner 2.340.0 is out; the gates run 2.338.2",
				"they must run it by 2026-12-20 (9 days left), or jobs may all go to github",
				"# move the job image to it (JOB_IMAGE in docker.ts), then: bun run app:install",
			].join(""),
		);
		await expect(warning).toHaveClass(/tone-waiting/);
	});

	test("says the gates may no longer work once the deadline has passed", async ({
		page,
		core,
	}) => {
		await core.open("/repos", {
			status: { runnerUpdate: update("2026-12-09T10:00:00Z") },
		});

		const warning = page.getByRole("status", { name: "runner update" });
		await expect(warning).toContainText(
			"they had to run it by 2026-12-09, so they may no longer work and jobs may all go to github",
		);
		await expect(warning).toHaveClass(/tone-failed/);
	});

	test("shows nothing while the gates run the newest runner", async ({
		page,
		core,
	}) => {
		await core.open("/repos", {
			status: { repos: [{ ...app, gate: "online" }] },
		});

		await expect(rows(page)).toHaveCount(1);
		await expect(
			page.getByRole("status", { name: "runner update" }),
		).toHaveCount(0);
	});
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

test("turns Docker access on only after its warning, and off at once", async ({
	page,
	core,
}) => {
	await core.open("/repos", {
		status: { repos: [{ ...app, gate: "online" }] },
	});
	const access = page.getByRole("switch", { name: "Docker access for me/app" });
	const dialog = page.getByRole("alertdialog", {
		name: "Turn on Docker access for me/app?",
	});
	await expect(access).not.toBeChecked();

	await access.click();
	await expect(dialog).toContainText(
		"lets this repo's jobs start their own containers",
	);
	await expect(dialog).toContainText(
		"a job can run any image and any code in it, with this repo's secrets",
	);
	await dialog.getByRole("button", { name: "keep it off" }).click();

	await expect(dialog).toBeHidden();
	await expect(access).not.toBeChecked();
	expect(await core.sent("set-docker-access")).toEqual([]);

	await access.click();
	await dialog.getByRole("button", { name: "turn on" }).click();

	await expect(access).toBeChecked();
	await expect(cells(page, 0).nth(3)).toHaveText("on");

	await access.click();

	await expect(access).not.toBeChecked();
	await expect(dialog).toBeHidden();
	expect(await core.sent("set-docker-access")).toEqual([
		{ type: "set-docker-access", repo: "me/app", dockerAccess: true },
		{ type: "set-docker-access", repo: "me/app", dockerAccess: false },
	]);
});

test("asks for the RUNNER_STATUS_TOKEN value core lacks in a password field, and never shows it once saved", async ({
	page,
	core,
}) => {
	await core.open("/repos");
	await core.failNext(
		"add-repo",
		"no-runner-status-token",
		"Give Backyard the RUNNER_STATUS_TOKEN value first: it sets it as a secret in every repo it serves",
	);
	const addForm = page.getByRole("form", { name: "add repo" });
	await addForm.getByRole("textbox", { name: "+ add repo" }).fill("me/new");
	await addForm
		.getByRole("button", { name: "register gate + set secret" })
		.click();
	await expect(addForm.getByRole("alert")).toContainText(
		"Give Backyard the RUNNER_STATUS_TOKEN value first",
	);

	const tokenForm = page.getByRole("form", { name: "RUNNER_STATUS_TOKEN" });
	const field = tokenForm.getByLabel("RUNNER_STATUS_TOKEN value");
	await expect(field).toHaveAttribute("type", "password");
	await saveToken(tokenForm, token);

	expect(await core.sent("set-token")).toEqual([
		{ type: "set-token", name: "runnerStatus", token },
	]);
	await addForm
		.getByRole("button", { name: "register gate + set secret" })
		.click();
	await expect(cells(page, 0)).toHaveText([
		"me/new",
		"◷ starting",
		"✓ set",
		"off",
	]);
	await expectNoToken(page);
});

test("a token core refuses is not shown back either", async ({
	page,
	core,
}) => {
	await core.open("/repos");
	const tokenForm = page.getByRole("form", { name: "RUNNER_STATUS_TOKEN" });
	const field = tokenForm.getByLabel("RUNNER_STATUS_TOKEN value");

	await field.fill("github_pat FAKE");
	await tokenForm.getByRole("button", { name: "save token" }).click();

	await expect(tokenForm.getByRole("alert")).toHaveText(
		"token: Must be printable, without spaces",
	);
	await expect(field).toHaveValue("");
	expect(await page.content()).not.toContain("FAKE");
});

/** The token is in no field and nowhere in the page. */
async function expectNoToken(page: Page) {
	const values = await page
		.locator("input")
		.evaluateAll((inputs) =>
			inputs.map((input) => (input as HTMLInputElement).value),
		);
	expect(values.join(" ")).not.toContain(token);
	expect(await page.content()).not.toContain(token);
}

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

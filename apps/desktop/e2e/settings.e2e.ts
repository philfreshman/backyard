import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";
import { onlyRunning, running } from "./jobs-data.ts";
import { saveToken, token } from "./token-form.ts";

const defaults = {
	capacity: { maxParallelJobs: 3, whenFull: "offline", maxTotalJobs: 6 },
	app: {
		keepAwake: true,
		drainOnQuit: true,
		menuBarIcon: false,
		menuBarShows: "running",
	},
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

test("turns the app's switches on and off, each change reaching core, says what keep awake and drain on quit do, and chooses what the menu bar icon shows once it is on", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const app = section(page, "app");
	const keepAwake = app.getByRole("switch", { name: "keep the mac awake" });
	const drain = app.getByRole("switch", { name: "drain on quit" });
	const menuBar = app.getByRole("switch", { name: "show menu bar icon" });
	await expect(keepAwake).toBeChecked();
	await expect(drain).toBeChecked();
	await expect(menuBar).not.toBeChecked();
	await expect(app).toContainText(
		"while a job runs or waits for the mac, it does not go to sleep; the display still may",
	);
	await expect(app).toContainText(
		"on quit, cancel the jobs still waiting for the mac and re-run their runs, so they run on github",
	);
	await expect(app).not.toContainText(/#3[78]/);
	const shows = app.getByRole("group", { name: "menu bar icon shows" });
	await expect(shows).toBeHidden();

	await keepAwake.click();
	await menuBar.click();

	await expect(keepAwake).not.toBeChecked();
	await expect(menuBar).toBeChecked();
	await expect(
		shows.getByRole("button", { name: "running", exact: true, pressed: true }),
	).toBeVisible();
	await expect(app).toContainText("how many jobs run, next to the icon");

	await shows.getByRole("button", { name: "running/waiting" }).click();

	await expect(
		shows.getByRole("button", { name: "running/waiting", pressed: true }),
	).toBeVisible();
	await expect(app).toContainText(
		"how many jobs run and wait, as 2/1, next to the icon",
	);
	expect(await core.sent("set-settings")).toEqual([
		{ type: "set-settings", settings: { app: { keepAwake: false } } },
		{ type: "set-settings", settings: { app: { menuBarIcon: true } } },
		{
			type: "set-settings",
			settings: { app: { menuBarShows: "running-waiting" } },
		},
	]);
});

test("starts the app at login through core, which keeps it as the app's login item", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const startAtLogin = section(page, "app").getByRole("switch", {
		name: "start at login",
	});
	await expect(startAtLogin).not.toBeChecked();

	await startAtLogin.click();

	await expect(startAtLogin).toBeChecked();
	expect(await core.sent("set-start-at-login")).toEqual([
		{ type: "set-start-at-login", startAtLogin: true },
	]);
	expect(await core.sent("set-settings")).toEqual([]);
});

test("shows why start at login stayed off when macOS refuses it", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const app = section(page, "app");
	const startAtLogin = app.getByRole("switch", { name: "start at login" });
	await core.failNext(
		"set-start-at-login",
		"failed",
		"macOS asks you to allow Backyard first: turn it on in System Settings → General → Login Items",
	);

	await startAtLogin.click();

	await expect(app.getByRole("alert")).toHaveText(
		"macOS asks you to allow Backyard first: turn it on in System Settings → General → Login Items",
	);
	await expect(startAtLogin).not.toBeChecked();
});

test("keeps job logs for a number of days core takes, and refuses no day at all with core's message", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const logs = section(page, "logs");
	const days = logs.getByRole("textbox", { name: "delete job logs after" });
	await expect(days).toHaveValue("30");

	await days.fill("0");
	await days.press("Tab");

	await expect(logs.getByRole("alert")).toHaveText(
		"settings.logs.keepDays: Must be at least 1",
	);
	await expect(days).toHaveValue("30");

	await days.fill("7");
	await days.press("Tab");

	await expect(logs.getByRole("alert")).toBeHidden();
	await expect(days).toHaveValue("7");
	expect(await core.sent("set-settings")).toEqual([
		{ type: "set-settings", settings: { logs: { keepDays: 0 } } },
		{ type: "set-settings", settings: { logs: { keepDays: 7 } } },
	]);
});

test("keeps a new app token without showing it again, and refuses a classic one with core's message", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const tokenForm = section(page, "github").getByRole("form", {
		name: "app token",
	});
	const field = tokenForm.getByLabel("app token value");
	await expect(field).toHaveAttribute("type", "password");

	await field.fill(classicToken);
	await tokenForm.getByRole("button", { name: "save token" }).click();

	await expect(tokenForm.getByRole("alert")).toHaveText(
		"token: Must be a fine-grained token, which starts with github_pat_",
	);
	await expect(field).toHaveValue("");

	await saveToken(tokenForm, token);

	await expect(tokenForm.getByRole("alert")).toBeHidden();
	expect(await core.sent("set-token")).toEqual([
		{ type: "set-token", name: "app", token: classicToken },
		{ type: "set-token", name: "app", token },
	]);
	expect(await page.content()).not.toContain("FAKE");
});

test("checks GitHub for waiting jobs as often as core takes", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const github = section(page, "github");
	const seconds = github.getByRole("textbox", {
		name: "check for waiting jobs every",
	});
	await expect(seconds).toHaveValue("2");

	await github.getByRole("button", { name: "less often" }).click();
	await seconds.fill("0");
	await seconds.press("Tab");

	await expect(github.getByRole("alert")).toHaveText(
		"settings.github.pollSeconds: Must be at least 1",
	);
	await expect(seconds).toHaveValue("3");
	expect(await core.sent("set-settings")).toEqual([
		{ type: "set-settings", settings: { github: { pollSeconds: 3 } } },
		{ type: "set-settings", settings: { github: { pollSeconds: 0 } } },
	]);
});

test("shows whether Docker is ready and the images jobs start from, as core knows them", async ({
	page,
	core,
}) => {
	await core.open("/settings");
	const docker = section(page, "docker");

	await expect(docker).toContainText("✓ ready");
	await expect(docker).toContainText(
		"ghcr.io/philfreshman/backyard-runner:2.338.2-5",
	);
	await expect(docker).toContainText(
		"ghcr.io/philfreshman/backyard-dind-rootless:29.10.1-1",
	);

	await core.set({ status: { dockerReady: false } });
	await core.emit({ type: "docker", ready: false });

	await expect(docker).toContainText("✕ not ready");
});

test("clears a repo's cache once you confirm it, and refuses while a job of the repo runs", async ({
	page,
	core,
}) => {
	await core.open("/settings", {
		status: { repos: [{ ...app, gate: "online" }] },
		jobs: onlyRunning(running(1, "10:01:00")),
	});
	const docker = section(page, "docker");
	const clear = docker.getByRole("button", { name: "clear cache of me/app" });
	const dialog = page.getByRole("alertdialog", {
		name: "Clear the cache of me/app?",
	});

	await clear.click();
	await dialog.getByRole("button", { name: "keep it" }).click();

	await expect(dialog).toBeHidden();
	expect(await core.sent("clear-cache")).toEqual([]);

	await clear.click();
	await dialog.getByRole("button", { name: "clear cache" }).click();

	await expect(docker.getByRole("alert")).toHaveText(
		"A job of me/app uses its cache: clear it once the job is done",
	);

	await core.set({ jobs: onlyRunning() });
	await clear.click();
	await dialog.getByRole("button", { name: "clear cache" }).click();

	await expect(docker.getByRole("status")).toHaveText("✓ cleared");
	await expect(docker.getByRole("alert")).toBeHidden();
	expect(await core.sent("clear-cache")).toEqual([
		{ type: "clear-cache", repo: "me/app" },
		{ type: "clear-cache", repo: "me/app" },
	]);
});

const app = { name: "me/app", paused: false, dockerAccess: false };
const classicToken = "ghp_FAKE_TEST_TOKEN_0123456789";

/** A group of settings on the screen, such as `capacity`. */
function section(page: Page, name: string) {
	return page.getByRole("region", { name });
}

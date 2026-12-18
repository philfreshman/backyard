// @vitest-environment happy-dom
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { FakeApi, statusWith } from "./fake-api.ts";
import { createAppRouter } from "./router.tsx";

// Tells React that `act` waits for its updates here, as in a test runner.
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mounted: Root[] = [];

afterEach(() => {
	for (const root of mounted.splice(0)) act(() => root.unmount());
});

/** Renders the window at `path`, as it looks once its data is in. */
async function render(
	path: string,
	{ api = new FakeApi(statusWith()), commit = "413aee5" } = {},
) {
	const router = createAppRouter({
		history: createMemoryHistory({ initialEntries: [path] }),
		api,
		queryClient: new QueryClient(),
		commit,
	});
	await router.load();
	const container = document.createElement("div");
	const root = createRoot(container);
	mounted.push(root);
	await act(async () => root.render(<RouterProvider router={router} />));
	return container;
}

function text(element: Element | null | undefined): string {
	return element?.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

/** The lines of the sidebar's foot, where core is summed up. */
function footerLines(page: Element): string[] {
	return [...page.querySelectorAll("nav footer p")].map(text);
}

async function summary(api: FakeApi): Promise<string[]> {
	return footerLines(await render("/", { api }));
}

describe("the window", () => {
	test.each([
		["/", "Jobs", "$ backyard status"],
		["/history", "History", "$ backyard history"],
		["/repos", "Repos", "$ backyard repos"],
		["/settings", "Settings", "$ backyard config"],
	])(
		"at %s shows the %s screen, marked in the sidebar",
		async (path, title, prompt) => {
			const page = await render(path);

			expect(text(page.querySelector("main h1"))).toBe(title);
			expect(text(page.querySelector("main"))).toContain(prompt);
			const current = page.querySelectorAll('nav a[aria-current="page"]');
			expect([...current].map(text)).toEqual([title.toLowerCase()]);
		},
	);

	test("shows the screen main asks for, as the menu bar icon does", async () => {
		const api = new FakeApi(statusWith());
		const page = await render("/", { api });

		await act(async () => api.open("/history"));

		expect(text(page.querySelector("main h1"))).toBe("History");
	});

	test("the sidebar links to the four screens", async () => {
		const page = await render("/");

		const links = [...page.querySelectorAll("nav a")];
		expect(
			links.map((link) => [text(link), link.getAttribute("href")]),
		).toEqual([
			["jobs", "/"],
			["history", "/history"],
			["repos", "/repos"],
			["settings", "/settings"],
		]);
	});

	test("the sidebar shows the commit the app was built from", async () => {
		const page = await render("/", { commit: "413aee5-dirty" });

		expect(text(page.querySelector("nav"))).toContain("backyard 413aee5-dirty");
	});

	test("the sidebar starts with the app icon's mark, hidden from screen readers", async () => {
		const page = await render("/");

		const mark = page.querySelector("nav .sidebar-name svg");
		expect(mark?.getAttribute("aria-hidden")).toBe("true");
		expect(text(page.querySelector("nav .sidebar-name"))).toBe(
			"backyard 413aee5",
		);
	});
});

describe("the sidebar shows core at a glance", () => {
	const repo = { paused: false, dockerAccess: false };

	test("running, with Docker and its gates", async () => {
		const api = new FakeApi(
			statusWith({
				repos: [
					{ ...repo, name: "me/app", gate: "online" },
					{ ...repo, name: "me/lib", gate: "offline" },
				],
			}),
		);

		expect(await summary(api)).toEqual([
			"core ▶ running",
			"docker ✓ ready",
			"gates 1/2 online",
		]);
	});

	test("starting, without Docker", async () => {
		const api = new FakeApi(
			statusWith({ state: "starting", dockerReady: false }),
		);

		expect(await summary(api)).toEqual([
			"core ◷ starting",
			"docker ✕ not ready",
			"gates 0/0 online",
		]);
	});

	test("why core could not start", async () => {
		const api = new FakeApi(
			statusWith({
				state: "failed",
				error: "history.sqlite is from a newer Backyard",
			}),
		);

		expect((await summary(api)).slice(0, 2)).toEqual([
			"core ✕ failed",
			"history.sqlite is from a newer Backyard",
		]);
	});

	test("that Backyard is paused", async () => {
		const api = new FakeApi(statusWith({ paused: true }));

		expect((await summary(api))[0]).toBe("core ▶ running, paused");
	});

	test("that core does not answer", async () => {
		const api = new FakeApi(statusWith());
		api.answering = false;

		const page = await render("/", { api });

		// The window asks again once it shows, and fails again.
		await act(() =>
			vi.waitFor(() =>
				expect(footerLines(page)).toEqual(["core ✕ not answering"]),
			),
		);
	});

	test("again at once when core sends an event", async () => {
		const gate = { name: "me/app", paused: false, dockerAccess: false };
		const api = new FakeApi(
			statusWith({ repos: [{ ...gate, gate: "starting" }] }),
		);
		const page = await render("/", { api });

		api.status = statusWith({ repos: [{ ...gate, gate: "online" }] });
		act(() => api.emit({ type: "gate", repo: "me/app", state: "online" }));

		// Well before the window asks again on its own, after 5 s.
		await act(() =>
			vi.waitFor(
				() => expect(footerLines(page)).toContain("gates 1/1 online"),
				{
					timeout: 1000,
				},
			),
		);
	});
});

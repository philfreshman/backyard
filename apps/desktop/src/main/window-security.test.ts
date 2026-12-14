import { describe, expect, test } from "vite-plus/test";
import {
	guardWindow,
	type GuardedContents,
	windowPreferences,
} from "./window-security.ts";

type Navigate = (event: { preventDefault(): void }) => void;
type OpenWindow = (details: { url: string }) => { action: "allow" | "deny" };
type RequestPermission = (
	contents: unknown,
	permission: string,
	answer: (granted: boolean) => void,
) => void;
type CheckPermission = (contents: unknown, permission: string) => boolean;

/** Stands in for a window's `webContents` and its session. */
class FakeContents implements GuardedContents {
	#navigate: Navigate = () => {};
	#openWindow: OpenWindow = () => ({ action: "allow" });
	#request: RequestPermission = () => {};
	#check: CheckPermission = () => true;

	readonly session = {
		setPermissionRequestHandler: (handler: RequestPermission) => {
			this.#request = handler;
		},
		setPermissionCheckHandler: (handler: CheckPermission) => {
			this.#check = handler;
		},
	};

	on(_event: "will-navigate", listener: Navigate): void {
		this.#navigate = listener;
	}

	setWindowOpenHandler(handler: OpenWindow): void {
		this.#openWindow = handler;
	}

	/** A link or a script tries to load another page in the window. Answers whether it was stopped. */
	navigate(): boolean {
		let prevented = false;
		this.#navigate({ preventDefault: () => (prevented = true) });
		return prevented;
	}

	openWindow(url: string): "allow" | "deny" {
		return this.#openWindow({ url }).action;
	}

	requestPermission(permission: string): boolean {
		let granted = true;
		this.#request(this, permission, (answer) => (granted = answer));
		return granted;
	}

	checkPermission(permission: string): boolean {
		return this.#check(this, permission);
	}
}

describe("windowPreferences", () => {
	test("isolates the window's page, without Node, in Chromium's sandbox", () => {
		expect(windowPreferences("/app/out/preload/index.cjs")).toMatchObject({
			preload: "/app/out/preload/index.cjs",
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			webSecurity: true,
			webviewTag: false,
		});
	});
});

describe("guardWindow", () => {
	test("keeps the window on Backyard's page", () => {
		const contents = new FakeContents();
		guardWindow(contents, () => {});

		expect(contents.navigate()).toBe(true);
	});

	test("opens no other window", () => {
		const contents = new FakeContents();
		guardWindow(contents, () => {});

		expect(contents.openWindow("https://example.com/")).toBe("deny");
	});

	test("opens a link to GitHub in the browser, not in a window of its own", () => {
		const contents = new FakeContents();
		const opened: string[] = [];
		guardWindow(contents, (url) => opened.push(url));

		const url = "https://github.com/me/app/actions/runs/101";
		expect(contents.openWindow(url)).toBe("deny");
		expect(opened).toEqual([url]);
	});

	test.each([
		"https://example.com/",
		"http://github.com/me/app",
		"https://github.com.example.com/me/app",
		"https://gist.github.com/me",
		"file:///etc/hosts",
		"not a url",
	])("opens %s nowhere", (url) => {
		const contents = new FakeContents();
		const opened: string[] = [];
		guardWindow(contents, (link) => opened.push(link));

		expect(contents.openWindow(url)).toBe("deny");
		expect(opened).toEqual([]);
	});

	test("grants no permission, such as the camera or notifications", () => {
		const contents = new FakeContents();
		guardWindow(contents, () => {});

		expect(contents.requestPermission("media")).toBe(false);
		expect(contents.checkPermission("notifications")).toBe(false);
	});

	test("lets the window write to the clipboard, never read it", () => {
		const contents = new FakeContents();
		guardWindow(contents, () => {});

		expect(contents.requestPermission("clipboard-sanitized-write")).toBe(true);
		expect(contents.checkPermission("clipboard-sanitized-write")).toBe(true);
		expect(contents.requestPermission("clipboard-read")).toBe(false);
		expect(contents.checkPermission("clipboard-read")).toBe(false);
	});
});

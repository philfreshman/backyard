import { describe, expect, test } from "vite-plus/test";
import { chooseLoginItem, type LoginItemApp } from "./login-item.ts";

/** Stands in for Electron's `app` and the login item macOS keeps for it. */
class FakeApp implements LoginItemApp {
	openAtLogin = false;
	changes = 0;
	/**
	 * What macOS answers for the login item, as Electron reports it. With
	 * `requires-approval` or `not-found`, a change leaves it off.
	 */
	status = "not-registered";

	constructor(readonly isPackaged: boolean) {}

	getLoginItemSettings() {
		return { openAtLogin: this.openAtLogin, status: this.status };
	}

	setLoginItemSettings({ openAtLogin }: { openAtLogin: boolean }) {
		this.changes += 1;
		if (this.status === "requires-approval" || this.status === "not-found")
			return;
		this.openAtLogin = openAtLogin;
		this.status = openAtLogin ? "enabled" : "not-registered";
	}
}

describe("chooseLoginItem", () => {
	test("the packaged app is the login item macOS keeps, changed in System Settings or here", () => {
		const app = new FakeApp(true);
		const loginItem = chooseLoginItem(app);

		loginItem.turn(true);

		expect(app.openAtLogin).toBe(true);
		app.openAtLogin = false;
		expect(loginItem.isOn()).toBe(false);
	});

	test("says so when macOS waits for my approval in System Settings, instead of staying off without a word", () => {
		const app = new FakeApp(true);
		app.status = "requires-approval";
		const loginItem = chooseLoginItem(app);

		expect(() => loginItem.turn(true)).toThrow(
			"macOS asks you to allow Backyard first: turn it on in System Settings → General → Login Items",
		);
		expect(loginItem.isOn()).toBe(false);
	});

	test("says so when macOS keeps the login item as it was for another reason", () => {
		const app = new FakeApp(true);
		app.status = "not-found";
		const loginItem = chooseLoginItem(app);

		expect(() => loginItem.turn(true)).toThrow(
			"macOS did not turn start at login on (not-found)",
		);
	});

	test("a run from source never touches my login items, where it would add Electron itself", () => {
		const app = new FakeApp(false);
		const loginItem = chooseLoginItem(app);

		loginItem.turn(true);

		expect(loginItem.isOn()).toBe(true);
		expect(app.changes).toBe(0);
		expect(app.openAtLogin).toBe(false);
	});
});

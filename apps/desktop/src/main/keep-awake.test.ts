import { describe, expect, test } from "vite-plus/test";
import { type PowerSaveBlocker, powerSaveKeepAwake } from "./keep-awake.ts";

/** Stands in for Electron's `powerSaveBlocker`: the blockers that run, by id. */
class FakeBlocker implements PowerSaveBlocker {
	readonly running = new Map<number, string>();
	#lastId = 0;

	start(type: "prevent-app-suspension"): number {
		this.#lastId += 1;
		this.running.set(this.#lastId, type);
		return this.#lastId;
	}

	stop(id: number): void {
		this.running.delete(id);
	}
}

describe("powerSaveKeepAwake", () => {
	test("holds one blocker that keeps the Mac awake but lets the display sleep, however often it is told", () => {
		const blocker = new FakeBlocker();
		const keepAwake = powerSaveKeepAwake(blocker);

		keepAwake.set(true);
		keepAwake.set(true);

		expect([...blocker.running.values()]).toEqual(["prevent-app-suspension"]);
	});

	test("lets the Mac sleep again once told so", () => {
		const blocker = new FakeBlocker();
		const keepAwake = powerSaveKeepAwake(blocker);
		keepAwake.set(true);

		keepAwake.set(false);
		keepAwake.set(false);

		expect(blocker.running.size).toBe(0);
	});
});

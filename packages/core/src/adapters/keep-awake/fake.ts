import type { KeepAwake } from "./keep-awake.ts";

/** Keep awake in memory, for tests: `held` says whether the Mac is kept awake. */
export class FakeKeepAwake implements KeepAwake {
	held = false;

	set(on: boolean): void {
		this.held = on;
	}
}

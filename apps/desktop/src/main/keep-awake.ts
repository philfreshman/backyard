import type { KeepAwake } from "@backyard/core";

/** What keep awake uses of Electron's `powerSaveBlocker`. */
export interface PowerSaveBlocker {
	start(type: "prevent-app-suspension"): number;
	stop(id: number): void;
}

/**
 * Keep awake with Electron's `powerSaveBlocker`: one `prevent-app-suspension`
 * blocker while core says so, which keeps the Mac from going to sleep when
 * idle and lets the display sleep.
 */
export function powerSaveKeepAwake(blocker: PowerSaveBlocker): KeepAwake {
	let held: number | undefined;
	return {
		set(on) {
			if (on && held === undefined) {
				held = blocker.start("prevent-app-suspension");
			} else if (!on && held !== undefined) {
				blocker.stop(held);
				held = undefined;
			}
		},
	};
}

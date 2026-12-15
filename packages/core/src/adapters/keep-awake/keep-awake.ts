/**
 * Keeps the Mac from going to sleep while Backyard has work: Electron's
 * `powerSaveBlocker` in the desktop app. Core decides when; the app holds
 * the blocker.
 */
export interface KeepAwake {
	/**
	 * Keeps the Mac awake while `on`, and lets it sleep again once `false`.
	 * Saying the same twice changes nothing.
	 */
	set(on: boolean): void;
}

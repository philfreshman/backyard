// Builds the window for the Playwright tests (see playwright.config.ts) with
// the app's renderer settings from electron.vite.config.ts, its Content
// Security Policy included, from e2e/index.html, whose entry puts the fake
// core in place of the preload and core. electron-vite's own defaults for
// the window, such as Electron's Chrome as the build target and no
// minifying, do not apply here.
import { defineConfig } from "vite-plus";
import app, { leaveOutNativeModules } from "../electron.vite.config.ts";

const { plugins = [], build = {}, ...window } = app.renderer ?? {};
const { rolldownOptions = {}, ...buildOptions } = build;

export default defineConfig({
	...window,
	root: import.meta.dirname,
	plugins: [...plugins, leaveOutNativeModules],
	build: {
		...buildOptions,
		// Vite's older name for `rolldownOptions`, which Vite still reads: fallow
		// finds the page, and so the fake core, only under this name.
		rollupOptions: {
			...rolldownOptions,
			input: "index.html",
			onLog: (level, log, handler) => {
				// The fake core imports core's entry, which also leads to core's
				// Node adapters. Vite warns about each Node module they import
				// before the build leaves them out, as nothing uses them.
				if (log.message.includes("externalized for browser compatibility")) {
					return;
				}
				if (rolldownOptions.onLog) rolldownOptions.onLog(level, log, handler);
				else handler(level, log);
			},
		},
	},
});

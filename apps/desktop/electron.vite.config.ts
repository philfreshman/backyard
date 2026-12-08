import { defineConfig } from "electron-vite";

// The main process only, from src/main/index.ts; the preload and the window
// come with #31.
export default defineConfig({
	main: {
		build: {
			// One bundle with core in it: core is TypeScript source, and its
			// dependencies are installed for core, not for this app. Electron and
			// Node's own modules stay outside.
			externalizeDeps: false,
		},
	},
});

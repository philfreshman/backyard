import type { BackyardApi } from "../../shared/api.ts";

declare global {
	interface Window {
		/** Core's messages and events, from the preload. */
		backyard: BackyardApi;
	}

	/** The commit the app was built from, set by electron.vite.config.ts. */
	const __BACKYARD_COMMIT__: string;
}

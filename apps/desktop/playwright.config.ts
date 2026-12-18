import { defineConfig, devices } from "@playwright/test";

/**
 * Where the tests' build of the window is served. A fixed port, and the
 * server must not move to another one: Playwright would then test whatever
 * else answers there, such as another checkout's server.
 */
const PORT = 5179;
const URL = `http://127.0.0.1:${PORT}`;

/**
 * The window's tests: the React window in Chromium, the browser inside
 * Electron, with the preload's API reaching the real core on in-memory
 * adapters in the tests' own process (see e2e/fixtures.ts).
 */
export default defineConfig({
	testDir: "e2e",
	testMatch: "*.e2e.ts",
	forbidOnly: Boolean(process.env.CI),
	reporter: process.env.CI ? [["list"], ["github"]] : "list",
	// One time zone wherever the tests run, so the times the window shows are
	// the same on the Mac and in CI.
	use: { baseURL: URL, timezoneId: "UTC", trace: "retain-on-failure" },
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
	webServer: {
		// A build, not Vite's dev server: the dev server loads every module of
		// core's entry in the browser, Node adapters included, where the build
		// keeps only the message schemas the preload's API uses, as the preload's
		// build does.
		//
		// Playwright stops the server when it ends on its own or on Ctrl+C, but
		// not when it is killed, by SIGTERM for one: the server would keep the
		// port, and every later run would stop at it. So the server also stops
		// once Playwright is gone: in the background, `cat` reads the pipe
		// Playwright holds open on the command's stdin (as fd 3, because a
		// background command's own stdin is /dev/null) until it closes, then
		// `kill 0` stops the process group Playwright made for the server.
		command: `vp build e2e && exec 3<&0 && { { cat <&3 > /dev/null; kill 0; } & vp preview e2e --host 127.0.0.1 --port ${PORT} --strictPort; }`,
		url: URL,
		// Never test a server that is already running: it may be another
		// checkout's. Playwright stops when the port is taken.
		reuseExistingServer: false,
	},
});

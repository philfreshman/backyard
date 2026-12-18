import { execFileSync } from "node:child_process";
import { defineConfig } from "electron-vite";

/**
 * The window's Content Security Policy: its own scripts, styles and fonts,
 * nothing from anywhere else, and no inline code.
 */
const CONTENT_SECURITY_POLICY = [
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"font-src 'self'",
	"img-src 'self'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

/**
 * The same for `bun run app:dev`, where Vite's dev server puts styles in
 * inline `<style>` tags and reloads the page over a WebSocket.
 */
const DEV_CONTENT_SECURITY_POLICY = [
	CONTENT_SECURITY_POLICY.replace(
		"style-src 'self'",
		"style-src 'self' 'unsafe-inline'",
	),
	"connect-src 'self' ws://localhost:*",
].join("; ");

/** The id that stands for every native module, which the app leaves out. */
const NO_NATIVE_MODULE = "\0backyard:no-native-module";

/**
 * Leaves out the native `.node` files of core's dependencies: ssh2's
 * `sshcrypto.node` and `cpufeatures.node`, which dockerode brings for
 * Docker over SSH, which Backyard never uses. ssh2 loads them in a `try`
 * and falls back to JavaScript, so a module that throws takes their place,
 * and the app needs no native module built for Electron. The window's test
 * build (e2e/vite.config.ts) needs it too: the preload's API it puts in
 * the page imports core's message schemas.
 */
export const leaveOutNativeModules = {
	name: "backyard:leave-out-native-modules",
	enforce: "pre" as const,
	resolveId: (id: string) => (id.endsWith(".node") ? NO_NATIVE_MODULE : null),
	load: (id: string) =>
		id === NO_NATIVE_MODULE
			? 'throw new Error("Backyard is built without native modules");'
			: null,
};

export default defineConfig({
	main: {
		plugins: [leaveOutNativeModules],
		build: {
			// One bundle with core in it: core is TypeScript source, and its
			// dependencies are installed for core, not for this app. Electron and
			// Node's own modules stay outside.
			externalizeDeps: false,
		},
	},
	preload: {
		plugins: [leaveOutNativeModules],
		build: {
			// A sandboxed preload cannot load modules: one CommonJS file with its
			// dependencies (core's message schemas, zod) inside.
			externalizeDeps: false,
			rolldownOptions: {
				output: { format: "cjs", entryFileNames: "[name].cjs" },
			},
		},
	},
	renderer: {
		define: { __BACKYARD_COMMIT__: JSON.stringify(buildCommit()) },
		build: {
			// Fonts as files, never as `data:` URLs, which the policy refuses.
			assetsInlineLimit: 0,
			rolldownOptions: {
				onLog: (level, log, handler) => {
					// React's libraries mark their modules "use client", which means
					// nothing in a bundle for the browser.
					if (log.code === "MODULE_LEVEL_DIRECTIVE") return;
					handler(level, log);
				},
			},
		},
		plugins: [
			{
				name: "backyard:content-security-policy",
				transformIndexHtml: (html, context) =>
					html.replace(
						"%CONTENT_SECURITY_POLICY%",
						context.server
							? DEV_CONTENT_SECURITY_POLICY
							: CONTENT_SECURITY_POLICY,
					),
			},
		],
	},
});

/**
 * The commit the app is built from, with `-dirty` when tracked files have
 * changes the commit does not hold; `unknown` outside a git checkout.
 */
function buildCommit(): string {
	try {
		return execFileSync(
			"git",
			["describe", "--always", "--dirty", "--exclude=*"],
			{ encoding: "utf8" },
		).trim();
	} catch {
		return "unknown";
	}
}

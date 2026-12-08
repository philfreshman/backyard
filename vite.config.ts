import { defineConfig } from "vite-plus";

export default defineConfig({
	fmt: {
		useTabs: true,
		printWidth: 80,
		singleQuote: false,
		trailingComma: "all",
		sortImports: { newlinesBetween: false },
		ignorePatterns: ["**/*.md", ".claude/", ".github/", "docs/"],
	},
	lint: {
		plugins: ["typescript", "unicorn", "oxc"],
		categories: {
			correctness: "error",
		},
		env: {
			builtin: true,
			node: true,
		},
		rules: {
			"vite-plus/prefer-vite-plus-imports": "error",
		},
		options: {
			typeAware: true,
			typeCheck: true,
		},
		jsPlugins: [
			{
				name: "vite-plus",
				specifier: "vite-plus/oxlint-plugin",
			},
		],
	},
	// `vp test` at the root runs every workspace package as its own project,
	// and each action's and each script folder's tests as one more.
	test: {
		projects: ["packages/*", "apps/*", "actions/*", "scripts/*"],
	},
});

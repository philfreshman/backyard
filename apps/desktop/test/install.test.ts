import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, test } from "vite-plus/test";

const installScript = fileURLToPath(new URL("../install.sh", import.meta.url));

/**
 * The commands install.sh runs, as stand-ins on the PATH. `security` prints
 * the keychain's code signing identities from the file `identities`, or
 * fails when SECURITY_FAILS is set. `bun`
 * writes its arguments and the CSC_NAME it got to `build`, then makes the
 * app where electron-builder puts it. `pgrep` finds no running app, and
 * `ditto` copies as `cp -R` does, so the tests run on Linux too.
 */
const fakes = {
	security: `#!/usr/bin/env bash
if [[ -n "\${SECURITY_FAILS:-}" ]]; then
  echo "security: cannot read the keychain" >&2
  exit 1
fi
cat "$FAKES/identities"
`,
	bun: `#!/usr/bin/env bash
printf '%s\\n' "$*" "CSC_NAME=\${CSC_NAME:-}" > "$FAKES/build"
mkdir -p "$3/dist/mac-arm64/Backyard.app"
`,
	pgrep: `#!/usr/bin/env bash
exit 1
`,
	ditto: `#!/usr/bin/env bash
cp -R "$1" "$2"
`,
};

const adHocOptions = "-c.mac.identity=- -c.mac.hardenedRuntime=false";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "app-install-"));
	mkdirSync(join(root, "apps/desktop"), { recursive: true });
	copyFileSync(installScript, join(root, "apps/desktop/install.sh"));
	mkdirSync(join(root, "fakes"));
	for (const [name, script] of Object.entries(fakes)) {
		writeFileSync(join(root, "fakes", name), script);
		chmodSync(join(root, "fakes", name), 0o755);
	}
	mkdirSync(join(root, "Applications"));
});

/**
 * What `security find-identity -v -p codesigning` prints for `names`, each
 * a certificate of its own, with its own hash.
 */
function findIdentityOutput(names: string[]): string {
	const lines = names.map(
		(name, index) =>
			`  ${index + 1}) ${String(index + 1).repeat(40)} "${name}"`,
	);
	return [...lines, `     ${names.length} valid identities found`, ""].join(
		"\n",
	);
}

/**
 * Runs install.sh in a copy of the repo's layout, with the keychain holding
 * the code signing identities `identities` and with `env` set.
 */
function install(identities: string[], env: Record<string, string> = {}) {
	writeFileSync(join(root, "fakes/identities"), findIdentityOutput(identities));
	const {
		CSC_NAME: _name,
		CSC_IDENTITY_AUTO_DISCOVERY: _discovery,
		...inherited
	} = process.env;
	const result = spawnSync("bash", [join(root, "apps/desktop/install.sh")], {
		env: {
			...inherited,
			PATH: `${join(root, "fakes")}:${process.env.PATH}`,
			FAKES: join(root, "fakes"),
			BACKYARD_APPS_DIR: join(root, "Applications"),
			...env,
		},
		encoding: "utf8",
	});
	const build = join(root, "fakes/build");
	const [buildArgs, cscName] = existsSync(build)
		? readFileSync(build, "utf8").split("\n")
		: [];
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
		/** The arguments `bun` got, or `undefined` when nothing was built. */
		buildArgs,
		cscName,
		installed: existsSync(join(root, "Applications/Backyard.app")),
	};
}

describe("install.sh signing", () => {
	test("signs ad hoc without the hardened runtime when the keychain has no Developer ID Application certificate, and says so", () => {
		const run = install(["Apple Development: Jane Doe (ABCDE12345)"]);

		expect(run.status).toBe(0);
		expect(run.stderr).toContain(
			"No Developer ID Application certificate found; signing ad hoc. macOS will ask for the keychain item after this install.\n",
		);
		expect(run.buildArgs).toBe(
			`run --cwd ${root}/apps/desktop build ${adHocOptions}`,
		);
		expect(run.installed).toBe(true);
	});

	test("signs ad hoc, and still installs, when security cannot read the keychain", () => {
		const run = install(["Developer ID Application: Jane Doe (ABCDE12345)"], {
			SECURITY_FAILS: "1",
		});

		expect(run.status).toBe(0);
		expect(run.stderr).toContain(
			"No Developer ID Application certificate found; signing ad hoc.",
		);
		expect(run.buildArgs).toBe(
			`run --cwd ${root}/apps/desktop build ${adHocOptions}`,
		);
		expect(run.installed).toBe(true);
	});

	test("signs with the Developer ID Application certificate, under the hardened runtime, when the keychain has one", () => {
		const run = install([
			"Apple Development: Jane Doe (ABCDE12345)",
			"Developer ID Application: Jane Doe (ABCDE12345)",
		]);

		expect(run.status).toBe(0);
		expect(run.stdout).toContain(
			"Signing with the Developer ID Application certificate in the keychain.\n",
		);
		expect(run.stderr).toBe("");
		expect(run.buildArgs).toBe(`run --cwd ${root}/apps/desktop build`);
		expect(run.installed).toBe(true);
	});

	test("stops before the build when the keychain has more than one Developer ID Application certificate and CSC_NAME names none", () => {
		const run = install([
			"Developer ID Application: Jane Doe (ABCDE12345)",
			"Developer ID Application: Jane Doe (FGHIJ67890)",
		]);

		expect(run.status).toBe(1);
		expect(run.stderr).toContain(
			"The keychain has 2 Developer ID Application certificates. Set CSC_NAME to the one to sign with",
		);
		expect(run.buildArgs).toBeUndefined();
		expect(run.installed).toBe(false);
	});

	test("signs with the Developer ID Application certificate when the keychain holds two under one name, as after a renewal", () => {
		const run = install([
			"Developer ID Application: Jane Doe (ABCDE12345)",
			"Developer ID Application: Jane Doe (ABCDE12345)",
		]);

		expect(run.status).toBe(0);
		expect(run.stdout).toContain(
			"Signing with the Developer ID Application certificate in the keychain.\n",
		);
		expect(run.buildArgs).toBe(`run --cwd ${root}/apps/desktop build`);
		expect(run.installed).toBe(true);
	});

	test("leaves the choice to CSC_NAME when it is set, whatever the keychain holds", () => {
		const run = install(
			[
				"Developer ID Application: Jane Doe (ABCDE12345)",
				"Developer ID Application: Jane Doe (FGHIJ67890)",
			],
			{ CSC_NAME: "Jane Doe (FGHIJ67890)" },
		);

		expect(run.status).toBe(0);
		expect(run.stdout).toContain(
			"Signing with the Developer ID Application certificate CSC_NAME names.\n",
		);
		expect(run.buildArgs).toBe(`run --cwd ${root}/apps/desktop build`);
		expect(run.cscName).toBe("CSC_NAME=Jane Doe (FGHIJ67890)");
		expect(run.installed).toBe(true);
	});

	test("signs ad hoc, and says why, when CSC_IDENTITY_AUTO_DISCOVERY=false turns the lookup off", () => {
		const run = install(["Developer ID Application: Jane Doe (ABCDE12345)"], {
			CSC_IDENTITY_AUTO_DISCOVERY: "false",
		});

		expect(run.status).toBe(0);
		expect(run.stderr).toContain(
			"CSC_IDENTITY_AUTO_DISCOVERY is false, so no Developer ID Application certificate is looked for; signing ad hoc. macOS will ask for the keychain item after this install.\n",
		);
		expect(run.buildArgs).toBe(
			`run --cwd ${root}/apps/desktop build ${adHocOptions}`,
		);
		expect(run.installed).toBe(true);
	});
});

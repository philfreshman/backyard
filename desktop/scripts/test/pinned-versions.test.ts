import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, onTestFinished } from "vitest";

const CHECK = fileURLToPath(new URL("../../../.github/check-pinned-versions.mjs", import.meta.url));
const COMMIT = "0c5077e51419868618aeaa5fe8019c62421857d6";

let repository: string;

beforeEach(() => {
    repository = mkdtempSync(join(tmpdir(), "backyard-pins-"));
    onTestFinished(() => rmSync(repository, { recursive: true, force: true }));
    packageFile("package.json", { workspaces: ["worker"] });
    packageFile("worker/package.json", { devDependencies: { vitest: "5.1.2" } });
    workflow(`- uses: actions/checkout@${COMMIT} # v7.0.1`);
});

it("accepts exact versions, commits and steps of this repository", () => {
    packageFile("worker/package.json", {
        dependencies: { unenv: "2.0.0-rc.24", shared: "workspace:*" },
    });
    workflow(`- uses: ./.steps\n- uses: actions/checkout@${COMMIT} # v7.0.1`);

    expect(check()).toEqual({ exitCode: 0, problems: "" });
});

it.each(["^5.1.2", "~5.1.2", ">=5", "5.x", "5", "*", "latest"])("rejects vitest %s", (range) => {
    packageFile("worker/package.json", { devDependencies: { vitest: range } });

    const { exitCode, problems } = check();

    expect(exitCode).toBe(1);
    expect(problems).toContain(`worker/package.json: vitest "${range}"`);
});

it("also looks at the package file of the repository itself", () => {
    packageFile("package.json", { workspaces: ["worker"], dependencies: { vite: "^8.4.4" } });

    expect(check().problems).toContain('package.json: vite "^8.4.4"');
});

it.each([
    ["a tag", "actions/checkout@v7"],
    ["a quoted tag", '"actions/checkout@v7"'],
    ["a short commit ID", "actions/checkout@0c5077e # v7.0.1"],
    ["a commit without its version", `actions/checkout@${COMMIT}`],
])("rejects a step with %s", (_, step) => {
    workflow(`- name: Get the code\n  uses: ${step}`);

    const { exitCode, problems } = check();

    expect(exitCode).toBe(1);
    expect(problems).toContain(`.github/workflows/ci.yml:2: ${step}`);
});

function packageFile(path: string, content: object) {
    write(path, JSON.stringify(content));
}

function workflow(content: string) {
    write(".github/workflows/ci.yml", content);
}

function write(path: string, content: string) {
    const file = join(repository, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
}

function check() {
    const { status, stderr } = spawnSync(process.execPath, [CHECK], {
        cwd: repository,
        encoding: "utf8",
    });
    return { exitCode: status, problems: stderr };
}

// Fails if a package or a workflow step could change without a change in this repository: a range such as
// `^1.2.0` picks up later versions, and a tag such as `v7` can be moved to other code.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const WORKFLOWS = ".github/workflows";
/** Not `peerDependencies`: those say what a package works with, and are meant to be ranges. */
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
const FROM_THIS_REPOSITORY = "workspace:";
/** The version behind the commit is for people, who can't tell it from the ID. */
const PINNED_STEP = /^[^@\s]+@([0-9a-f]{40}|[0-9a-f]{64}) # v\d\S*$/;
const LOCAL_STEP = /^\.\//;

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function packageFiles() {
    const { workspaces = [] } = readJson("package.json");
    return ["package.json", ...workspaces.map((folder) => join(folder, "package.json"))];
}

function unpinnedPackages(path) {
    const content = readJson(path);
    return DEPENDENCY_FIELDS.flatMap((field) => Object.entries(content[field] ?? {}))
        .filter(([, version]) => !isPinned(version))
        .map(([name, version]) => `${path}: ${name} "${version}"`);
}

function isPinned(version) {
    return EXACT_VERSION.test(version) || version.startsWith(FROM_THIS_REPOSITORY);
}

function workflowFiles() {
    if (!existsSync(WORKFLOWS)) return [];
    return readdirSync(WORKFLOWS)
        .filter((name) => /\.ya?ml$/.test(name))
        .map((name) => join(WORKFLOWS, name));
}

function unpinnedSteps(path) {
    return readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, index) => {
            const step = /^\s*(?:- )?uses:\s*(.+?)\s*$/.exec(line)?.[1];
            if (!step || LOCAL_STEP.test(step) || PINNED_STEP.test(step)) return [];
            return [`${path}:${index + 1}: ${step}`];
        });
}

const problems = [
    ...packageFiles().flatMap(unpinnedPackages),
    ...workflowFiles().flatMap(unpinnedSteps),
];
if (problems.length > 0) {
    console.error("Pin these: packages to an exact version, steps to a commit ID and `# v1.2.3`.");
    console.error(problems.join("\n"));
    process.exitCode = 1;
}

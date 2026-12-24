// Fails if a package has a range such as `^1.2.0`, because a later install could then pick a newer version
// than the one that was tested.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Not `peerDependencies`: those say what a package works with, and are meant to be ranges. */
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.-]+)?(\+[\w.-]+)?$/;
const FROM_THIS_REPOSITORY = "workspace:";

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

const problems = packageFiles().flatMap(unpinnedPackages);
if (problems.length > 0) {
    console.error("Pin these packages to an exact version:");
    console.error(problems.join("\n"));
    process.exitCode = 1;
}

// Copies the hook next to this file into the git folder. It runs with every `bun install`, so it must
// never fail one.
//
// Not with `core.hooksPath`: git would then run whatever hooks the checked-out branch has, and a pull
// request from a fork could bring its own.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HOOK = "pre-push";
const EXECUTABLE = 0o755;
/** Tells our copy from somebody's own hook. Older copies go on with `pnpm install`. */
const MARKER = "# Backyard's secret scan, put here by ";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();

/** At once, because a push may be reading the old copy. */
function replaceFile(path, content) {
    const unfinished = `${path}.${process.pid}.new`;
    writeFileSync(unfinished, content, { mode: EXECUTABLE });
    renameSync(unfinished, path);
}

function switchOnHook() {
    // Asking git instead would find the repository around a copy that has none itself.
    if (!existsSync(".git")) return;

    const hooksFolder = git("rev-parse", "--git-path", "hooks");
    const installed = join(hooksFolder, HOOK);
    const current = existsSync(installed) ? readFileSync(installed, "utf8") : undefined;
    const choseOwnFolder = git("config", "--default", "", "--get", "core.hooksPath") !== "";
    if (choseOwnFolder || (current !== undefined && !current.includes(MARKER))) {
        console.log("Left your own git hooks as they are. The secret scan before a push is off.");
        return;
    }

    const wanted = readFileSync(new URL(HOOK, import.meta.url), "utf8");
    if (current === wanted) return;
    mkdirSync(hooksFolder, { recursive: true });
    replaceFile(installed, wanted);
    console.log(`Switched on the secret scan before a push: ${installed}`);
}

try {
    switchOnHook();
} catch (error) {
    console.log(`Couldn't switch on the secret scan before a push: ${error.message}`);
}

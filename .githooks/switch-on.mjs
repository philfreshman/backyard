// Makes git use the hooks in this folder. It runs with every `pnpm install`, so it must never fail one.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";

// Relative, because all worktrees of a clone share the setting: git looks for the folder in each of
// them, and runs no hooks where it is missing.
const HOOKS_FOLDER = ".githooks";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();

function hasHooksInGitFolder() {
  const folder = git("rev-parse", "--git-path", "hooks");
  return existsSync(folder) && readdirSync(folder).some((name) => !name.endsWith(".sample"));
}

function switchOnHooks() {
  // Asking git instead would find the repository around a copy that has none itself.
  if (!existsSync(".git")) return;

  const hooksPath = git("config", "--default", "", "--get", "core.hooksPath");
  if (hooksPath === HOOKS_FOLDER) return;
  if (hooksPath !== "" || hasHooksInGitFolder()) {
    console.log(`Left your own git hooks as they are. This repository's are in ${HOOKS_FOLDER}.`);
    return;
  }
  git("config", "--local", "core.hooksPath", HOOKS_FOLDER);
  console.log(`Switched on the git hooks in ${HOOKS_FOLDER} (git config core.hooksPath).`);
}

try {
  switchOnHooks();
} catch (error) {
  console.log(`Couldn't switch on the git hooks: ${error.message}`);
}

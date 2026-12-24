import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";

const HOOKS = fileURLToPath(new URL("../../../.githooks", import.meta.url));
const SYSTEM_TOOLS = "/usr/bin:/bin";

/** What ggshield ends with, from its own `ExitCode`. */
const NOTHING_FOUND = 0;
const SECRET_FOUND = 1;
const NOT_SIGNED_IN = 3;
const SERVER_UNAVAILABLE = 4;
const UNEXPECTED_ERROR = 128;

let folder: string;
let tools: string;
let repository: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "backyard-hooks-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  tools = join(folder, "tools");
  mkdirSync(tools);
  // A folder of its own for git, because the real ggshield may be installed right next to it.
  symlinkSync(pathOf("git"), join(tools, "git"));

  repository = join(folder, "repository");
  git(folder, "init", "--quiet", "--bare", "remote.git");
  git(folder, "init", "--quiet", "--initial-branch=main", "repository");
  git(repository, "remote", "add", "origin", join(folder, "remote.git"));
  commit("first");
});

function pathOf(command: string): string {
  return spawnSync("/bin/sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).stdout.trim();
}

/** Runs a command without the developer's git settings, and without those git gives its own hooks. */
function run(command: string, args: string[], cwd: string) {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: [tools, SYSTEM_TOOLS].join(delimiter),
      HOME: folder,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Octo",
      GIT_AUTHOR_EMAIL: "octo@example.com",
      GIT_COMMITTER_NAME: "Octo",
      GIT_COMMITTER_EMAIL: "octo@example.com",
    },
  });
  return { ok: status === 0, output: stdout + stderr };
}

function git(cwd: string, ...args: string[]): string {
  const { ok, output } = run("git", args, cwd);
  if (!ok) throw new Error(`git ${args.join(" ")}: ${output}`);
  return output.trim();
}

function commit(text: string): void {
  appendFileSync(join(repository, "notes.txt"), `${text}\n`);
  git(repository, "add", "notes.txt");
  git(repository, "commit", "--quiet", "--message", text);
}

const push = (...args: string[]) => run("git", ["push", ...args], repository);
const remoteBranches = () =>
  git(join(folder, "remote.git"), "branch", "--format=%(refname:short)")
    .split("\n")
    .filter(Boolean);

function addTool(name: string, script: string): void {
  writeFileSync(join(tools, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(tools, name), 0o755);
}

/** A ggshield that writes down what it was asked, and ends as told. Like the real one it reads one line. */
function fakeGgshield(exitCode: number, { secretIn = "" } = {}): void {
  addTool(
    "ggshield",
    `[ "$1" = "--version" ] && exit 0
read -r input
printf '%s | %s\\n' "$*" "$input" >> '${join(folder, "scans")}'
echo "ggshield says ${exitCode}"
case "$input" in *"${secretIn}"*) exit ${exitCode};; esac`,
  );
}

const scans = () => {
  const file = join(folder, "scans");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};

// The hook is a shell script, and the fake tools are too.
describe.skipIf(process.platform === "win32")("the hook before a push", () => {
  beforeEach(() => {
    cpSync(HOOKS, join(repository, ".githooks"), { recursive: true });
    git(repository, "config", "core.hooksPath", ".githooks");
  });

  it("stops the push when ggshield finds a secret, and shows what it says", () => {
    fakeGgshield(SECRET_FOUND);

    const { ok, output } = push("origin", "main");

    expect(ok).toBe(false);
    expect(output).toContain("ggshield says 1");
    expect(remoteBranches()).toEqual([]);
  });

  it("pushes when nothing is found, and gives ggshield what git gives the hook", () => {
    fakeGgshield(NOTHING_FOUND);
    const head = git(repository, "rev-parse", "HEAD");
    const noCommit = "0".repeat(head.length);

    expect(push("origin", "main").ok).toBe(true);

    expect(remoteBranches()).toEqual(["main"]);
    expect(scans()).toEqual([
      `secret scan pre-push origin ${join(folder, "remote.git")} | refs/heads/main ${head} refs/heads/main ${noCommit}`,
    ]);
  });

  it("scans every branch of a push, because ggshield itself reads only the first", () => {
    git(repository, "branch", "another");
    fakeGgshield(SECRET_FOUND, { secretIn: "refs/heads/main" });

    expect(push("origin", "another", "main").ok).toBe(false);

    expect(scans()).toHaveLength(2);
    expect(remoteBranches()).toEqual([]);
  });

  it("deletes a branch without a scan", () => {
    fakeGgshield(NOTHING_FOUND);
    push("origin", "main", "main:old");
    fakeGgshield(SECRET_FOUND);
    const scansBefore = scans();

    expect(push("origin", "--delete", "old").ok).toBe(true);

    expect(remoteBranches()).toEqual(["main"]);
    expect(scans()).toEqual(scansBefore);
  });

  it("pushes from a worktree and from a checkout without the hooks folder", () => {
    fakeGgshield(SECRET_FOUND);
    const worktree = join(folder, "worktree");
    git(repository, "worktree", "add", "--quiet", "-b", "side", worktree);

    expect(run("git", ["push", "origin", "side"], worktree).ok).toBe(true);
    expect(scans()).toEqual([]);

    cpSync(HOOKS, join(worktree, ".githooks"), { recursive: true });
    expect(run("git", ["push", "origin", "side:again"], worktree).ok).toBe(false);
    expect(scans()).toHaveLength(1);
  });

  describe("lets the push through with one line", () => {
    const skippedLines = (output: string) =>
      output.split("\n").filter((line) => line.includes("Secret scan skipped"));

    it("when ggshield isn't installed", () => {
      const { ok, output } = push("origin", "main");

      expect(ok).toBe(true);
      expect(skippedLines(output)).toEqual([
        "Secret scan skipped: ggshield isn't installed. README.md says how to set it up, under Development.",
      ]);
    });

    it.each([
      [NOT_SIGNED_IN, "ggshield isn't signed in"],
      [SERVER_UNAVAILABLE, "GitGuardian can't be reached"],
      [UNEXPECTED_ERROR, "ggshield failed with exit code 128"],
    ])("when ggshield ends with %i: %s", (exitCode, reason) => {
      git(repository, "branch", "another");
      fakeGgshield(exitCode);

      const { ok, output } = push("origin", "main", "another");

      expect(ok).toBe(true);
      expect(remoteBranches()).toEqual(["another", "main"]);
      expect(skippedLines(output)).toEqual([expect.stringContaining(reason)]);
      expect(output).not.toContain("ggshield says");
    });

    it("when ggshield is broken, which looks like a finding to the shell", () => {
      addTool("ggshield", "echo 'ModuleNotFoundError' >&2; exit 1");

      const { ok, output } = push("origin", "main");

      expect(ok).toBe(true);
      expect(skippedLines(output)).toEqual([expect.stringContaining("ggshield doesn't start")]);
    });
  });
});

describe("switching the hooks on with pnpm install", () => {
  const switchOn = (cwd = repository) => run(process.execPath, [join(HOOKS, "switch-on.mjs")], cwd);
  const hooksPath = () => git(repository, "config", "--default", "", "core.hooksPath");

  it("makes git use the hooks folder, and says so once", () => {
    expect(switchOn().output).toContain("Switched on the git hooks");
    expect(switchOn()).toEqual({ ok: true, output: "" });

    expect(hooksPath()).toBe(".githooks");
  });

  it("switches them on for the whole clone from a worktree", () => {
    const worktree = join(folder, "worktree");
    git(repository, "worktree", "add", "--quiet", worktree);

    expect(switchOn(worktree).ok).toBe(true);

    expect(hooksPath()).toBe(".githooks");
  });

  it("leaves a hooks folder alone that somebody already chose", () => {
    git(repository, "config", "core.hooksPath", "/my/hooks");

    const { ok, output } = switchOn();

    expect(ok).toBe(true);
    expect(output).toContain("your own git hooks");
    expect(hooksPath()).toBe("/my/hooks");
  });

  it("doesn't switch off hooks that somebody already has in .git/hooks", () => {
    writeFileSync(join(repository, ".git/hooks/pre-commit"), "#!/bin/sh\n");

    const { ok, output } = switchOn();

    expect(ok).toBe(true);
    expect(output).toContain("your own git hooks");
    expect(hooksPath()).toBe("");
  });

  it("does nothing in a copy without .git, even inside another repository", () => {
    const copy = join(repository, "copy");
    mkdirSync(copy);

    expect(switchOn(copy)).toEqual({ ok: true, output: "" });

    expect(hooksPath()).toBe("");
  });

  it("doesn't make the install fail when git doesn't work", () => {
    rmSync(join(repository, ".git"), { recursive: true });
    writeFileSync(join(repository, ".git"), "gitdir: /gone\n");

    const { ok, output } = switchOn();

    expect(ok).toBe(true);
    expect(output).toContain("Couldn't switch on the git hooks");
  });
});

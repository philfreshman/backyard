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
/** What the shell makes of the signal that ends a scan at the time limit. */
const STOPPED_BY_ALARM = 142;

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
  // The commit IDs of this repository have 64 characters too.
  git(folder, "init", "--quiet", "--object-format=sha256", "--bare", "remote.git");
  git(folder, "init", "--quiet", "--object-format=sha256", "--initial-branch=main", "repository");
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

/** A ggshield that writes down the commits it would scan, found as the real one does, and ends as told. */
function fakeGgshield(exitCode: number, says = `ggshield says ${exitCode}`): void {
  addTool(
    "ggshield",
    `[ "$1 $2 $3" = "secret scan commit-range" ] || exit 2
echo run >> '${join(folder, "runs")}'
git rev-list --reverse $4 -- >> '${join(folder, "scanned")}'
echo '${says}'
exit ${exitCode}`,
  );
}

const linesOf = (name: string) => {
  const file = join(folder, name);
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};
const runs = () => linesOf("runs").length;
const scannedCommits = () => linesOf("scanned");
const head = () => git(repository, "rev-parse", "HEAD");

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
    expect(output).toContain("Push stopped");
    expect(remoteBranches()).toEqual([]);
  });

  it("pushes when nothing is found, and scans each commit once", () => {
    fakeGgshield(NOTHING_FOUND);
    const first = head();
    expect(push("origin", "main").ok).toBe(true);
    commit("second");
    expect(push("origin", "main").ok).toBe(true);

    expect(remoteBranches()).toEqual(["main"]);
    expect(scannedCommits()).toEqual([first, head()]);
  });

  it("leaves out merged commits that GitHub already has", () => {
    push("origin", "main");
    git(repository, "switch", "--quiet", "--create", "side");
    git(repository, "commit", "--quiet", "--allow-empty", "--message", "on the side");
    const side = head();
    push("origin", "side");
    git(repository, "switch", "--quiet", "main");
    commit("an old finding");
    push("origin", "main");
    git(repository, "switch", "--quiet", "side");
    git(repository, "merge", "--quiet", "--no-edit", "main");
    fakeGgshield(NOTHING_FOUND);

    expect(push("origin", "side").ok).toBe(true);

    expect(scannedCommits()).toEqual([head()]);
    expect(scannedCommits()).not.toContain(side);
  });

  it("scans all branches of a push in one go", () => {
    git(repository, "switch", "--quiet", "--create", "another");
    commit("second");
    fakeGgshield(SECRET_FOUND);

    expect(push("origin", "main", "another").ok).toBe(false);

    expect(runs()).toBe(1);
    expect(scannedCommits()).toHaveLength(2);
    expect(remoteBranches()).toEqual([]);
  });

  it("doesn't scan when a push brings no new commits", () => {
    push("origin", "main", "main:old");
    fakeGgshield(SECRET_FOUND);

    expect(push("origin", "--delete", "old").ok).toBe(true);
    expect(push("origin", "main:new").ok).toBe(true);

    expect(remoteBranches()).toEqual(["main", "new"]);
    expect(runs()).toBe(0);
  });

  it("pushes from a worktree and from a checkout without the hooks folder", () => {
    fakeGgshield(SECRET_FOUND);
    const worktree = join(folder, "worktree");
    git(repository, "worktree", "add", "--quiet", "-b", "side", worktree);

    expect(run("git", ["push", "origin", "side"], worktree).ok).toBe(true);
    expect(runs()).toBe(0);

    cpSync(HOOKS, join(worktree, ".githooks"), { recursive: true });
    git(worktree, "commit", "--quiet", "--allow-empty", "--message", "second");
    expect(run("git", ["push", "origin", "side"], worktree).ok).toBe(false);
    expect(runs()).toBe(1);
  });

  describe("lets the push through and says why", () => {
    it("when ggshield isn't installed", () => {
      const { ok, output } = push("origin", "main");

      expect(ok).toBe(true);
      expect(output).toContain("Secret scan skipped: ggshield isn't installed");
    });

    it.each([
      [NOT_SIGNED_IN, "ggshield isn't signed in"],
      [SERVER_UNAVAILABLE, "GitGuardian can't be reached"],
      [STOPPED_BY_ALARM, "GitGuardian took too long"],
    ])("when ggshield ends with %i: %s", (exitCode, reason) => {
      fakeGgshield(exitCode);

      const { ok, output } = push("origin", "main");

      expect(ok).toBe(true);
      expect(remoteBranches()).toEqual(["main"]);
      expect(output).toContain(`Secret scan skipped: ${reason}`);
      expect(output).not.toContain("ggshield says");
    });

    it("when ggshield fails in another way, with its own words, such as a used up quota", () => {
      fakeGgshield(UNEXPECTED_ERROR, "no more API calls available");

      const { ok, output } = push("origin", "main");

      expect(ok).toBe(true);
      expect(output).toContain("no more API calls available");
      expect(output).toContain("Secret scan skipped: ggshield failed");
    });

    it("when ggshield crashes, which has the exit code of a finding", () => {
      fakeGgshield(SECRET_FOUND, "Traceback (most recent call last):");

      const { ok, output } = push("origin", "main");

      expect(ok).toBe(true);
      expect(output).toContain("Secret scan skipped: ggshield failed");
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

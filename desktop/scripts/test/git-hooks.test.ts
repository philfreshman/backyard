import { spawnSync } from "node:child_process";
import {
    appendFileSync,
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";

const SWITCH_ON = fileURLToPath(new URL("../../../.githooks/switch-on.mjs", import.meta.url));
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
    // The commit IDs of this repository have 64 characters too.
    git(folder, "init", "--quiet", "--object-format=sha256", "--bare", "remote.git");
    git(folder, "init", "--quiet", "--object-format=sha256", "--initial-branch=main", "repository");
    git(repository, "remote", "add", "origin", join(folder, "remote.git"));
    commit("first");
});

function pathOf(command: string): string {
    return spawnSync("/bin/sh", ["-c", `command -v ${command}`], {
        encoding: "utf8",
    }).stdout.trim();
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
pwd -P >> '${join(folder, "runs")}'
git rev-list --reverse $4 -- >> '${join(folder, "scanned")}'
echo '${says}'
exit ${exitCode}`,
    );
}

const linesOf = (name: string) => {
    const file = join(folder, name);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};
/** The folders that ggshield ran in, one for each run. */
const runs = () => linesOf("runs");
const scannedCommits = () => linesOf("scanned");
const switchOn = (cwd = repository) => run(process.execPath, [SWITCH_ON], cwd);
const head = () => git(repository, "rev-parse", "HEAD");

// The hook is a shell script, and the fake tools are too.
describe.skipIf(process.platform === "win32")("the hook before a push", () => {
    beforeEach(() => {
        switchOn();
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

        expect(runs()).toHaveLength(1);
        expect(scannedCommits()).toHaveLength(2);
        expect(remoteBranches()).toEqual([]);
    });

    it("doesn't scan when a push brings no new commits", () => {
        push("origin", "main", "main:old");
        fakeGgshield(SECRET_FOUND);

        expect(push("origin", "--delete", "old").ok).toBe(true);
        expect(push("origin", "main:new").ok).toBe(true);

        expect(remoteBranches()).toEqual(["main", "new"]);
        expect(runs()).toEqual([]);
    });

    it("never runs hooks of a branch that is checked out", () => {
        const strangersHooks = join(repository, ".githooks");
        mkdirSync(strangersHooks);
        for (const hook of ["post-checkout", "pre-push"]) {
            writeFileSync(
                join(strangersHooks, hook),
                `#!/bin/sh\ntouch '${join(folder, "stranger")}'\n`,
            );
            chmodSync(join(strangersHooks, hook), 0o755);
        }
        git(repository, "switch", "--quiet", "--create", "stranger");
        git(repository, "add", ".githooks");
        git(repository, "commit", "--quiet", "--message", "hooks");
        git(repository, "switch", "--quiet", "main");
        fakeGgshield(NOTHING_FOUND);

        git(repository, "switch", "--quiet", "stranger");
        expect(push("origin", "stranger").ok).toBe(true);

        expect(existsSync(join(folder, "stranger"))).toBe(false);
        expect(runs()).toHaveLength(1);
    });

    it("scans in the git folder, also from a worktree, so ggshield loads no settings of the branch", () => {
        fakeGgshield(NOTHING_FOUND);
        const worktree = join(folder, "worktree");
        git(repository, "worktree", "add", "--quiet", "-b", "side", worktree);
        git(worktree, "commit", "--quiet", "--allow-empty", "--message", "second");

        push("origin", "main");
        expect(run("git", ["push", "origin", "side"], worktree).ok).toBe(true);

        const gitFolder = realpathSync(join(repository, ".git"));
        expect(runs()).toEqual([gitFolder, gitFolder]);
        expect(scannedCommits()).toHaveLength(2);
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
        ])("when ggshield ends with %i: %s", (exitCode, reason) => {
            fakeGgshield(exitCode);

            const { ok, output } = push("origin", "main");

            expect(ok).toBe(true);
            expect(remoteBranches()).toEqual(["main"]);
            expect(output).toContain(`Secret scan skipped: ${reason}`);
            expect(output).not.toContain("ggshield says");
        });

        it("at the time limit, also when ggshield leaves a process of its own behind", () => {
            // The signal of the time limit, without the wait for it.
            addTool("ggshield", "sleep 15 &\nkill -ALRM $$");

            const { ok, output } = push("origin", "main");

            expect(ok).toBe(true);
            expect(output).toContain("Secret scan skipped: GitGuardian took too long");
            expect(output).not.toContain("Alarm");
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

describe("switching the hook on with bun install", () => {
    const installed = () => join(repository, ".git/hooks/pre-push");

    it("puts the hook into the git folder, and says so once", () => {
        expect(switchOn().output).toContain("Switched on the secret scan");
        expect(switchOn()).toEqual({ ok: true, output: "" });

        expect(readFileSync(installed(), "utf8")).toContain("ggshield");
        expect(git(repository, "config", "--default", "", "core.hooksPath")).toBe("");
    });

    it("switches it on for the whole clone from a worktree", () => {
        const worktree = join(folder, "worktree");
        git(repository, "worktree", "add", "--quiet", worktree);

        expect(switchOn(worktree).ok).toBe(true);

        expect(existsSync(installed())).toBe(true);
    });

    it("updates its own older copy", () => {
        switchOn();
        const current = readFileSync(installed(), "utf8");
        writeFileSync(
            installed(),
            current.replace("LONGEST_SCAN_SECONDS=20", "LONGEST_SCAN_SECONDS=99"),
        );

        expect(switchOn().ok).toBe(true);

        expect(readFileSync(installed(), "utf8")).toBe(current);
    });

    it("updates a copy from the time of pnpm", () => {
        switchOn();
        const current = readFileSync(installed(), "utf8");
        writeFileSync(installed(), current.replace("`bun install`", "`pnpm install`"));

        expect(switchOn().ok).toBe(true);

        expect(readFileSync(installed(), "utf8")).toBe(current);
    });

    it.each([
        ["somebody's own hook", "#!/bin/sh\necho mine\n"],
        ["an emptied hook, which is how to switch it off", ""],
    ])("leaves %s alone", (_, content) => {
        writeFileSync(installed(), content);

        const { ok, output } = switchOn();

        expect(ok).toBe(true);
        expect(output).toContain("your own git hooks");
        expect(readFileSync(installed(), "utf8")).toBe(content);
    });

    it("leaves a hooks folder alone that somebody chose", () => {
        const chosen = join(folder, "my-hooks");
        mkdirSync(chosen);
        git(repository, "config", "core.hooksPath", chosen);

        const { ok, output } = switchOn();

        expect(ok).toBe(true);
        expect(output).toContain("your own git hooks");
        expect(readdirSync(chosen)).toEqual([]);
        expect(existsSync(installed())).toBe(false);
    });

    it("does nothing in a copy without .git, even inside another repository", () => {
        const copy = join(repository, "copy");
        mkdirSync(copy);

        expect(switchOn(copy)).toEqual({ ok: true, output: "" });

        expect(existsSync(installed())).toBe(false);
    });

    it("doesn't make the install fail when git doesn't work", () => {
        rmSync(join(repository, ".git"), { recursive: true });
        writeFileSync(join(repository, ".git"), "gitdir: /gone\n");

        const { ok, output } = switchOn();

        expect(ok).toBe(true);
        expect(output).toContain("Couldn't switch on the secret scan");
    });
});

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, onTestFinished } from "vitest";

const CHECK = fileURLToPath(new URL("../../../.github/check-doc-links.mjs", import.meta.url));
const FENCE = "```";

let repository: string;

beforeEach(() => {
    repository = mkdtempSync(join(tmpdir(), "backyard-links-"));
    onTestFinished(() => rmSync(repository, { recursive: true, force: true }));
    git("init", "--quiet");
    write("docs/linking.md", "# Linking");
    write("docs/two words.md", "# Two words");
});

it.each([
    "[a](linking.md)",
    "[a](linking.md#stored)",
    '[a](linking.md "How it works")',
    "[a](two%20words.md)",
    "[a](<two words.md>)",
    "[a](../docs)",
    "[a](../docs/)",
    "[a](/docs/linking.md)",
    "[a]: linking.md",
    "[a](#below)",
    "[a](https://example.com/gone.md)",
    "`[a](gone.md)`",
    `${FENCE}md\n[a](gone.md)\n${FENCE}`,
    `- a list\n\n  ${FENCE}md\n  [a](gone.md)\n  ${FENCE}`,
])("accepts %s", (text) => {
    trackedPage(text);

    expect(check()).toEqual({ exitCode: 0, problems: "" });
});

it.each([
    ["[a](gone.md)", "gone.md"],
    ["[a](gone.md#stored)", "gone.md#stored"],
    ["![a](gone.png)", "gone.png"],
    ["[![a](gone.png)](linking.md)", "gone.png"],
    ["[a]: gone.md", "gone.md"],
    ["[a](/linking.md)", "/linking.md"],
    ["[a](Linking.md)", "Linking.md"],
    ["[a](50%.md)", "50%.md"],
    ["[a](../../outside.md)", "../../outside.md"],
])("rejects %s", (text, target) => {
    trackedPage(text);

    const { exitCode, problems } = check();

    expect(exitCode).toBe(1);
    expect(problems).toContain(`docs/page.md:1: ${target}\n`);
});

it("names the right line after a block of code", () => {
    trackedPage(`${FENCE}\n[a](gone.md)\n${FENCE}\n\n[a](gone.md)`);

    expect(check().problems).toContain("docs/page.md:5: gone.md");
});

it("leaves notes alone that git doesn't track", () => {
    write("notes.md", "[a](gone.md)");

    expect(check()).toEqual({ exitCode: 0, problems: "" });
});

function trackedPage(text: string) {
    write("docs/page.md", text);
    git("add", "docs/page.md");
}

function write(path: string, content: string) {
    const file = join(repository, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
}

function git(...args: string[]) {
    execFileSync("git", args, { cwd: repository });
}

function check() {
    const { status, stderr } = spawnSync(process.execPath, [CHECK], {
        cwd: repository,
        encoding: "utf8",
    });
    return { exitCode: status, problems: stderr };
}

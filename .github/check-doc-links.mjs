// Fails if a relative link in a Markdown file points to a file that isn't in the repository, because nothing else
// notices when a page is moved or deleted. Whether the heading behind a `#` exists isn't checked.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
// Git and links use `/` on every platform.
import { dirname, join } from "node:path/posix";

const TRACKED = ["--cached"];
const TRACKED_OR_NEW = ["--cached", "--others", "--exclude-standard"];

/** Up to the closing fence, or to the end of the file without one. */
const FENCED_CODE =
    /^[ \t>]*(?:(?:[-*+]|\d+\.)[ \t]+)*(`{3,}|~{3,})[^`\n]*\n[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t]*$|$(?![\s\S]))/gm;
/** May continue on the next line, but not after an empty one. */
const INLINE_CODE = /(?<![\\`])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])+?(?<!`)\1(?!`)/g;
/** `](target` or `[name]: target`, with the target in `<…>` or with pairs of parentheses. `[^1]:` is a footnote. */
const LINK =
    /(?:\]\(|^[ \t>]*\[(?!\^)[^\]\n]+\]:)[ \t]*(?:<([^<>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))/gm;
const NOT_A_PATH = /^(?:[a-z][a-z\d+.-]*:|\/\/|[?#])/i;
const QUERY_OR_ANCHOR = /[?#].*/;

/**
 * The names as git has them, because macOS also finds `Page.md` as `page.md`, and finds ignored files. A file that is
 * deleted but not yet committed is still in git's list, so the disk is asked as well.
 */
function filesInGit(options) {
    const names = execFileSync("git", ["ls-files", "-z", ...options], { encoding: "utf8" });
    return names.split("\0").filter((name) => name !== "" && existsSync(name));
}

/** Every folder with and without a `/` at the end. The repository itself is `.`. */
function foldersOf(files) {
    const folders = new Set();
    for (const file of files) {
        let folder = file;
        do {
            folder = dirname(folder);
            folders.add(folder).add(`${folder}/`);
        } while (folder !== ".");
    }
    return folders;
}

function relativeLinks(file) {
    const text = withoutCode(readFileSync(file, "utf8"));
    return [...text.matchAll(LINK)]
        .map((match) => ({ file, line: lineAt(text, match.index), target: match[1] ?? match[2] }))
        .filter(({ target }) => !NOT_A_PATH.test(target));
}

/** Leaves spaces and line breaks in place of the code, so that the line numbers stay right. */
function withoutCode(text) {
    const blank = (code) => code.replace(/[^\n]/g, " ");
    return text.replace(FENCED_CODE, blank).replace(INLINE_CODE, blank);
}

function lineAt(text, index) {
    return text.slice(0, index).split("\n").length;
}

/**
 * The path from the root of the repository, or `undefined` if the link has a wrong `%`. A path that leaves the
 * repository keeps its `../` and so is never found, which is right: other checkouts don't have what is there.
 */
function linkedPath({ file, target }) {
    const path = decoded(target.replace(QUERY_OR_ANCHOR, ""));
    return path && join(path.startsWith("/") ? "." : dirname(file), path);
}

function decoded(path) {
    try {
        return decodeURIComponent(path);
    } catch {
        return undefined;
    }
}

// A link may point to a page that is still new. New pages themselves are checked once git tracks them, because until
// then they may be personal notes.
const linkableFiles = filesInGit(TRACKED_OR_NEW);
const linkable = new Set([...linkableFiles, ...foldersOf(linkableFiles)]);
const problems = filesInGit(TRACKED)
    .filter((file) => file.endsWith(".md"))
    .flatMap(relativeLinks)
    .filter((link) => !linkable.has(linkedPath(link)))
    .map(({ file, line, target }) => `${file}:${line}: ${target}`);
if (problems.length > 0) {
    console.error("Correct these links, which don't point to a file or folder in this repository:");
    console.error(problems.join("\n"));
    process.exitCode = 1;
}

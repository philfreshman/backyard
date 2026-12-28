import type { DirectoryEntry } from "./workflow-files";

/**
 * The only file of the root folder that is read, and only in a repository without workflows: it
 * alone says how a project's tests run.
 */
const PACKAGE_JSON = "package.json";
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;

/**
 * The names that say which language a project uses and how it is tested. The app gets to know
 * which of these are there, and nothing about any other file.
 */
const TELLING_NAMES = new Set([
    PACKAGE_JSON,
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    ".yarnrc.yml",
    "bun.lock",
    "bun.lockb",
    ".nvmrc",
    "pyproject.toml",
    "setup.py",
    "requirements.txt",
    ".python-version",
    "Gemfile",
    "Rakefile",
    ".rspec",
    ".ruby-version",
    "go.mod",
    "Cargo.toml",
]);

/** What the app gets to know about the root folder of a repository. */
export interface ProjectFiles {
    /** Which of the telling names are there. */
    files: string[];
    /** The text of package.json. Missing if there is none, it is too large or there are workflows. */
    packageJson?: string;
}

/** Leaves out everything the app doesn't need to know. */
export const tellingFiles = (entries: DirectoryEntry[]): DirectoryEntry[] =>
    entries.filter(({ type, name }) => type === "file" && TELLING_NAMES.has(name));

/** The package.json to read, if there is one of a normal size. */
export const readablePackageJson = (entries: DirectoryEntry[]): DirectoryEntry | undefined =>
    entries.find(({ name, size }) => name === PACKAGE_JSON && size <= MAX_PACKAGE_JSON_BYTES);

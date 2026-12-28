import type { ProjectFiles } from "./project-files";

export const WORKFLOW_FOLDER = ".github/workflows";

// The limits keep one request within what a worker may use: 50 requests to GitHub on Cloudflare's
// free plan, and 128 MB of memory. Real workflows are far below them.
const MAX_FILES = 40;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

type SkipReason = "too_large" | "too_many_files";

/** A workflow file as the desktop app gets it: its text, or why that was left out. */
export type WorkflowFile = { name: string; text: string } | { name: string; skipped: SkipReason };

/** What the app gets to know about a repository's workflows. */
export interface WorkflowFolder {
    /** The branch the files are from, if GitHub names it. */
    defaultBranch?: string;
    files: WorkflowFile[];
    /** Missing if there are workflows and GitHub didn't list the main folder. */
    project?: ProjectFiles;
}

/** An entry of GitHub's directory listing. */
export interface DirectoryEntry {
    type: string;
    name: string;
    size: number;
    sha: string;
}

/** What to do with a file: read its blob, or tell the app why not. */
export type PlannedFile = { name: string; sha: string } | { name: string; skipped: SkipReason };

/** Picks the workflow files out of a listing, up to the limits. */
export function planReads(entries: DirectoryEntry[]): PlannedFile[] {
    let files = 0;
    let bytes = 0;
    return entries.filter(isWorkflow).map(({ name, size, sha }) => {
        if (files >= MAX_FILES) return { name, skipped: "too_many_files" };
        if (size > MAX_FILE_BYTES || bytes + size > MAX_TOTAL_BYTES) {
            return { name, skipped: "too_large" };
        }
        files += 1;
        bytes += size;
        return { name, sha };
    });
}

const isWorkflow = ({ type, name }: DirectoryEntry) => type === "file" && /\.ya?ml$/.test(name);

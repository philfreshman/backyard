import type { CachedImage, ImageDeletion, ImageUpdate } from "../../api";
import { formatBytes } from "../../shared/format-bytes";

const LIST = new Intl.ListFormat("en-GB");
const DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

export const imageName = ({ id, tags }: CachedImage): string =>
    tags.length > 0 ? tags.join(", ") : `Untagged ${id}`;

/** Which repositories use an image, as far as Backyard knows. A workflow file can name it too. */
export function useTexts({ chosenFor, ranFor }: CachedImage, keptDays: number): string[] {
    const texts = [];
    if (chosenFor.length > 0) texts.push(`The image for ${LIST.format(chosenFor)}`);
    if (ranFor.length > 0) {
        texts.push(`Jobs of ${LIST.format(ranFor)} ran in it in the last ${keptDays} days`);
    }
    return texts.length > 0 ? texts : ["No repository is known to use it"];
}

export const lastUseText = (lastUsed: number | null): string =>
    lastUsed === null ? "No use recorded yet" : `Last used ${DATE.format(lastUsed)}`;

/** Engines write an ID with or without the kind of hash in front. */
const hashOf = (id: string): string => id.replace(/^sha256:/, "");

/** One state for all names of an image. Undefined if it has none that can get an update. */
export function updateStateOf(
    { id }: CachedImage,
    updates: ImageUpdate[],
): ImageUpdate["state"] | undefined {
    const states = updates.filter((one) => hashOf(one.id) === hashOf(id)).map(({ state }) => state);
    return (["available", "unknown", "current"] as const).find((state) => states.includes(state));
}

/** At most, since parts that other images share stay on the disk. */
export const freedText = (bytes: number): string => `Freed up to ${formatBytes(bytes)}`;

export function deletionText(name: string, deletion: ImageDeletion): string {
    switch (deletion.name) {
        case "deleted":
            return `Deleted ${name}. ${freedText(deletion.spaceReclaimed)}`;
        case "kept":
            return `${name} stays on the engine: it also has a name that isn't Backyard's, or another image is built on it`;
        case "usedByJobs":
            return `Can't delete ${name}: ${usingJobsText(deletion.jobs)} using it`;
        case "usedByContainer":
            return `Can't delete ${name}: the container ${deletion.container} is using it`;
        case "missing":
            return `${name} is no longer among Backyard's images`;
    }
}

export const updateText = (name: string, isUpdated: boolean): string =>
    isUpdated ? `Updated ${name}` : `Nothing to update for ${name} now`;

type UsingJobs = Extract<ImageDeletion, { name: "usedByJobs" }>["jobs"];

function usingJobsText(jobs: UsingJobs): string {
    const names = jobs.map(({ name, repository }) =>
        repository === null ? `"${name}"` : `"${name}" of ${repository}`,
    );
    return jobs.length === 1
        ? `the job ${LIST.format(names)} is`
        : `the jobs ${LIST.format(names)} are`;
}

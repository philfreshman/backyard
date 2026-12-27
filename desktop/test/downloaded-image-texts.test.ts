import { describe, expect, it } from "vitest";
import type { CachedImage } from "../src/api";
import { deletionText, useTexts } from "../src/features/settings/downloaded-image-texts";

const image = (use: Partial<CachedImage>): CachedImage => ({
    id: "sha256:a",
    tags: ["python:3"],
    size: 1,
    chosenFor: [],
    ranFor: [],
    lastUsed: null,
    ...use,
});

describe("the texts about a downloaded image", () => {
    it("name the repositories that use it", () => {
        expect(useTexts(image({ chosenFor: ["octo/a", "octo/b", "octo/c"] }), 90)).toEqual([
            "The image for octo/a, octo/b and octo/c",
        ]);
        expect(useTexts(image({ ranFor: ["octo/a"] }), 90)).toEqual([
            "Jobs of octo/a ran in it in the last 90 days",
        ]);
        expect(useTexts(image({}), 90)).toEqual(["No repository is known to use it"]);
    });

    it("say what became of it", () => {
        const text = (deletion: Parameters<typeof deletionText>[1]) =>
            deletionText("python:3", deletion);

        expect(text({ name: "deleted", spaceReclaimed: 5_000_000 })).toBe(
            "Deleted python:3. Freed up to 5.0 MB",
        );
        expect(text({ name: "kept" })).toBe(
            "python:3 stays on the engine: it also has a name that isn't Backyard's, or another image is built on it",
        );
        expect(text({ name: "usedByContainer", container: "quiet_otter" })).toBe(
            "Can't delete python:3: the container quiet_otter is using it",
        );
        expect(text({ name: "missing" })).toBe("python:3 is no longer among Backyard's images");
    });

    it("name every job that uses it", () => {
        const jobs = [
            { name: "test", repository: "octo/a" },
            { name: "Job 8", repository: null },
        ];

        expect(deletionText("python:3", { name: "usedByJobs", jobs })).toBe(
            `Can't delete python:3: the jobs "test" of octo/a and "Job 8" are using it`,
        );
    });
});

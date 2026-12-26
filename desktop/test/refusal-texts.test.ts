import { describe, expect, it } from "vitest";
import { MOVE_REASONS, PICK_REASONS } from "../../worker/src/pick/reasons";
import { refusalText } from "../src/shared/refusal-texts";

const REASONS = [...PICK_REASONS, ...MOVE_REASONS];

describe("the sentence on why a run went to GitHub", () => {
    it.each(REASONS)("is there for %s, in words and not as a code", (reason) => {
        const { why, fix } = refusalText(reason);

        expect(why).toMatch(/^[A-Z].*\.$/);
        expect(`${why} ${fix}`).not.toContain("_");
    });

    it("is a different one for each reason", () => {
        const sentences = new Set(REASONS.map((reason) => refusalText(reason).why));

        expect(sentences.size).toBe(REASONS.length);
    });

    it("doesn't blame only the network, as the app may have been closed too", () => {
        expect(refusalText("device_lost").fix).toContain("Backyard running");
    });

    it("admits that this version doesn't know the reason of a newer server", () => {
        expect(refusalText("moon_phase")).toEqual({
            why: "Backyard's server gave the reason \"moon_phase\", which this version of the app doesn't know.",
            fix: "Update Backyard to read what it means.",
        });
    });

    it("isn't fooled by a reason that is the name of something else", () => {
        expect(refusalText("constructor").why).toContain('"constructor"');
    });
});

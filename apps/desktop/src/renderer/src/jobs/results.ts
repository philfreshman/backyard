import type { ReadResult } from "@backyard/core";

/** A finished job, as the history holds it. */
export type Finished = ReadResult<"list-history">["entries"][number];

/** The glyph and colour of each result. */
export const resultLooks: Record<
	Finished["result"],
	{ glyph: string; tone: string }
> = {
	passed: { glyph: "✓", tone: "tone-running" },
	failed: { glyph: "✕", tone: "tone-failed" },
	cancelled: { glyph: "⊘", tone: "muted" },
};

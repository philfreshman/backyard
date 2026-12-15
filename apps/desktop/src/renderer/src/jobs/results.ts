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

/** Why a job ran on GitHub, as the lists say it. */
export const githubReasons: Record<
	NonNullable<Finished["githubReason"]>,
	string
> = {
	"mac-full": "mac full",
	"mac-offline": "mac offline",
	"fork-pr": "fork PR",
	drained: "drained on quit",
};

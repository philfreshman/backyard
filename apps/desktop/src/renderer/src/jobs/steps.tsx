import type { JobList } from "@backyard/core";
import { formatDuration } from "../../../shared/duration.ts";

type Step = JobList["running"][number]["steps"][number];

/** A step's glyph and colour, by how it ended or where it is. */
function stepState(step: Step): { glyph: string; tone: string } {
	if (step.status === "in_progress")
		return { glyph: "▶", tone: "tone-running" };
	if (step.status !== "completed") return { glyph: "·", tone: "muted" };
	if (step.conclusion === "success") {
		return { glyph: "✓", tone: "tone-running" };
	}
	if (step.conclusion === "skipped") return { glyph: "–", tone: "muted" };
	return { glyph: "✕", tone: "tone-failed" };
}

/** How long a step took, or runs so far; nothing for one skipped or not started. */
function stepDuration(step: Step, now: number): string | undefined {
	if (!step.startedAt || step.conclusion === "skipped") return undefined;
	const end = step.completedAt?.getTime() ?? now;
	return formatDuration(end - step.startedAt.getTime());
}

/** A job's steps, as GitHub's jobs list showed them at core's last poll. */
export function Steps({ steps, now }: { steps: Step[]; now: number }) {
	return (
		<section className="steps" aria-labelledby="steps-heading">
			<h2 id="steps-heading" className="steps-heading">
				STEPS
			</h2>
			<ul aria-label="steps">
				{steps.map((step) => {
					const { glyph, tone } = stepState(step);
					return (
						<li
							key={step.number}
							className={
								step.status === "in_progress" ? "step step-current" : "step"
							}
						>
							<span>
								<span className={tone}>{glyph}</span> {step.name}
							</span>
							<span className="muted">{stepDuration(step, now)}</span>
						</li>
					);
				})}
			</ul>
		</section>
	);
}

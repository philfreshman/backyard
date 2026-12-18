import type { Status } from "@backyard/core";

type Update = NonNullable<Status["runnerUpdate"]>;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The warning that the gates need a newer runner, and by when (see
 * "Updating the runner" in docs/job-flow.md): Backyard pins the runner, so
 * only a newer build of it updates them. Amber before the deadline, red
 * once it has passed.
 */
export function RunnerUpdate({ update, now }: { update: Update; now: number }) {
	const day = update.deadline.toLocaleDateString("en-CA");
	const daysLeft = Math.ceil((update.deadline.getTime() - now) / DAY_MS);
	const late = daysLeft <= 0;
	return (
		<div
			role="status"
			aria-label="runner update"
			className={`runner-update ${late ? "tone-failed" : "tone-waiting"}`}
		>
			<p className="strong">
				! runner {update.latest} is out; the gates run {update.pinned}
			</p>
			<p>
				{late
					? `they had to run it by ${day}, so they may no longer work and jobs may all go to github`
					: `they must run it by ${day} (${daysLeft} ${daysLeft === 1 ? "day" : "days"} left), or jobs may all go to github`}
			</p>
			<p className="muted">
				# move the job image to it (JOB_IMAGE in docker.ts), then: bun run
				app:install
			</p>
		</div>
	);
}

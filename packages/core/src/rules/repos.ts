import * as z from "zod";

/**
 * `owner/name`, as GitHub allows them. Also keeps a name from leaving its
 * folder where it becomes part of a path, such as a gate's folder.
 */
export const repoNameSchema = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9._-]+$/, {
		error: "Must be owner/name",
	});

/** A repo Backyard serves, as `repos.json` and the status hold it. */
export const repoSchema = z.object({
	name: repoNameSchema,
	/** I paused the repo: its jobs go to GitHub. */
	paused: z.boolean(),
	/** Its jobs get their own Docker (see "Docker" in docs/docker.md). */
	dockerAccess: z.boolean(),
	/**
	 * Why its `RUNNER_STATUS_TOKEN` secret could not be set to the value
	 * Backyard holds, the last time Backyard tried; none once it is set.
	 */
	runnerStatusTokenError: z.string().optional(),
});

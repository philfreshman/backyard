import * as z from "zod";

/**
 * `owner/name`, as GitHub allows them. Also keeps a name from leaving its
 * folder where it becomes part of a path, such as a gate's folder.
 */
const repoName = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.\.?$)[A-Za-z0-9._-]+$/);

/** The repos Backyard serves, as `repos.json` holds them. */
export const repoListSchema = z.object({
	repos: z
		.array(
			z.object({
				name: repoName,
				/** I paused the repo: its jobs go to GitHub. */
				paused: z.boolean(),
				/** Its jobs get their own Docker (see "Docker" in docs/overview.md). */
				dockerAccess: z.boolean(),
			}),
		)
		.default([]),
});

export type RepoList = z.infer<typeof repoListSchema>;

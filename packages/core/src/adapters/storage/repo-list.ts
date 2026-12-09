import * as z from "zod";
import { repoSchema } from "../../rules/repos.ts";

/** The repos Backyard serves, as `repos.json` holds them. */
export const repoListSchema = z.object({
	repos: z.array(repoSchema).default([]),
});

export type RepoList = z.infer<typeof repoListSchema>;

import { invoke } from "./invoke";

/** A page of a repository on GitHub. */
export type RepositoryPage =
    | { name: "runs" }
    | { name: "run"; runId: number }
    | { name: "job"; runId: number; jobId: number }
    | { name: "newWorkflow" }
    | { name: "pullRequest"; number: number };

/** Opens pages of GitHub in the browser. */
export interface GithubPagesApi {
    openOnGithub(repository: string, page: RepositoryPage): Promise<void>;
}

export const githubPagesApi: GithubPagesApi = {
    openOnGithub: (repository, page) => invoke("open_on_github", { repository, page }),
};

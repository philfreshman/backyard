import { invoke } from "./invoke";
import type { SetupAnswer, WorkflowChoice } from "./workflows";

/** Whether the app can open pull requests. The tokens for it never get here. */
export type PullRequestAccess =
    /** Backyard has no GitHub App for it yet. */
    | { state: "unavailable" }
    | { state: "signedOut" }
    /** `login` is null if GitHub didn't say it. */
    | { state: "signedIn"; login: string | null }
    /** The keychain is locked, or the user didn't allow it. */
    | { state: "unreadable"; error: string };

export type SignInEnd = "signed_in" | "denied" | "expired" | "cancelled";

/** Why there is no pull request; the codes of desktop/core/src/pull_request/open.rs. */
export type PullRequestRefusalReason =
    | "app_not_installed"
    | "repository_not_selected"
    | "no_write_access"
    | "organization_sign_in"
    | "file_gone"
    | "not_a_plain_file"
    | "archived"
    | "moved"
    | "rate_limited"
    | "branch_refused"
    | "pull_request_refused"
    | "no_free_branch"
    | "failed";

export interface PullRequestRefusal {
    reason: PullRequestRefusalReason;
    /** What GitHub said, in its own words. */
    detail: string | null;
    /** A branch that the app made and couldn't remove. */
    leftBranch: string | null;
}

export type PullRequestAnswer =
    /** `isNew` is false if it was open already. */
    | { opened: { number: number; isNew: boolean } }
    /** The file changed on GitHub since the proposal. Nothing was opened. */
    | { outdated: SetupAnswer }
    | "sign_in_needed"
    | { refused: PullRequestRefusal };

/** Pages about the access of the App for pull requests. */
export type AccessPage = "chooseRepositories" | "manageAccess";

/** Opening pull requests, which takes a sign-in of its own. */
export interface PullRequestApi {
    pullRequestAccess(): Promise<PullRequestAccess>;
    /** Returns the code that the user types on GitHub. */
    startPullRequestSignIn(): Promise<string>;
    /** Ends when the user has typed the code, or gave up. */
    finishPullRequestSignIn(): Promise<SignInEnd>;
    cancelPullRequestSignIn(): Promise<void>;
    /** Copies the code and opens the page where GitHub asks for it. */
    enterCodeOnGithub(code: string): Promise<void>;
    openAccessPage(page: AccessPage): Promise<void>;
    /** Opens a pull request with the change, if the file is still the `version` shown. */
    openPullRequest(choice: WorkflowChoice, version: string): Promise<PullRequestAnswer>;
    /** Forgets the sign-in. Returns whether GitHub accepted the request to revoke its tokens. */
    signOutOfPullRequests(): Promise<boolean>;
}

export const pullRequestApi: PullRequestApi = {
    pullRequestAccess: () => invoke("pull_request_access"),
    startPullRequestSignIn: () => invoke("start_pull_request_sign_in"),
    finishPullRequestSignIn: () => invoke("finish_pull_request_sign_in"),
    cancelPullRequestSignIn: () => invoke("cancel_pull_request_sign_in"),
    enterCodeOnGithub: (code) => invoke("enter_code_on_github", { code }),
    openAccessPage: (page) => invoke("open_access_page", { page }),
    openPullRequest: (choice, version) => invoke("open_pull_request", { choice, version }),
    signOutOfPullRequests: () => invoke("sign_out_of_pull_requests"),
};

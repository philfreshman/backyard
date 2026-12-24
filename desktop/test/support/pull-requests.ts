import { vi } from "vitest";
import type { PullRequestApi } from "../../src/api";

/** The part of the app shell that opens pull requests. At first without a GitHub App for it. */
export class FakePullRequests implements PullRequestApi {
    pullRequestAccess = vi.fn<PullRequestApi["pullRequestAccess"]>(async () => ({
        state: "unavailable",
    }));
    startPullRequestSignIn = vi.fn<PullRequestApi["startPullRequestSignIn"]>(
        async () => "WORD-CODE",
    );
    finishPullRequestSignIn = vi.fn<PullRequestApi["finishPullRequestSignIn"]>(
        async () => "signed_in",
    );
    cancelPullRequestSignIn = vi.fn<PullRequestApi["cancelPullRequestSignIn"]>(async () => {});
    enterCodeOnGithub = vi.fn<PullRequestApi["enterCodeOnGithub"]>(async () => {});
    openAccessPage = vi.fn<PullRequestApi["openAccessPage"]>(async () => {});
    openPullRequest = vi.fn<PullRequestApi["openPullRequest"]>(async () => ({
        opened: { number: 12, isNew: true },
    }));
    signOutOfPullRequests = vi.fn<PullRequestApi["signOutOfPullRequests"]>(async () => true);
}

/** The same as a plain object, to spread into another fake. */
export const pullRequestApi = () => ({ ...new FakePullRequests() });

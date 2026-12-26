import type { PullRequestAccess, PullRequestApi, SignInEnd } from "../../src/api";
import { nothing } from "./nothing";

const CODE = "MADE-CODE";
const PULL_REQUEST = 12;

/** Signed out at first, because signing in has the most to look at. */
export function pullRequestApi(): PullRequestApi {
    let access: PullRequestAccess = { state: "signedOut" };
    let endSignIn: (end: SignInEnd) => void = () => {};
    return {
        pullRequestAccess: async () => access,
        startPullRequestSignIn: async () => CODE,
        finishPullRequestSignIn: () =>
            new Promise((resolve) => {
                endSignIn = resolve;
            }),
        cancelPullRequestSignIn: async () => endSignIn("cancelled"),
        // As if the user had typed the code on GitHub right away.
        enterCodeOnGithub: async () => {
            access = { state: "signedIn", login: "mona" };
            endSignIn("signed_in");
        },
        openAccessPage: nothing,
        openPullRequest: async () => ({ opened: { number: PULL_REQUEST, isNew: true } }),
        signOutOfPullRequests: async () => {
            access = { state: "signedOut" };
            return true;
        },
    };
}

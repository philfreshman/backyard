import type { PullRequestRefusal, PullRequestRefusalReason, SignInEnd } from "../../api";

export const OWN_RUN =
    "If the pull request starts a run of this workflow, it should count as started by the account you sign in with. If that is the account you linked Backyard with, the ticked jobs can already run on this machine.";

export const EXPLANATION =
    "Copying the file needs no extra access. To open the pull request for you, Backyard has to write to the repository. That is the job of a second, separate GitHub App, and GitHub asks you to allow it:";

/** What the App asks for, and why. */
export const ACCESS: [name: string, reason: string][] = [
    ["Contents: read and write", "to make a branch with the changed file"],
    [
        "Workflows: read and write",
        "because GitHub protects the files in .github/workflows specially",
    ],
    ["Pull requests: read and write", "to open the pull request"],
];

export const LIMITS = [
    "This access is for whole repositories, not just for this file. So choose only the repositories you want to use this for.",
    "The sign-in is kept in this computer's keychain. Backyard's server never gets it. You can sign out in Settings.",
    `The pull request is opened in your name. ${OWN_RUN}`,
];

export const CODE_STEPS =
    "GitHub asks for this code. Only ever type a code there that Backyard shows you here.";

export const WAITING = "Waiting for you to finish on GitHub…";
export const OPENING = "Opening the pull request…";
export const SIGN_IN_AGAIN =
    "GitHub no longer accepts the earlier sign-in, so nothing was opened. Please sign in again.";
export const OUTDATED =
    "The file changed on GitHub since you saw the change. Nothing was opened. This is the change for the file as it is now. ";

export const END_TEXTS: Record<Exclude<SignInEnd, "signed_in">, string> = {
    denied: "Backyard didn't get access, so nothing was opened. You can still copy the file.",
    expired: "The code expired, so nothing was opened. Try again to get a new one.",
    cancelled: "",
};

export const notOpenedText = (error: string) => `The pull request was not opened: ${error}`;

export function openedText({ number, isNew }: { number: number; isNew: boolean }): string {
    return isNew
        ? `Pull request #${number} is open.`
        : `There is already an open pull request with this change: #${number}.`;
}

type RefusalText = (repository: string, owner: string) => string;

const REFUSAL_TEXTS: Record<PullRequestRefusalReason, RefusalText> = {
    app_not_installed: (repository, owner) =>
        `Backyard's App for pull requests isn't installed for ${owner} yet. Choose ${repository} on GitHub and try again. In an organization, an owner may have to approve it first. If it is installed already, the organization may want you to sign in to it on GitHub, and then again here.`,
    repository_not_selected: (repository) =>
        `Backyard's App for pull requests has no access to ${repository}. Add the repository on GitHub and try again.`,
    no_write_access: (repository) =>
        `You can't write to ${repository}, so Backyard can't make a branch there for you.`,
    organization_sign_in: (_repository, owner) =>
        `${owner} wants you to sign in to the organization on GitHub first. Do that in your browser, then sign out in Backyard's settings and try again.`,
    file_gone: () => "The file is no longer on the default branch. Check the repository again.",
    not_a_plain_file: () =>
        "The file is a link to another file on GitHub, so Backyard can't change it for you.",
    archived: (repository) =>
        `${repository} is archived on GitHub, so nothing can be changed there.`,
    moved: (repository) => `${repository} was renamed or moved. Link the repository again.`,
    rate_limited: () => "GitHub got too many requests. Try again in a few minutes.",
    branch_refused: () =>
        "GitHub didn't allow the new branch, probably because of a rule for branches.",
    pull_request_refused: () => "GitHub didn't open the pull request.",
    no_free_branch: () =>
        'There are too many old branches for this change. Delete the ones that start with "backyard/" on GitHub.',
    failed: () => "Something went wrong at GitHub. Try again in a moment.",
};

/** Whether choosing repositories for the App may help. */
export const needsRepositoryChoice = ({ reason }: PullRequestRefusal) =>
    reason === "app_not_installed" || reason === "repository_not_selected";

export function pullRequestRefusalText(refusal: PullRequestRefusal, repository: string): string {
    const { reason, detail } = refusal;
    const [owner = ""] = repository.split("/");
    return [
        REFUSAL_TEXTS[reason](repository, owner),
        ...(detail === null ? [] : [`GitHub says: ${detail.replace(/\.$/, "")}.`]),
        leftBranchText(refusal),
    ]
        .join(" ")
        .trim();
}

export const leftBranchText = ({ leftBranch }: PullRequestRefusal) =>
    leftBranch === null
        ? ""
        : `The new branch "${leftBranch}" may still be on GitHub. You can delete it there, or try again.`;

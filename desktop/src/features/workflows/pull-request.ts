import type {
    GuideApi,
    PullRequestAccess,
    PullRequestAnswer,
    PullRequestApi,
    PullRequestRefusal,
    SetupAnswer,
    SignInEnd,
    WorkflowChoice,
} from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";
import {
    ACCESS,
    CODE_STEPS,
    END_TEXTS,
    EXPLANATION,
    leftBranchText,
    LIMITS,
    needsRepositoryChoice,
    notOpenedText,
    openedText,
    OPENING,
    OWN_RUN,
    pullRequestRefusalText,
    SIGN_IN_AGAIN,
    WAITING,
} from "./pull-request-texts";

export type PullRequestPanelApi = PullRequestApi & Pick<GuideApi, "openOnGithub">;

/** The form around the panel, which knows whether the ticks are still the same. */
export interface PullRequestHost {
    say(text: string): void;
    /** Runs one request at a time. */
    ask(waiting: string, request: (isCurrent: () => boolean) => Promise<void>): Promise<void>;
    showOutdated(answer: SetupAnswer): void;
    /** What to do once the change is merged. */
    nextStep: string;
    onPullRequest(number: number): void;
}

/** Offers to open the pull request for one change. Empty while Backyard has no GitHub App for it. */
export class PullRequestPanel {
    readonly node = element("div", "pull-request");
    private readonly openButton = actionButton(
        "Open the pull request for me",
        () => void this.start(),
    );
    /** Counts the sign-ins and `close`, so that the end of something that was left is ignored. */
    private signInNumber = 0;
    private isSigningIn = false;

    constructor(
        private readonly choice: WorkflowChoice,
        private readonly version: string,
        private readonly api: PullRequestPanelApi,
        private readonly host: PullRequestHost,
    ) {
        void this.offer();
    }

    /** Leaves a sign-in that is under way, because the user does something else. */
    close(): void {
        const wasSigningIn = this.isSigningIn;
        this.signInNumber += 1;
        this.isSigningIn = false;
        // It ends by itself when its code gets too old.
        if (wasSigningIn) this.api.cancelPullRequestSignIn().catch(() => {});
        void this.offer();
    }

    /** Shows the button, with what `extra` adds to it. */
    private async offer(extra: HTMLElement[] = []): Promise<void> {
        const before = this.signInNumber;
        const access = await this.access();
        if (before !== this.signInNumber || this.isSigningIn) return;
        if (access.state === "unavailable") this.show([]);
        else this.show([this.openButton, ...extra, ...signedInHint(access)], this.openButton);
    }

    private async access(): Promise<PullRequestAccess> {
        try {
            return await this.api.pullRequestAccess();
        } catch {
            return { state: "unavailable" };
        }
    }

    private async start(): Promise<void> {
        const before = this.signInNumber;
        const access = await this.access();
        // The keychain may have asked the user, who ticked other jobs instead.
        if (before !== this.signInNumber) return;
        if (access.state === "signedIn") await this.open();
        else if (access.state === "unreadable") this.host.say(notOpenedText(access.error));
        else this.explain();
    }

    private explain(): void {
        const title = element("h3", "", "What GitHub will ask you");
        // Only for the focus to land on, so that the explanation is read first.
        title.tabIndex = -1;
        const access = element("ul", "setup-notes");
        access.append(...ACCESS.map(accessRow));
        this.show(
            [
                title,
                paragraph(EXPLANATION),
                access,
                ...LIMITS.map((text) => paragraph(text)),
                actions(
                    actionButton("Go on to GitHub", () => void this.signIn(), "primary"),
                    actionButton("Not now", () => this.close()),
                ),
            ],
            title,
        );
    }

    private async signIn(): Promise<void> {
        if (this.isSigningIn) return;
        this.isSigningIn = true;
        this.signInNumber += 1;
        const number = this.signInNumber;
        const isCurrent = () => this.signInNumber === number;
        this.host.say("Asking GitHub for a code…");
        try {
            const code = await this.api.startPullRequestSignIn();
            if (!isCurrent()) return;
            this.showCode(code);
            const end = await this.api.finishPullRequestSignIn();
            if (isCurrent()) await this.afterSignIn(end);
        } catch (error) {
            if (isCurrent()) await this.endSignIn(`The sign-in didn't work: ${String(error)}`);
        }
    }

    private async afterSignIn(end: SignInEnd): Promise<void> {
        await this.endSignIn(end === "signed_in" ? "" : END_TEXTS[end]);
        // The page may have moved on while the user was in the browser.
        if (end === "signed_in" && this.node.isConnected) await this.open();
    }

    private async endSignIn(text: string): Promise<void> {
        this.isSigningIn = false;
        this.host.say(text);
        await this.offer();
    }

    private showCode(code: string): void {
        const copy = actionButton(
            "Copy the code and open GitHub",
            () => this.attempt(this.api.enterCodeOnGithub(code)),
            "primary",
        );
        const cancel = actionButton("Cancel", () => {
            this.host.say("");
            this.close();
        });
        this.show(
            [
                paragraph(CODE_STEPS),
                element("code", "pull-request-code", code),
                actions(copy, cancel),
            ],
            copy,
        );
        this.host.say(WAITING);
    }

    private open(): Promise<void> {
        return this.host.ask(OPENING, async (isCurrent) => {
            try {
                const answer = await this.api.openPullRequest(this.choice, this.version);
                if (isCurrent()) await this.showAnswer(answer);
                else this.showLateAnswer(answer);
            } catch (error) {
                if (isCurrent()) this.host.say(notOpenedText(String(error)));
            }
        });
    }

    private async showAnswer(answer: PullRequestAnswer): Promise<void> {
        if (answer === "sign_in_needed") {
            this.host.say(SIGN_IN_AGAIN);
            this.explain();
        } else if ("outdated" in answer) {
            this.host.showOutdated(answer.outdated);
        } else if ("refused" in answer) {
            await this.showRefusal(answer.refused);
        } else {
            const { opened } = answer;
            this.host.say(
                `${openedText(opened)} Merge it when you like the change. ${this.host.nextStep}`,
            );
            const link = this.linkTo(opened.number);
            this.show([link], link);
            this.host.onPullRequest(opened.number);
        }
    }

    /** The user ticked other jobs meanwhile, but something new is on GitHub all the same. */
    private showLateAnswer(answer: PullRequestAnswer): void {
        if (answer === "sign_in_needed") return;
        if ("opened" in answer) {
            this.host.say(`${openedText(answer.opened)} It is for the jobs you ticked before.`);
            this.host.onPullRequest(answer.opened.number);
        } else if ("refused" in answer && answer.refused.leftBranch !== null) {
            this.host.say(leftBranchText(answer.refused));
        }
    }

    private async showRefusal(refusal: PullRequestRefusal): Promise<void> {
        this.host.say(pullRequestRefusalText(refusal, this.choice.repository));
        const choose = actionButton("Choose repositories on GitHub", () =>
            this.attempt(this.api.openAccessPage("chooseRepositories")),
        );
        await this.offer(needsRepositoryChoice(refusal) ? [choose] : []);
    }

    private linkTo(number: number): HTMLButtonElement {
        return actionButton(`Show pull request #${number} on GitHub`, () =>
            this.attempt(
                this.api.openOnGithub(this.choice.repository, { name: "pullRequest", number }),
            ),
        );
    }

    private attempt(action: Promise<void>): void {
        action.catch((error: unknown) => this.host.say(`GitHub was not opened: ${String(error)}`));
    }

    /** Replaces what is shown. The keyboard focus goes on to `next` if it was in here. */
    private show(content: HTMLElement[], next?: HTMLElement): void {
        const hadFocus = this.node.contains(document.activeElement);
        this.node.replaceChildren(...content);
        if (hadFocus) next?.focus();
    }
}

function signedInHint(access: PullRequestAccess): HTMLElement[] {
    if (access.state !== "signedIn") return [];
    const who = access.login === null ? "" : ` as ${access.login}`;
    return [paragraph(`Opens it on GitHub${who}. ${OWN_RUN}`, "hint")];
}

function accessRow([name, reason]: [string, string]): HTMLElement {
    const row = element("li", "");
    row.append(element("strong", "", name), `, ${reason}`);
    return row;
}

function actions(...buttons: HTMLElement[]): HTMLElement {
    const row = element("div", "actions");
    row.append(...buttons);
    return row;
}

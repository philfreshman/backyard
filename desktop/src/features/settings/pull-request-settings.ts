import type { PullRequestAccess, PullRequestApi } from "../../api";
import { actionButton, paragraph } from "../../shared/controls";
import { element } from "../../shared/dom";

const SIGNED_OUT =
    "You are not signed in. Backyard explains what GitHub will ask when you open the first pull request.";
const REVOKED = "Signed out. GitHub was asked to make the sign-in useless.";
const NOT_REVOKED =
    "Signed out on this computer, but GitHub couldn't be told. To be sure, choose Manage access on GitHub and revoke it there.";

/** The card that shows the sign-in for opening pull requests, and ends it. */
export class PullRequestSettings {
    private readonly title = element("h2", "", "Pull requests");
    private readonly state = paragraph("");
    private readonly status = paragraph("", "hint");
    private readonly signOutButton = actionButton("Sign out", () => void this.signOut());

    constructor(
        private readonly card: HTMLElement,
        private readonly api: PullRequestApi,
    ) {
        // Only for the focus to land on when the button that had it is gone.
        this.title.tabIndex = -1;
        this.status.setAttribute("role", "status");
        const actions = element("div", "actions");
        actions.append(
            this.signOutButton,
            actionButton("Manage access on GitHub", () => this.manageAccess()),
        );
        card.hidden = true;
        card.replaceChildren(
            this.title,
            paragraph(
                "Backyard can open the pull request with a changed workflow file for you. It uses a GitHub App of its own for that, which can write to the repositories you chose for it.",
                "hint",
            ),
            this.state,
            actions,
            this.status,
            paragraph(
                "Signing out doesn't uninstall that App from your repositories. You can do that on GitHub.",
                "hint",
            ),
        );
    }

    /** The sign-in happens on other pages, so this asks again each time the settings open. */
    async refresh(): Promise<void> {
        this.status.textContent = "";
        await this.show();
    }

    private async show(): Promise<void> {
        const access = await this.access();
        const hadFocus = document.activeElement === this.signOutButton;
        this.card.hidden = access.state === "unavailable";
        this.signOutButton.hidden = access.state !== "signedIn";
        this.state.textContent = stateText(access);
        if (hadFocus && this.signOutButton.hidden) this.title.focus();
    }

    private async access(): Promise<PullRequestAccess> {
        try {
            return await this.api.pullRequestAccess();
        } catch {
            return { state: "unavailable" };
        }
    }

    private async signOut(): Promise<void> {
        try {
            const isRevoked = await this.api.signOutOfPullRequests();
            await this.show();
            this.status.textContent = isRevoked ? REVOKED : NOT_REVOKED;
        } catch (error) {
            this.status.textContent = `Could not sign out: ${String(error)}`;
        }
    }

    private manageAccess(): void {
        this.api.openAccessPage("manageAccess").catch((error: unknown) => {
            this.status.textContent = `GitHub was not opened: ${String(error)}`;
        });
    }
}

function stateText(access: PullRequestAccess): string {
    if (access.state === "unreadable")
        return `Backyard can't tell who is signed in: ${access.error}`;
    if (access.state !== "signedIn") return SIGNED_OUT;
    return access.login === null ? "Signed in." : `Signed in as ${access.login}.`;
}

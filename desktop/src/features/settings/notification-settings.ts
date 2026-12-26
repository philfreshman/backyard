import type { NotificationApi, NotificationSettings, NotifyWhen } from "../../api";
import { actionButton, paragraph, plainList } from "../../shared/controls";
import { element } from "../../shared/dom";

type SettingsApi = Pick<
    NotificationApi,
    "notificationSettings" | "setNotifications" | "openNotificationSettings"
>;

/** What the app does for a repository without a choice (desktop/core/src/settings.rs). */
const DEFAULT: NotifyWhen = "failures";

const CHOICES: [when: NotifyWhen, label: string][] = [
    ["failures", "Failures only"],
    ["always", "Always"],
    ["never", "Never"],
];

/** Only macOS tells whether the user allowed them. */
const PERMISSION_TEXTS: Record<NotificationSettings["permission"], string> = {
    allowed: "",
    unknown: "",
    notAsked: "macOS asks for your permission when the first notification comes.",
    denied: "macOS doesn't let Backyard show notifications. To change that, allow them for Backyard in the notification settings of macOS.",
};

/** The card that says which repositories send notifications, and for which results. */
export class NotificationSettingsCard {
    private readonly title = element("h2", "", "Notifications");
    private readonly permission = paragraph("", "hint");
    private readonly openSystemSettings = actionButton("Open notification settings", () => {
        this.api.openNotificationSettings().catch((error: unknown) => this.showError(error));
    });
    private readonly actions = element("div", "actions");
    private readonly choices = element("div", "");
    private readonly error = paragraph("", "error");
    private isShown = false;

    constructor(
        card: HTMLElement,
        private readonly api: SettingsApi,
        /** The linked ones, as `owner/name`. */
        private readonly repositories: () => string[],
    ) {
        // Only for the focus to land on when the button that had it is gone.
        this.title.tabIndex = -1;
        this.permission.setAttribute("role", "status");
        this.actions.hidden = true;
        this.error.setAttribute("role", "alert");
        this.error.hidden = true;
        this.actions.append(this.openSystemSettings);
        card.replaceChildren(
            this.title,
            paragraph(
                "Backyard can tell you when a job of a repository has ended on this machine. A click on the notification opens the job.",
                "hint",
            ),
            this.permission,
            this.actions,
            this.choices,
            this.error,
        );
        // The user may come back from the system's settings.
        window.addEventListener("focus", () => {
            if (this.isShown) void this.load(({ permission }) => this.showPermission(permission));
        });
    }

    setShown(isShown: boolean): void {
        this.isShown = isShown;
        if (!isShown) return;
        void this.load(({ repositories, permission }) => {
            this.showChoices(repositories);
            this.showPermission(permission);
        });
    }

    private async load(show: (settings: NotificationSettings) => void): Promise<void> {
        try {
            show(await this.api.notificationSettings());
            this.error.hidden = true;
        } catch (error) {
            this.showError(error);
        }
    }

    private showPermission(permission: NotificationSettings["permission"]): void {
        const hadFocus = document.activeElement === this.openSystemSettings;
        // Screen readers read it out whenever it is set.
        const text = PERMISSION_TEXTS[permission];
        if (this.permission.textContent !== text) this.permission.textContent = text;
        this.actions.hidden = permission !== "denied";
        if (hadFocus && this.actions.hidden) this.title.focus();
    }

    private showChoices(chosen: NotificationSettings["repositories"]): void {
        const repositories = this.repositories();
        this.choices.replaceChildren(
            repositories.length > 0
                ? plainList(
                      "notify-choices",
                      repositories.map((name) =>
                          this.choice(name, chosen[name.toLowerCase()] ?? DEFAULT),
                      ),
                  )
                : paragraph("Link a repository on the dashboard to choose for it.", "empty"),
        );
    }

    private choice(repository: string, saved: NotifyWhen): HTMLElement {
        const select = element("select", "");
        select.append(
            ...CHOICES.map(([when, label]) => {
                const option = element("option", "", label);
                option.value = when;
                return option;
            }),
        );
        select.value = saved;
        let current = saved;
        select.addEventListener("change", () => {
            const wanted = select.value as NotifyWhen;
            this.api.setNotifications(repository, wanted).then(
                () => {
                    current = wanted;
                    this.error.hidden = true;
                },
                (error: unknown) => {
                    select.value = current;
                    this.showError(error);
                },
            );
        });
        const label = element("label", "", repository);
        select.id = `notify-${repository}`;
        label.htmlFor = select.id;
        const row = element("li", "");
        row.append(label, select);
        return row;
    }

    private showError(error: unknown): void {
        this.error.textContent = String(error);
        this.error.hidden = false;
    }
}

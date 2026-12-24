import { vi } from "vitest";
import type { NotificationApi, NotificationSettings } from "../../src/api";

/** The part of the app shell that shows notifications. */
export class FakeNotifications {
    settings: NotificationSettings = { repositories: {}, permission: "allowed" };
    private clicked: number | null = null;
    private listener?: () => void;

    /** The user clicks the notification of this job. */
    click(jobId: number): void {
        this.clicked = jobId;
        this.listener?.();
    }

    readonly api = {
        notificationSettings: vi.fn<NotificationApi["notificationSettings"]>(async () =>
            structuredClone(this.settings),
        ),
        setNotifications: vi.fn<NotificationApi["setNotifications"]>(async (repository, when) => {
            this.settings.repositories[repository.toLowerCase()] = when;
        }),
        openNotificationSettings: vi.fn<NotificationApi["openNotificationSettings"]>(
            async () => {},
        ),
        takeJobToOpen: vi.fn<NotificationApi["takeJobToOpen"]>(async () => {
            const jobId = this.clicked;
            this.clicked = null;
            return jobId;
        }),
        onJobToOpen: vi.fn<NotificationApi["onJobToOpen"]>(async (listener) => {
            this.listener = listener;
        }),
    };
}

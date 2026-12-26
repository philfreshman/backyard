import { on } from "./events";
import { invoke } from "./invoke";

/** Which results of a repository's jobs send a notification. */
export type NotifyWhen = "failures" | "always" | "never";

export interface NotificationSettings {
    /** By `owner/name`, lowercase. The others notify about failures. */
    repositories: Record<string, NotifyWhen>;
    /** `unknown`: the system doesn't tell. */
    permission: "allowed" | "notAsked" | "denied" | "unknown";
}

/** The notifications about results. The app shows them, whether or not the window is open. */
export interface NotificationApi {
    notificationSettings(): Promise<NotificationSettings>;
    setNotifications(repository: string, when: NotifyWhen): Promise<void>;
    /** Opens the page of the system's settings where the user can allow them. */
    openNotificationSettings(): Promise<void>;
    /** The ID of the job whose notification was clicked. Each click is handed out once. */
    takeJobToOpen(): Promise<number | null>;
    onJobToOpen(listener: () => void): Promise<void>;
}

export const notificationApi: NotificationApi = {
    notificationSettings: () => invoke("notification_settings"),
    setNotifications: (repository, when) => invoke("set_notifications", { repository, when }),
    openNotificationSettings: () => invoke("open_notification_settings"),
    takeJobToOpen: () => invoke("take_job_to_open"),
    onJobToOpen: (listener) => on("job-to-open", listener),
};

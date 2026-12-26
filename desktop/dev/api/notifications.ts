import type { NotificationApi, NotificationSettings } from "../../src/api";
import { ALSO_READY } from "../data/repositories";
import { nothing } from "./nothing";

export function notificationApi(): NotificationApi {
    let repositories: NotificationSettings["repositories"] = { [ALSO_READY]: "always" };
    return {
        notificationSettings: async () => ({ repositories, permission: "allowed" }),
        setNotifications: async (repository, when) => {
            repositories = { ...repositories, [repository.toLowerCase()]: when };
        },
        openNotificationSettings: nothing,
        takeJobToOpen: async () => null,
        onJobToOpen: nothing,
    };
}

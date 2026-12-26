// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { NotificationSettingsCard } from "../src/features/settings/notification-settings";
import { FakeNotifications } from "./support/notifications";

let notifications: FakeNotifications;
let repositories: string[];
let card: HTMLElement;
let settings: NotificationSettingsCard;

beforeEach(() => {
    notifications = new FakeNotifications();
    repositories = ["octo/one", "octo/two"];
    card = document.createElement("section");
    document.body.replaceChildren(card);
    settings = new NotificationSettingsCard(card, notifications.api, () => repositories);
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
async function open() {
    settings.setShown(true);
    await flush();
}
const text = () => card.textContent ?? "";
const choice = (repository: string) => {
    const label = [...card.querySelectorAll("label")].find((l) => l.textContent === repository);
    return label?.control as HTMLSelectElement;
};
async function choose(repository: string, when: string) {
    choice(repository).value = when;
    choice(repository).dispatchEvent(new Event("change"));
    await flush();
}
const settingsButton = () => card.querySelector("button");
const isShown = (node: Element | null) => node !== null && node.closest("[hidden]") === null;

it("tells about failures of every linked repository unless the user chose something else", async () => {
    notifications.settings.repositories = { "octo/two": "never", "octo/gone": "always" };

    await open();

    expect(card.querySelectorAll("select")).toHaveLength(2);
    expect(choice("octo/one").selectedOptions[0]?.textContent).toBe("Failures only");
    expect(choice("octo/two").selectedOptions[0]?.textContent).toBe("Never");
});

it("finds the choice of a repository whose name has capitals", async () => {
    repositories = ["Octo/One"];
    await open();
    await choose("Octo/One", "never");
    settings.setShown(false);

    await open();

    expect(choice("Octo/One").value).toBe("never");
});

it("saves a choice", async () => {
    await open();

    await choose("octo/one", "always");

    expect(notifications.api.setNotifications).toHaveBeenCalledWith("octo/one", "always");
    expect(choice("octo/one").value).toBe("always");
});

it("goes back to what is saved when saving fails", async () => {
    await open();
    await choose("octo/one", "always");
    notifications.api.setNotifications.mockRejectedValueOnce("the disk is full");

    await choose("octo/one", "never");

    expect(choice("octo/one").value).toBe("always");
    expect(card.querySelector('[role="alert"]')?.textContent).toMatch(/the disk is full/);
});

it("says what to do while no repository is linked", async () => {
    repositories = [];

    await open();

    expect(text()).toMatch(/Link a repository/);
});

it("knows repositories that were linked since the settings were last open", async () => {
    await open();
    settings.setShown(false);
    repositories = ["octo/three"];

    await open();

    expect(choice("octo/three").value).toBe("failures");
    expect(card.querySelectorAll("select")).toHaveLength(1);
});

it("says so when the system blocks notifications, and leads to where that changes", async () => {
    notifications.settings.permission = "denied";

    await open();
    expect(text()).toMatch(/macOS doesn't let Backyard show notifications/);
    settingsButton()?.click();

    expect(notifications.api.openNotificationSettings).toHaveBeenCalled();
});

it("notices when the user has changed that and comes back", async () => {
    notifications.settings.permission = "denied";
    await open();
    const select = choice("octo/one");

    notifications.settings.permission = "allowed";
    window.dispatchEvent(new Event("focus"));
    await flush();

    expect(isShown(settingsButton())).toBe(false);
    expect(text()).not.toMatch(/doesn't let/);
    // An open menu would close if the choices were drawn again.
    expect(choice("octo/one")).toBe(select);
});

it("says that macOS will ask, before it has", async () => {
    notifications.settings.permission = "notAsked";

    await open();

    expect(text()).toMatch(/macOS asks for your permission/);
    expect(isShown(settingsButton())).toBe(false);
});

it("claims nothing about the permission when the system doesn't tell", async () => {
    notifications.settings.permission = "unknown";

    await open();

    expect(text()).not.toMatch(/macOS/);
});

it("shows why the choices can't be loaded", async () => {
    notifications.api.notificationSettings.mockRejectedValueOnce("settings.json is broken");

    await open();

    expect(card.querySelector('[role="alert"]')?.textContent).toMatch(/settings.json is broken/);
});

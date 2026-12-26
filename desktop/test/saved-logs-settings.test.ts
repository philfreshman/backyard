// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { SavedLogsCard } from "../src/features/settings/saved-logs-settings";
import { FakeSavedLogs } from "./support/saved-logs";

let logs: FakeSavedLogs;
let card: HTMLElement;
let settings: SavedLogsCard;

beforeEach(async () => {
    logs = new FakeSavedLogs();
    card = document.createElement("section");
    document.body.replaceChildren(card);
    settings = new SavedLogsCard(card, logs.api);
    await show();
});

const settle = () => new Promise((resolve) => setTimeout(resolve));
const isVisible = (node: Element) => node.closest("[hidden]") === null;
const select = () => card.querySelector("select")!;
const status = () => card.querySelector('[role="status"]')?.textContent;
const alert = () => card.querySelector<HTMLElement>('[role="alert"]')!;
const button = (name: string) =>
    [...card.querySelectorAll("button")].find((b) => b.textContent === name && isVisible(b));

async function show() {
    settings.setShown(true);
    await settle();
}

async function click(name: string) {
    const found = button(name);
    if (!found) throw new Error(`no button ${name}`);
    found.click();
    await settle();
}

async function choose(days: string) {
    select().value = days;
    select().dispatchEvent(new Event("change"));
    await settle();
}

it("shows how long logs stay, how many there are, and the limit", () => {
    expect(select().value).toBe("14");
    expect([...select().options].map(({ text }) => text)).toEqual([
        "1 day",
        "3 days",
        "7 days",
        "14 days",
        "30 days",
        "90 days",
    ]);
    expect(status()).toBe("12 logs saved, 3.4 MB");
    expect(card.textContent).toContain("more than 500 MB");
    expect(card.textContent).toContain("never sent to the Backyard server");
});

it("saves another number of days and shows what is left", async () => {
    await choose("1");

    expect(logs.api.setLogDays).toHaveBeenCalledWith(1);
    expect(status()).toBe("1 log saved, 900 B");
});

it("goes back to the saved number of days if the new one can't be saved", async () => {
    logs.api.setLogDays.mockRejectedValue("disk is full");

    await choose("30");

    expect(select().value).toBe("14");
    expect(alert().textContent).toBe("disk is full");
    expect(isVisible(alert())).toBe(true);
});

it("shows a number of days that isn't on offer", async () => {
    logs.saved.days = 45;

    await show();

    expect(select().selectedOptions[0]?.text).toBe("45 days");
});

it("deletes all logs only after a second click", async () => {
    await click("Delete all saved logs");
    expect(card.textContent).toContain("Running jobs aren't affected.");
    expect(document.activeElement).toBe(button("Keep them"));
    expect(logs.api.deleteSavedLogs).not.toHaveBeenCalled();

    await click("Delete them");

    expect(logs.api.deleteSavedLogs).toHaveBeenCalledOnce();
    expect(status()).toBe("No logs saved");
    expect(button("Delete them")).toBeUndefined();
    expect(button("Delete all saved logs")).toBeUndefined();
    expect(document.activeElement).toBe(card.querySelector("h2"));
});

it("keeps the logs if the user changes their mind", async () => {
    await click("Delete all saved logs");

    await click("Keep them");

    expect(logs.api.deleteSavedLogs).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button("Delete all saved logs"));
});

it("says why logs couldn't be deleted, and what is left", async () => {
    logs.api.deleteSavedLogs.mockRejectedValue("permission denied");
    await click("Delete all saved logs");

    await click("Delete them");

    expect(alert().textContent).toBe("permission denied");
    expect(status()).toBe("12 logs saved, 3.4 MB");
});

it("asks for nothing while another page is open", async () => {
    logs.api.savedLogs.mockClear();

    settings.setShown(false);
    await settle();

    expect(logs.api.savedLogs).not.toHaveBeenCalled();
});

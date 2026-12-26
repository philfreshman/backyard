// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { ProblemReportCard } from "../src/features/settings/problem-report";
import { problemReportApi, report } from "./support/problem-report";

let api: ReturnType<typeof problemReportApi>;
let card: HTMLElement;

beforeEach(() => {
    api = problemReportApi();
    card = document.createElement("section");
    document.body.replaceChildren(card);
    void new ProblemReportCard(card, api);
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const visible = <T extends HTMLElement>(selector: string) =>
    [...card.querySelectorAll<T>(selector)].filter((node) => !node.closest("[hidden]"));
const buttons = () => visible("button").map((button) => button.textContent);
const shownTexts = () => visible("pre").map((node) => node.textContent);
const status = () => card.querySelector("[role=status]")?.textContent;

async function click(label: string) {
    const found = visible("button").find((button) => button.textContent === label);
    if (!found) throw new Error(`no button "${label}" in ${buttons().join(", ")}`);
    found.focus();
    found.click();
    await flush();
}

function checkbox(label: string): HTMLInputElement {
    const found = visible("label").find((node) => node.textContent === label);
    const input = found?.querySelector("input");
    if (!input) throw new Error(`no checkbox "${label}"`);
    return input;
}

it("makes no report before the user asks for one", () => {
    expect(api.prepareProblemReport).not.toHaveBeenCalled();
    expect(buttons()).toEqual(["Report a problem"]);
});

it("shows every part before anything is saved, without the names of repositories", async () => {
    await click("Report a problem");

    expect(shownTexts()).toEqual(["Backyard 0.2.0", "job of repository-1"]);
    expect(checkbox("Hide repository names").checked).toBe(true);
    expect(checkbox("Versions").checked && checkbox("App log").checked).toBe(true);
    expect(api.saveProblemReport).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(card.querySelector("h3"));
});

it("shows the names of repositories if the user wants them in the file", async () => {
    await click("Report a problem");

    checkbox("Hide repository names").click();

    expect(shownTexts()).toEqual(["Backyard 0.2.0", "job of octo/tidepool"]);
    await click("Save report");
    expect(api.saveProblemReport).toHaveBeenCalledWith({
        id: report.id,
        parts: ["versions", "log"],
        hideRepositories: false,
    });
});

it("leaves out a part", async () => {
    await click("Report a problem");
    checkbox("App log").click();

    await click("Save report");

    expect(api.saveProblemReport).toHaveBeenCalledWith({
        id: report.id,
        parts: ["versions"],
        hideRepositories: true,
    });
    expect(status()).toBe(
        "Saved as report.txt. Nothing was sent: attach the file to your bug report yourself.",
    );
    expect(buttons()).toEqual(["Report a problem"]);
    expect((document.activeElement as HTMLElement).textContent).toBe("Report a problem");
});

it("needs at least one part", async () => {
    await click("Report a problem");
    checkbox("Versions").click();
    checkbox("App log").click();

    await click("Save report");

    expect(api.saveProblemReport).not.toHaveBeenCalled();
    expect(status()).toBe("Choose at least one part.");
});

it("stays as it is when the user cancels the window for saving", async () => {
    api.saveProblemReport.mockResolvedValue(null);
    await click("Report a problem");
    checkbox("App log").click();

    await click("Save report");

    expect(status()).toBe("");
    expect(checkbox("App log").checked).toBe(false);
    expect(buttons()).toEqual(["Save report", "Cancel"]);
});

it("says why the file couldn't be saved", async () => {
    api.saveProblemReport.mockRejectedValue("No space left on device");
    await click("Report a problem");

    await click("Save report");

    expect(status()).toBe("The report was not saved: No space left on device");
    expect(buttons()).toContain("Save report");
});

it("says why there is no report", async () => {
    api.prepareProblemReport.mockRejectedValue("no state");

    await click("Report a problem");

    expect(status()).toBe("The report could not be put together: no state");
    expect(buttons()).toEqual(["Report a problem"]);
});

it("makes a new report each time", async () => {
    await click("Report a problem");
    await click("Cancel");
    expect(shownTexts()).toEqual([]);

    await click("Report a problem");

    expect(api.prepareProblemReport).toHaveBeenCalledTimes(2);
    expect(shownTexts()).toHaveLength(2);
});

it("can't be changed while the window for saving is open", async () => {
    let cancel = () => {};
    api.saveProblemReport.mockReturnValue(
        new Promise((resolve) => {
            cancel = () => resolve(null);
        }),
    );
    await click("Report a problem");
    const names = checkbox("Hide repository names");

    await click("Save report");
    expect(names.closest("[inert]")).not.toBeNull();

    cancel();
    await flush();
    expect(names.closest("[inert]")).toBeNull();
    expect((document.activeElement as HTMLElement).textContent).toBe("Save report");
});

it("opens one window for saving, however often the button is pressed", async () => {
    api.saveProblemReport.mockReturnValue(new Promise(() => {}));
    await click("Report a problem");

    await click("Save report");
    await click("Save report");

    expect(api.saveProblemReport).toHaveBeenCalledOnce();
});

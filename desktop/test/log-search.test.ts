// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB, numbers, OpenLog, settle, textOf } from "./support/open-log";

const TYPING_PAUSE = 200;

let log: OpenLog;

beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-24T12:00:00") });
    log = new OpenLog();
    Object.assign(log.logs.start("Build", ["compile", "Failed to cache", "done"]), {
        state: "succeeded",
    });
    Object.assign(log.logs.start("Test", ["run", "1 failed", "failed: sum"]), { state: "failed" });
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const field = () => log.root.querySelector<HTMLInputElement>('input[type="search"]')!;
const count = () => textOf(log.root.querySelector('.log-search [role="status"]'));
const marks = () => [...log.box.querySelectorAll("mark")].map((mark) => mark.textContent);

async function type(text: string) {
    field().value = text;
    field().dispatchEvent(new Event("input"));
    await vi.advanceTimersByTimeAsync(TYPING_PAUSE);
}

async function press(key: string, options: KeyboardEventInit = {}, on: EventTarget = field()) {
    const event = new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
    });
    const goesOn = on.dispatchEvent(event);
    // The browser submits the form then; the test's DOM doesn't.
    if (key === "Enter" && goesOn && !options.isComposing) field().form?.requestSubmit();
    await settle();
}

describe("searching a log", () => {
    it("counts the lines of all steps and begins in the open one", async () => {
        await log.open();
        expect(log.chosenStep).toMatch(/^Test/);

        await type("FAILED");

        expect(count()).toBe("2 of 3 lines");
        expect(log.currentLine).toBe("1 failed");
        expect(marks()).toEqual(["failed", "failed"]);
        expect(log.logs.api.searchLog).toHaveBeenCalledExactlyOnceWith(JOB, "FAILED");
    });

    it("goes on to the next step, and around", async () => {
        await log.open();
        await type("failed");

        await press("Enter");
        expect([count(), log.currentLine]).toEqual(["3 of 3 lines", "failed: sum"]);
        await press("Enter");
        expect([count(), log.currentLine]).toEqual(["1 of 3 lines", "Failed to cache"]);
        expect(log.chosenStep).toMatch(/^Build/);
        await press("Enter", { shiftKey: true });
        expect([count(), log.currentLine]).toEqual(["3 of 3 lines", "failed: sum"]);
        await log.click("Previous");
        expect(count()).toBe("2 of 3 lines");
        await log.click("Next");
        expect(count()).toBe("3 of 3 lines");
    });

    it("leaves the Enter alone that ends the writing of a character", async () => {
        await log.open();
        await type("failed");

        await press("Enter", { shiftKey: true, isComposing: true });

        expect(count()).toBe("2 of 3 lines");
    });

    it("takes the text as it is, not as a pattern", async () => {
        log.logs.start("Odd", ["a.b (c)", "aXb <b>"]);
        await log.open();

        await type("a.b (");
        expect(marks()).toEqual(["a.b ("]);
        await type("<b>");
        expect(marks()).toEqual(["<b>"]);
        await type("[");
        expect(count()).toBe("Nothing found");
        expect(marks()).toEqual([]);
    });

    it("marks the right place after a letter that is longer in lower case", async () => {
        log.logs.start("Odd", ["İİİ Ende"]);
        await log.open();

        await type("ENDE");

        expect(marks()).toEqual(["Ende"]);
    });

    it("marks text across colors", async () => {
        log.logs.start("Colors", ["sp\u001b[31mlit\u001b[0m up"]);
        // The app looks at the text without colors.
        log.logs.api.searchLog.mockResolvedValue([{ step: 2, lines: [0] }]);
        await log.open();

        await type("split u");

        expect(marks()).toEqual(["sp", "lit", " u"]);
        expect(log.lines()).toEqual(["split up"]);
    });

    it("ends when the field is empty", async () => {
        await log.open();
        await type("failed");

        await press("Escape");

        expect(field().value).toBe("");
        expect([count(), marks(), log.currentLine]).toEqual(["", [], undefined]);
        expect(log.button("Next")).toBeUndefined();
    });

    it("begins with the keyboard", async () => {
        await log.open();
        await type("failed");
        log.box.focus();

        await press("f", { metaKey: true }, document);

        expect(document.activeElement).toBe(field());
        await log.click("All runs");
        const event = new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true });
        document.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
    });

    it("starts anew with another log", async () => {
        await log.open();
        await type("failed");

        await log.click("All runs");
        await log.click("Log of test");

        expect([field().value, count(), marks()]).toEqual(["", "", []]);
    });

    it("isn't mixed up by an answer that comes late", async () => {
        await log.open();
        let arrive = () => {};
        const slow = new Promise<void>((resolve) => {
            arrive = resolve;
        });
        log.logs.api.searchLog.mockImplementationOnce(async () => {
            await slow;
            return [{ step: 0, lines: [0] }];
        });
        await type("comp");

        await type("sum");
        arrive();
        await settle();

        expect([count(), log.currentLine]).toEqual(["1 of 1 line", "failed: sum"]);
    });

    it("doesn't lead to a hit of the text before while it searches", async () => {
        await log.open();
        await type("failed");
        let arrive = () => {};
        const slow = new Promise<void>((resolve) => {
            arrive = resolve;
        });
        log.logs.api.searchLog.mockImplementationOnce(async () => {
            await slow;
            return [{ step: 0, lines: [0] }];
        });
        await type("compile");

        await press("Enter");
        expect(log.currentLine).toBeUndefined();
        arrive();
        await settle();

        expect([count(), log.currentLine]).toEqual(["1 of 1 line", "compile"]);
    });

    it("doesn't count the hits of the text before if it fails", async () => {
        await log.open();
        await type("failed");
        log.logs.api.searchLog.mockRejectedValue("The saved log of this job can't be read.");

        await type("compile");

        expect(count()).toBe("");
        expect(log.button("Next")).toBeUndefined();
    });

    it("gives way if the user chooses a step in the meantime", async () => {
        await log.open();
        let arrive = () => {};
        const slow = new Promise<void>((resolve) => {
            arrive = resolve;
        });
        const answer = log.logs.api.jobLog.getMockImplementation()!;
        log.logs.api.jobLog.mockImplementationOnce(async (...args) => {
            await slow;
            return answer(...args);
        });
        await type("cache");
        expect(log.chosenStep).toMatch(/^Build/);

        log.root.querySelectorAll<HTMLElement>(".job-log-steps button")[1]?.click();
        arrive();
        await settle();

        expect(log.chosenStep).toMatch(/^Test/);
        expect(log.currentLine).toBeUndefined();
    });

    it("says why it doesn't work", async () => {
        await log.open();
        log.logs.api.searchLog.mockRejectedValue(
            "The log of this job isn't on this machine any more.",
        );

        await type("failed");

        expect(textOf(log.root.querySelector('.job-log [role="alert"]'))).toContain("any more");
    });
});

describe("searching while the job runs", () => {
    it("counts new lines and stays where it is", async () => {
        log.logs.state = "following";
        await log.open();
        await type("failed");
        expect(log.button("Follow the log")).toBeDefined();

        log.logs.steps[1]?.lines.push("2 failed");
        await vi.advanceTimersByTimeAsync(1000);

        expect([count(), log.currentLine]).toEqual(["2 of 4 lines", "1 failed"]);
        expect(marks()).toHaveLength(3);
    });

    it("still leads to the first hit if new lines come during the search", async () => {
        log.logs.state = "following";
        await log.open();
        const answer = log.logs.api.searchLog.getMockImplementation()!;
        log.logs.api.searchLog.mockImplementationOnce(async (...args) => {
            await vi.advanceTimersByTimeAsync(1000);
            return answer(...args);
        });

        await type("failed");
        await settle();

        expect([count(), log.currentLine]).toEqual(["2 of 3 lines", "1 failed"]);
    });

    it("goes on following afterwards", async () => {
        log.logs.state = "following";
        await log.open();
        await type("cache");
        expect(log.chosenStep).toMatch(/^Build/);

        await log.click("Follow the log");

        expect(log.chosenStep).toMatch(/^Test/);
    });
});

describe("a hit in lines that aren't there yet", () => {
    beforeEach(async () => {
        log.logs.start("Long", numbers(0, 9000));
        await log.open();
    });

    it("brings the lines around it", async () => {
        expect(log.lines()[0]).toBe("line 7000");

        await type("line 4321");

        expect(log.currentLine).toBe("line 4321");
        expect(log.lines()).toEqual(numbers(3321, 5321));
    });

    it("lets the user go on in both directions", async () => {
        await type("line 4321");

        await log.click("Show earlier lines");
        expect(log.lines()[0]).toBe("line 1321");
        await log.click("Show later lines");
        await log.click("Show later lines");
        expect(log.lines()).toEqual(numbers(1321, 9000));
        expect(log.button("Show later lines")).toBeUndefined();
        expect(log.currentLine).toBe("line 4321");
    });

    it("leads back to the end with a click on the step", async () => {
        await type("line 4321");

        log.root.querySelectorAll<HTMLElement>(".job-log-steps button")[2]?.click();
        await settle();

        expect(log.lines()).toEqual(numbers(7000, 9000));
    });
});

describe("a hit in the middle of a long log that still grows", () => {
    it("stays there while new lines come", async () => {
        log.logs.state = "following";
        const long = log.logs.start("Long", numbers(0, 9000));
        await log.open();
        await type("line 4321");

        long.lines.push(...numbers(9000, 9010));
        await vi.advanceTimersByTimeAsync(2000);

        expect(log.currentLine).toBe("line 4321");
        expect(log.lines()).toEqual(numbers(3321, 5321));

        await log.click("Follow the log");
        expect(log.lines().at(-1)).toBe("line 9009");
        expect(log.button("Show later lines")).toBeUndefined();
    });
});

describe("a log that goes on faster than the window", () => {
    it("goes on after the lines that are gone", async () => {
        log.logs.state = "following";
        const long = log.logs.start("Long", numbers(0, 9000));
        await log.open();
        await type("line 4321");

        Object.assign(long, { oldest: 50_000, lines: numbers(50_000, 51_000) });
        await vi.advanceTimersByTimeAsync(1000);
        await log.click("Show later lines");

        expect(log.lines()).toEqual(numbers(50_000, 51_000));
        expect(log.text).toContain("The first 50000 lines of this step are missing");
        expect(log.button("Show later lines")).toBeUndefined();
    });
});

describe("the first error", () => {
    it("is one click away", async () => {
        log.logs.firstError = { step: 0, line: 1 };
        await log.open();

        await log.click("First error");

        expect(log.chosenStep).toMatch(/^Build/);
        expect(log.currentLine).toBe("Failed to cache");
    });

    it("is missing in a log without one", async () => {
        await log.open();

        await log.click("First error");

        expect(count()).toBe("This log marks no error.");
    });
});

describe("taking a log along", () => {
    it("copies the step that is open", async () => {
        await log.open();

        await log.click("Copy this step");

        expect(log.logs.api.copyLogStep).toHaveBeenCalledWith(JOB, 1);
        expect(log.text).toContain("Copied the step Test.");
    });

    it("exports all steps", async () => {
        await log.open();

        await log.click("Export all steps");

        expect(log.logs.api.exportLog).toHaveBeenCalledWith(JOB);
        expect(log.text).toContain("Saved all steps as backyard-log-9001.txt.");
    });

    it("says nothing when the user cancels, and why it failed", async () => {
        log.logs.api.exportLog.mockResolvedValueOnce(null);
        await log.open();
        await log.click("Export all steps");
        expect(log.text).not.toContain("Saved all steps");

        log.logs.api.exportLog.mockRejectedValueOnce("No space left on device");
        await log.click("Export all steps");
        expect(textOf(log.root.querySelector('.job-log [role="alert"]'))).toBe(
            "No space left on device",
        );
    });
});

describe("a log that isn't there any more", () => {
    it("can't be searched or exported, but opened on GitHub", async () => {
        log.logs.api.jobLog.mockRejectedValue(
            "The log of this job isn't on this machine any more.",
        );

        await log.open();

        expect(textOf(log.root.querySelector('.job-log [role="alert"]'))).toContain("any more");
        expect(log.button("Export all steps")).toBeUndefined();
        expect(log.button("First error")).toBeUndefined();
        expect(log.button("Open on GitHub")).toBeDefined();
    });
});

describe("a log with gaps", () => {
    it("says how many lines are missing at the start of a step", async () => {
        log.logs.start("Long", numbers(1234, 1300)).oldest = 1234;
        await log.open();

        expect(log.text).toContain("The first 1234 lines of this step are missing");
        await log.click("Build Passed –");
        expect(log.text).not.toContain("are missing");
    });

    it("says that the end is missing", async () => {
        log.logs.isIncomplete = true;
        await log.open();

        expect(log.text).toContain("Lines can be missing in this log");
        expect(log.lines()).toHaveLength(3);
    });
});

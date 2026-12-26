import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Poller } from "../src/shared/polling";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const seconds = (amount: number) => vi.advanceTimersByTimeAsync(amount * 1000);

describe("Poller", () => {
    it("asks right away and then less and less often", async () => {
        const task = vi.fn(async () => {});
        const poller = new Poller(task, { delays: [10_000, 20_000] });
        expect(task).not.toHaveBeenCalled();

        poller.setActive(true);
        expect(task).toHaveBeenCalledTimes(1);

        await seconds(10);
        expect(task).toHaveBeenCalledTimes(2);
        await seconds(19);
        expect(task).toHaveBeenCalledTimes(2);
        await seconds(1);
        expect(task).toHaveBeenCalledTimes(3);
        await seconds(20);
        expect(task).toHaveBeenCalledTimes(4);
    });

    it("stops when it is no longer needed", async () => {
        const task = vi.fn(async () => {});
        const poller = new Poller(task, { delays: [1000] });
        poller.setActive(true);

        poller.setActive(false);
        await seconds(60);

        expect(task).toHaveBeenCalledTimes(1);
    });

    it("never asks twice at once, and goes on after a failure", async () => {
        let fail: (error: Error) => void = () => {};
        const task = vi.fn(
            () =>
                new Promise<void>((_, reject) => {
                    fail = reject;
                }),
        );
        const poller = new Poller(task, { delays: [1000] });
        poller.setActive(true);
        await seconds(60);
        poller.setActive(false);
        poller.setActive(true);
        expect(task).toHaveBeenCalledTimes(1);

        fail(new Error("no answer"));
        await seconds(1);

        expect(task).toHaveBeenCalledTimes(2);
    });

    it("starts over with short waits when something may have changed", async () => {
        const task = vi.fn(async () => {});
        const poller = new Poller(task, { delays: [10_000, 300_000] });
        poller.setActive(true);
        await seconds(10);
        expect(task).toHaveBeenCalledTimes(2);

        poller.startOver();
        expect(task).toHaveBeenCalledTimes(3);
        await seconds(10);

        expect(task).toHaveBeenCalledTimes(4);
    });

    it("keeps its distance however often the user comes back", async () => {
        const task = vi.fn(async () => {});
        const poller = new Poller(task, { delays: [60_000], minGap: 10_000 });
        poller.setActive(true);

        for (let visit = 0; visit < 5; visit += 1) {
            poller.setActive(false);
            poller.setActive(true);
            poller.startOver();
        }
        expect(task).toHaveBeenCalledTimes(1);

        await seconds(10);
        expect(task).toHaveBeenCalledTimes(2);
    });

    it("does nothing when it starts over while it isn't needed", async () => {
        const task = vi.fn(async () => {});
        new Poller(task, { delays: [1000] }).startOver();
        await seconds(60);

        expect(task).not.toHaveBeenCalled();
    });
});

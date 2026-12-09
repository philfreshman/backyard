import { describe, expect, test } from "vite-plus/test";
import { systemClock } from "./clock.ts";
import { FakeClock } from "./fake.ts";

describe("systemClock", () => {
	test("answers the time and sleeps", async () => {
		const before = Date.now();
		await systemClock.sleep(20);
		expect(systemClock.now().getTime() - before).toBeGreaterThanOrEqual(19);
	});

	test("a sleep ends at once when it is aborted", async () => {
		const abort = new AbortController();
		const before = Date.now();
		const sleeping = systemClock.sleep(60_000, abort.signal);
		abort.abort();
		await sleeping;
		expect(Date.now() - before).toBeLessThan(1_000);
	});

	test("a sleep that was aborted before it began does not wait", async () => {
		await expect(
			systemClock.sleep(60_000, AbortSignal.abort()),
		).resolves.toBeUndefined();
	});
});

describe("FakeClock", () => {
	test("moves only when the test moves it, and wakes the sleeps that are due", async () => {
		const clock = new FakeClock(new Date("2026-12-01T10:00:00Z"));
		const short = clock.sleep(1_000);
		void clock.sleep(5_000);

		clock.advance(2_000);

		await short;
		expect(clock.now()).toEqual(new Date("2026-12-01T10:00:02Z"));
		expect(clock.sleeping).toBe(1);
	});

	test("tells when the next sleep ends", () => {
		const clock = new FakeClock(new Date("2026-12-01T10:00:00Z"));
		expect(clock.nextWakeAt).toBeUndefined();

		void clock.sleep(5_000);
		void clock.sleep(2_000);

		expect(clock.nextWakeAt).toEqual(new Date("2026-12-01T10:00:02Z"));
	});

	test("an aborted sleep ends at once", async () => {
		const clock = new FakeClock();
		const abort = new AbortController();
		const sleeping = clock.sleep(1_000, abort.signal);

		abort.abort();

		await expect(sleeping).resolves.toBeUndefined();
		expect(clock.sleeping).toBe(0);
	});
});

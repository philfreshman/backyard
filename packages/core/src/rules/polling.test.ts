import { describe, expect, test } from "vite-plus/test";
import { nextRoundDelay } from "./polling.ts";

const now = new Date("2026-12-09T12:00:00Z");
const inSeconds = (seconds: number) => new Date(now.getTime() + seconds * 1000);

describe("nextRoundDelay", () => {
	test("is the interval before GitHub has told the budget", () => {
		expect(nextRoundDelay({ intervalMs: 2_000, now })).toBe(2_000);
	});

	test("is the interval while most of the budget is left", () => {
		const rateLimit = {
			limit: 5_000,
			remaining: 1_000,
			resetAt: inSeconds(900),
		};
		expect(nextRoundDelay({ intervalMs: 2_000, rateLimit, now })).toBe(2_000);
	});

	test("is five times the interval once less than a fifth of the budget is left", () => {
		const rateLimit = { limit: 5_000, remaining: 999, resetAt: inSeconds(900) };
		expect(nextRoundDelay({ intervalMs: 2_000, rateLimit, now })).toBe(10_000);
	});

	test("waits for the reset once the budget is used up", () => {
		const rateLimit = { limit: 5_000, remaining: 0, resetAt: inSeconds(900) };
		expect(nextRoundDelay({ intervalMs: 2_000, rateLimit, now })).toBe(900_000);
	});

	test("is the interval when a used-up budget has been reset already", () => {
		const rateLimit = { limit: 5_000, remaining: 0, resetAt: inSeconds(-5) };
		expect(nextRoundDelay({ intervalMs: 2_000, rateLimit, now })).toBe(2_000);
	});

	test("waits until GitHub's retry time after a refusal for the rate limit", () => {
		const delay = nextRoundDelay({
			intervalMs: 2_000,
			retryAt: inSeconds(60),
			now,
		});
		expect(delay).toBe(60_000);
	});

	test("keeps the interval when GitHub's retry time is sooner", () => {
		const delay = nextRoundDelay({
			intervalMs: 2_000,
			retryAt: inSeconds(1),
			now,
		});
		expect(delay).toBe(2_000);
	});
});

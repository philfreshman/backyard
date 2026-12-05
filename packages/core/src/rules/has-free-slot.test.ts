import { describe, expect, test } from "vite-plus/test";
import { hasFreeSlot } from "./has-free-slot.ts";

describe("hasFreeSlot", () => {
	test("is true while fewer jobs run than the limit", () => {
		expect(hasFreeSlot(2, 3)).toBe(true);
	});

	test("is false once the limit is reached", () => {
		expect(hasFreeSlot(3, 3)).toBe(false);
	});

	test("is false above the limit, for example after the limit was lowered", () => {
		expect(hasFreeSlot(4, 3)).toBe(false);
	});
});

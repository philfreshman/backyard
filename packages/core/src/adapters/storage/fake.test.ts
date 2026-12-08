import { describe, expect, test } from "vite-plus/test";
import { MemoryStore } from "./fake.ts";

describe("MemoryStore", () => {
	test("answers what it was given, then what was saved", async () => {
		const store = new MemoryStore({ repos: ["me/app"] });
		expect(await store.load()).toEqual({ value: { repos: ["me/app"] } });

		await store.save({ repos: [] });

		expect(await store.load()).toEqual({ value: { repos: [] } });
		expect(store.value).toEqual({ repos: [] });
	});

	test("a change to a loaded value is not saved, as with a file", async () => {
		const store = new MemoryStore({ repos: ["me/app"] });

		(await store.load()).value.repos.push("me/site");

		expect(store.value).toEqual({ repos: ["me/app"] });
	});
});

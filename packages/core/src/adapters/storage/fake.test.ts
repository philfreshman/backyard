import { describe, expect, test } from "vite-plus/test";
import { MemoryStore, MemoryTokens } from "./fake.ts";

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

describe("MemoryTokens", () => {
	test("sets, reads and forgets a token, which a test can read too", async () => {
		const tokens = new MemoryTokens({ runnerStatus: "status-token" });

		await tokens.set("app", "app-token");
		expect(await tokens.get("app")).toBe("app-token");
		expect(tokens.tokens.get("runnerStatus")).toBe("status-token");

		await tokens.delete("app");
		expect(await tokens.get("app")).toBeUndefined();
	});
});

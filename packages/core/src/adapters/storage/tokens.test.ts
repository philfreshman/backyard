import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { NodeFiles } from "../gates/node-files.ts";
import { MemoryStore } from "./fake.ts";
import { EncryptedTokens, type Encryption, encryptedTokens } from "./tokens.ts";

/** Stands in for Electron's `safeStorage`: "encrypts" by reversing the bytes. */
class FakeEncryption implements Encryption {
	encryptString(plainText: string): Buffer {
		return Buffer.from(plainText).reverse();
	}

	decryptString(encrypted: Buffer): string {
		return Buffer.from(encrypted).reverse().toString();
	}
}

function tokens() {
	const store = new MemoryStore({});
	const encryption = new FakeEncryption();
	return {
		store,
		encryption,
		tokens: new EncryptedTokens({ store, encryption }),
	};
}

describe("EncryptedTokens", () => {
	test("has no token until one is set", async () => {
		expect(await tokens().tokens.get("app")).toBeUndefined();
	});

	test("reads back a token it set, and stores it only encrypted", async () => {
		const { store, tokens: stored } = tokens();

		await stored.set("app", "github_pat_secret");

		expect(await stored.get("app")).toBe("github_pat_secret");
		expect(JSON.stringify(store.value)).not.toContain("github_pat_secret");
	});

	test("forgets a deleted token and keeps the other", async () => {
		const { tokens: stored } = tokens();
		await stored.set("app", "app-token");
		await stored.set("runnerStatus", "status-token");

		await stored.delete("app");
		await stored.delete("app");

		expect(await stored.get("app")).toBeUndefined();
		expect(await stored.get("runnerStatus")).toBe("status-token");
	});

	test("keeps both tokens when they are set at the same time", async () => {
		const { tokens: stored } = tokens();

		await Promise.all([
			stored.set("app", "app-token"),
			stored.set("runnerStatus", "status-token"),
		]);

		expect(await stored.get("app")).toBe("app-token");
		expect(await stored.get("runnerStatus")).toBe("status-token");
	});
});

describe("encryptedTokens", () => {
	test("keeps the tokens encrypted in tokens.json in the data folder", async () => {
		const folder = await mkdtemp(join(tmpdir(), "backyard-tokens-"));
		try {
			const files = new NodeFiles();
			const encryption = new FakeEncryption();
			await encryptedTokens(folder, files, encryption).set("app", "secret");

			const file = await readFile(join(folder, "tokens.json"), "utf8");
			expect(file).not.toContain("secret");
			expect(await encryptedTokens(folder, files, encryption).get("app")).toBe(
				"secret",
			);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});
});

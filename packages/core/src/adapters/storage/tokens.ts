import * as z from "zod";
import type { Files } from "../gates/files.ts";
import { JsonFile } from "./json-file.ts";
import type { Store } from "./store.ts";

/**
 * The GitHub tokens the app keeps: its own (`app`), and the value it sets
 * as `RUNNER_STATUS_TOKEN` in each repo it adds (`runnerStatus`). See
 * "GitHub access" in docs/github-access.md.
 */
export type TokenName = "app" | "runnerStatus";

/**
 * The app's secrets. The app gets one passed in, so tests use
 * `MemoryTokens`; `encryptedTokens` makes the real one. The CLI never reads
 * a token: it asks the running app. Every method throws what the encryption
 * throws, such as when the keychain refuses the app its key.
 */
export interface Tokens {
	/** The token; undefined when none is set. */
	get(name: TokenName): Promise<string | undefined>;
	set(name: TokenName, token: string): Promise<void>;
	/** Forgets the token. One that is not set is no error. */
	delete(name: TokenName): Promise<void>;
}

/**
 * Encrypts with a key that never leaves the macOS keychain. Electron's
 * `safeStorage` has this shape, so the desktop app passes it as it is, and
 * core does not depend on Electron.
 */
export interface Encryption {
	encryptString(plainText: string): Buffer;
	decryptString(encrypted: Buffer): string;
}

/** The encrypted tokens as base64, as `tokens.json` holds them. */
const encryptedTokensSchema = z.object({
	app: z.base64().optional(),
	runnerStatus: z.base64().optional(),
});

export type EncryptedTokenList = z.infer<typeof encryptedTokensSchema>;

/** The tokens, encrypted with `Encryption` and kept in a `Store`. */
export class EncryptedTokens implements Tokens {
	readonly #store: Store<EncryptedTokenList>;
	readonly #encryption: Encryption;
	/**
	 * The last change: each change reads the stored tokens after the one
	 * before has saved them, so two changes at once both land.
	 */
	#lastChange: Promise<void> = Promise.resolve();

	constructor(options: {
		store: Store<EncryptedTokenList>;
		encryption: Encryption;
	}) {
		this.#store = options.store;
		this.#encryption = options.encryption;
	}

	async get(name: TokenName): Promise<string | undefined> {
		const encrypted = (await this.#store.load()).value[name];
		if (encrypted === undefined) return undefined;
		return this.#encryption.decryptString(Buffer.from(encrypted, "base64"));
	}

	async set(name: TokenName, token: string): Promise<void> {
		const encrypted = this.#encryption.encryptString(token).toString("base64");
		return this.#change((tokens) => ({ ...tokens, [name]: encrypted }));
	}

	async delete(name: TokenName): Promise<void> {
		return this.#change(({ [name]: _deleted, ...others }) => others);
	}

	/** Saves `change` of the stored tokens, after every earlier change. */
	#change(
		change: (tokens: EncryptedTokenList) => EncryptedTokenList,
	): Promise<void> {
		const saved = this.#lastChange.then(async () => {
			const { value } = await this.#store.load();
			await this.#store.save(change(value));
		});
		// A failed change is its caller's error; the next change still runs.
		this.#lastChange = saved.catch(() => undefined);
		return saved;
	}
}

/**
 * The tokens in `tokens.json` in the data folder, encrypted with
 * `encryption`: Electron's `safeStorage` in the desktop app.
 */
export function encryptedTokens(
	dataFolder: string,
	files: Files,
	encryption: Encryption,
): Tokens {
	const store = new JsonFile({
		path: `${dataFolder}/tokens.json`,
		schema: encryptedTokensSchema,
		files,
	});
	return new EncryptedTokens({ store, encryption });
}

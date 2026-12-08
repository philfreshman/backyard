import type { Loaded, Store } from "./store.ts";
import type { TokenName, Tokens } from "./tokens.ts";

/**
 * A store in memory, for tests of the code that uses the settings or the
 * repo list. A test checks what the code under test saved through `value`.
 */
export class MemoryStore<Value> implements Store<Value> {
	/** What was saved last, or the starting value. */
	value: Value;

	constructor(value: Value) {
		this.value = structuredClone(value);
	}

	async load(): Promise<Loaded<Value>> {
		return { value: structuredClone(this.value) };
	}

	async save(value: Value): Promise<void> {
		this.value = structuredClone(value);
	}
}

/**
 * Tokens in memory, unencrypted, for tests of the code that uses them. A test
 * checks what the code under test set through `tokens`.
 */
export class MemoryTokens implements Tokens {
	readonly tokens: Map<TokenName, string>;

	constructor(tokens: Partial<Record<TokenName, string>> = {}) {
		this.tokens = new Map(Object.entries(tokens) as Array<[TokenName, string]>);
	}

	async get(name: TokenName): Promise<string | undefined> {
		return this.tokens.get(name);
	}

	async set(name: TokenName, token: string): Promise<void> {
		this.tokens.set(name, token);
	}

	async delete(name: TokenName): Promise<void> {
		this.tokens.delete(name);
	}
}

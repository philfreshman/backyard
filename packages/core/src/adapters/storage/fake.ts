import type { Loaded, Store } from "./store.ts";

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

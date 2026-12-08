/**
 * A value the app keeps between its runs, such as the settings or the repo
 * list. The app gets one passed in, so tests use `MemoryStore`;
 * `settingsFile` and `reposFile` are the real ones, JSON files.
 */
export interface Store<Value> {
	/**
	 * The stored value, or the defaults when there is none. A stored value
	 * that cannot be read, because it is broken or in an old format, gives
	 * the defaults too, and is kept as `backup` instead of being lost.
	 */
	load(): Promise<Loaded<Value>>;
	/**
	 * Replaces the stored value as a whole, so a crash cannot leave half of
	 * it. Throws, and keeps the stored value, when `value` is one that `load`
	 * could not read back.
	 */
	save(value: Value): Promise<void>;
}

export interface Loaded<Value> {
	value: Value;
	/** Where the stored value went that could not be read, if there was one. */
	backup?: string;
}

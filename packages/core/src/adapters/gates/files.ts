/**
 * The file system calls the gates adapter makes in the app's data folder, so
 * the tests of `RunnerGates` can put `FakeFiles` in their place. `NodeFiles`
 * makes them with `node:fs`. Every path is absolute.
 */
export interface Files {
	exists(path: string): Promise<boolean>;
	/**
	 * The names in a folder; none when it does not exist or is a file, such
	 * as the `.DS_Store` that Finder writes.
	 */
	list(folder: string): Promise<string[]>;
	/** A file's text; undefined when it does not exist. */
	readText(path: string): Promise<string | undefined>;
	/**
	 * Writes a file, and the folders it is in. It replaces the file rather
	 * than writing into it, so the other names of a hard-linked file keep
	 * their content: the shared runner install stays as it is when a gate's
	 * `bin/` gets its stub `Runner.Worker`. The file holds the old text or
	 * the new one, never part of one: not after a crash or a power loss, and
	 * not when two writes run at once.
	 */
	writeText(
		path: string,
		text: string,
		options?: { executable?: boolean },
	): Promise<void>;
	/** Makes a folder and the folders it is in. */
	makeFolder(path: string): Promise<void>;
	/**
	 * Makes `to` with the same folders as `from`, and a hard link in it to
	 * each of the files of `from`, so it takes no disk space of its own.
	 * Throws at anything that is neither a file nor a folder.
	 */
	linkTree(from: string, to: string): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	/** Removes a file, or a folder with all it holds. What is gone is no error. */
	remove(path: string): Promise<void>;
	/** The SHA-256 of a file's content, as hex. */
	sha256(path: string): Promise<string>;
}

import { parse } from "node:path";
import type * as z from "zod";
import { type Settings, settingsSchema } from "../../rules/settings.ts";
import type { Files } from "../gates/files.ts";
import { type RepoList, repoListSchema } from "./repo-list.ts";
import type { Loaded, Store } from "./store.ts";

/** A value kept as a JSON file, read through a zod schema. */
export class JsonFile<Value> implements Store<Value> {
	readonly #path: string;
	readonly #schema: z.ZodType<Value, unknown>;
	readonly #files: Files;
	/**
	 * The last load or save: each waits for the one before, so no save is
	 * lost, a load reads what the saves before it wrote, and only one load
	 * moves a broken file aside.
	 */
	#last: Promise<unknown> = Promise.resolve();

	constructor(options: {
		path: string;
		/** Reads the file; `parse({})` gives the defaults. */
		schema: z.ZodType<Value, unknown>;
		files: Files;
	}) {
		this.#path = options.path;
		this.#schema = options.schema;
		this.#files = options.files;
	}

	async load(): Promise<Loaded<Value>> {
		return this.#afterTheLast(async () => {
			const text = await this.#files.readText(this.#path);
			if (text === undefined) return { value: this.#defaults() };
			const stored = this.#schema.safeParse(parseJson(text));
			if (stored.success) return { value: stored.data };
			return { value: this.#defaults(), backup: await this.#keepBroken() };
		});
	}

	/** Throws, and keeps the file, when `value` is one `load` would refuse. */
	async save(value: Value): Promise<void> {
		const text = `${JSON.stringify(this.#schema.parse(value), null, "\t")}\n`;
		return this.#afterTheLast(() => this.#files.writeText(this.#path, text));
	}

	/** Runs `task` once every load and save started before has ended. */
	#afterTheLast<T>(task: () => Promise<T>): Promise<T> {
		const result = this.#last.then(task);
		// A failed task is its caller's error; the next one still runs.
		this.#last = result.catch(() => undefined);
		return result;
	}

	#defaults(): Value {
		return this.#schema.parse({});
	}

	/** Moves the file aside, under a name with the time, and answers where. */
	async #keepBroken(): Promise<string> {
		const { dir, name, ext } = parse(this.#path);
		const time = new Date().toISOString().replaceAll(":", "-");
		const backup = `${dir}/${name}-broken-${time}${ext}`;
		await this.#files.rename(this.#path, backup);
		return backup;
	}
}

/** The JSON value of `text`; undefined when it is not JSON. */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The app's settings, in `settings.json` in the data folder. */
export function settingsFile(
	dataFolder: string,
	files: Files,
): Store<Settings> {
	return new JsonFile({
		path: `${dataFolder}/settings.json`,
		schema: settingsSchema,
		files,
	});
}

/** The repos Backyard serves, in `repos.json` in the data folder. */
export function reposFile(dataFolder: string, files: Files): Store<RepoList> {
	return new JsonFile({
		path: `${dataFolder}/repos.json`,
		schema: repoListSchema,
		files,
	});
}

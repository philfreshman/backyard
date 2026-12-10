import { describe, expect, test } from "vite-plus/test";
import { dataFolder } from "./data-folder.ts";

const appData = "/Users/me/Library/Application Support";

describe("dataFolder", () => {
	test("is backyard in the Mac's folder for app data", () => {
		expect(dataFolder({}, appData)).toBe(
			"/Users/me/Library/Application Support/backyard",
		);
	});

	test("BACKYARD_DATA_FOLDER replaces it, so a run from source can keep its data apart", () => {
		expect(
			dataFolder({ BACKYARD_DATA_FOLDER: "/tmp/backyard-dev" }, appData),
		).toBe("/tmp/backyard-dev");
	});

	test("a relative BACKYARD_DATA_FOLDER is refused: it would land in the folder the script runs in, inside the repo", () => {
		expect(() =>
			dataFolder({ BACKYARD_DATA_FOLDER: "dev-data" }, appData),
		).toThrow("BACKYARD_DATA_FOLDER must be an absolute path, not dev-data");
	});
});

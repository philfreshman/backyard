import { describe, expect, test } from "vite-plus/test";
import { pickNodeFolder } from "../node-version.ts";

const INSTALLED = [
	"v18.20.8",
	"v22.22.0",
	"v24.10.0",
	"v24.11.0",
	"v24.9.3",
	"v25.2.1",
];

describe("pickNodeFolder", () => {
	test("picks the newest install of the needed major", () => {
		expect(pickNodeFolder("24", INSTALLED)).toBe("v24.11.0");
	});

	test("picks nothing when nvm has no install of that major", () => {
		expect(pickNodeFolder("20", INSTALLED)).toBeUndefined();
	});

	test("skips what is not a Node version, such as .DS_Store", () => {
		expect(pickNodeFolder("24", [".DS_Store", "v24.x", "v24.1.0"])).toBe(
			"v24.1.0",
		);
	});
});

import { describe, expect, test } from "vite-plus/test";
import { answerMessage, type ControlledCore } from "./handlers.ts";

/** Stands in for core: answers `status` with `state`, and nothing else. */
function coreAnswering(state: string): ControlledCore {
	return { status: () => ({ state }) } as unknown as ControlledCore;
}

describe("answerMessage", () => {
	test("answers a message given as a value, as Electron's IPC brings it", async () => {
		const answer = await answerMessage(coreAnswering("running"), {
			type: "status",
		});

		expect(answer).toEqual({ ok: true, result: { state: "running" } });
	});

	test("refuses a message it cannot read, without repeating its values", async () => {
		const answer = await answerMessage(coreAnswering("running"), {
			type: "set-token",
			name: "app",
			token: "ghp_secret with a space",
		});

		expect(answer).toMatchObject({
			ok: false,
			error: { code: "invalid-message" },
		});
		expect(JSON.stringify(answer)).not.toContain("ghp_secret");
	});

	test("refuses an app token that is not fine-grained, saying why without repeating it", async () => {
		const answer = await answerMessage(coreAnswering("running"), {
			type: "set-token",
			name: "app",
			token: "ghp_classicSecret",
		});

		expect(answer).toEqual({
			ok: false,
			error: {
				code: "invalid-message",
				message:
					"token: Must be a fine-grained token, which starts with github_pat_",
			},
		});
	});

	test("refuses subscribe: core's events reach the window without it", async () => {
		const answer = await answerMessage(coreAnswering("running"), {
			type: "subscribe",
		});

		expect(answer).toMatchObject({
			ok: false,
			error: { code: "invalid-message" },
		});
	});
});

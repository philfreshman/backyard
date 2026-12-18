import { describe, expect, test } from "vite-plus/test";
import type { CoreEvent } from "./app/core.ts";
import { MemoryCore } from "./testing.ts";

const app = { name: "me/app", paused: false, dockerAccess: false };

describe("MemoryCore", () => {
	test("once started, answers status as a core that runs: Docker ready, each repo's gate online", async () => {
		const backyard = new MemoryCore({ repos: [app] });

		await backyard.start();

		expect(await backyard.answer({ type: "status" })).toMatchObject({
			ok: true,
			result: {
				state: "running",
				dockerReady: true,
				repos: [{ ...app, gate: "online" }],
			},
		});
	});

	test("starts with the settings changed as the setup says, the rest at their defaults", async () => {
		const backyard = new MemoryCore({
			settings: { capacity: { whenFull: "queue" } },
		});

		await backyard.start();

		expect(await backyard.answer({ type: "status" })).toMatchObject({
			result: {
				settings: {
					capacity: { maxParallelJobs: 3, whenFull: "queue" },
					github: { pollSeconds: 2 },
				},
			},
		});
	});

	test("sends core's events, and runs core's next round when told: Docker that went away is not ready", async () => {
		const backyard = new MemoryCore();
		await backyard.start();
		const events: CoreEvent[] = [];
		backyard.onEvent((event) => events.push(event));

		backyard.engine.goAway();
		await backyard.nextRound();

		expect(events).toEqual([{ type: "docker", ready: false }]);
		expect(await backyard.answer({ type: "status" })).toMatchObject({
			result: { dockerReady: false },
		});
	});
});

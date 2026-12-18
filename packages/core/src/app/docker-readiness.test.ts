import { describe, expect, test } from "vite-plus/test";
import { FakeClock } from "../adapters/clock/fake.ts";
import { ContainerEngineError } from "../adapters/docker/engine.ts";
import { FakeContainerEngine } from "../adapters/docker/fake.ts";
import { DockerReadiness } from "./docker-readiness.ts";

function setup(adopt: () => Promise<void> = async () => undefined) {
	const engine = new FakeContainerEngine();
	const clock = new FakeClock();
	const appStops = new AbortController();
	const changes: boolean[] = [];
	const errors: string[] = [];
	let adoptions = 0;
	const docker = new DockerReadiness({
		engine,
		clock,
		appStopping: appStops.signal,
		adopt: async () => {
			adoptions += 1;
			await adopt();
		},
		changed: (ready) => changes.push(ready),
		reportError: (message) => errors.push(message),
	});
	return {
		docker,
		engine,
		clock,
		appStops,
		changes,
		errors,
		adoptions: () => adoptions,
	};
}

describe("DockerReadiness.check", () => {
	test("is ready once Docker answers, the containers are adopted and the images prepared", async () => {
		const { docker, engine, changes, adoptions } = setup();
		engine.reachable = false;
		await docker.check();
		expect(docker.ready).toBe(false);

		engine.reachable = true;
		await docker.check();

		expect(docker.ready).toBe(true);
		expect(adoptions()).toBe(1);
		expect(engine.calls.map(({ method }) => method)).toEqual(["prepare"]);
		expect(changes).toEqual([false, true]);
	});

	test("adopts again at the next check when the containers could not be checked", async () => {
		let fails = true;
		const { docker, errors, adoptions } = setup(async () => {
			if (fails) throw new Error("listing failed");
		});
		await docker.check();
		expect(docker.ready).toBe(false);
		expect(errors).toEqual([
			"The containers of an earlier run could not be checked: listing failed",
		]);

		fails = false;
		await docker.check();

		expect(docker.ready).toBe(true);
		expect(adoptions()).toBe(2);
	});

	test("tries a failed prepare again only after a minute", async () => {
		const { docker, engine, clock, errors } = setup();
		engine.failNext("prepare", new ContainerEngineError("pull failed", 500));
		await docker.check();
		expect(errors).toEqual([
			"Docker could not get the job images: pull failed",
		]);

		clock.advance(59_999);
		await docker.check();
		expect(docker.ready).toBe(false);

		clock.advance(1);
		await docker.check();
		expect(docker.ready).toBe(true);
		expect(engine.calls.map(({ method }) => method)).toEqual([
			"prepare",
			"prepare",
		]);
	});

	test("prepares the images again, without adopting again, once Docker is back", async () => {
		const { docker, engine, changes, adoptions } = setup();
		await docker.check();
		engine.goAway();
		await docker.check();
		engine.comeBack();

		await docker.check();

		expect(docker.ready).toBe(true);
		expect(adoptions()).toBe(1);
		expect(engine.calls.map(({ method }) => method)).toEqual([
			"prepare",
			"prepare",
		]);
		expect(changes).toEqual([true, false, true]);
	});
});

describe("DockerReadiness.nextReady", () => {
	test("resolves at the next check that finds Docker ready, not before", async () => {
		const { docker, engine } = setup();
		engine.reachable = false;
		let woken = false;
		const waiting = docker.nextReady().then(() => {
			woken = true;
		});

		// A wake during the check would have set `woken` before it returns.
		await docker.check();
		expect(woken).toBe(false);

		engine.reachable = true;
		await docker.check();
		await waiting;
		expect(woken).toBe(true);
	});

	test("resolves when the app stops, and at once after that", async () => {
		const { docker, appStops } = setup();
		const waiting = docker.nextReady();

		appStops.abort();

		await waiting;
		await docker.nextReady();
	});
});

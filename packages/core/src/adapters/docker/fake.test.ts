import { describe, expect, test } from "vite-plus/test";
import { ContainerEngineError, type JobSpec } from "./engine.ts";
import { FakeContainerEngine } from "./fake.ts";

function spec(name: string, overrides: Partial<JobSpec> = {}): JobSpec {
	return {
		name,
		repo: "me/app",
		runnerId: 7,
		encodedJitConfig: "jit",
		diagFolder: `/data/job-folders/${name}`,
		dockerAccess: false,
		...overrides,
	};
}

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
	const all: string[] = [];
	for await (const line of lines) all.push(line);
	return all;
}

describe("FakeContainerEngine", () => {
	test("a started job runs until it exits with a code", async () => {
		const engine = new FakeContainerEngine();
		await engine.startJob(spec("backyard-1"));

		expect(await engine.listJobs()).toEqual([
			{
				name: "backyard-1",
				repo: "me/app",
				runnerId: 7,
				running: true,
				createdAt: expect.any(Date),
			},
		]);
		const exit = engine.waitForExit("backyard-1");
		engine.exit("backyard-1", 3);
		expect(await exit).toBe(3);
		expect((await engine.listJobs())[0]?.running).toBe(false);
	});

	test("output follows the job until it exits", async () => {
		const engine = new FakeContainerEngine();
		await engine.startJob(spec("backyard-1"));
		engine.print("backyard-1", "Listening for Jobs");

		const lines = collect(engine.output("backyard-1"));
		engine.print("backyard-1", "Running job: test");
		engine.exit("backyard-1", 1);

		expect(await lines).toEqual(["Listening for Jobs", "Running job: test"]);
	});

	test("stopJob ends a running job, and is no error once it has ended", async () => {
		const engine = new FakeContainerEngine();
		await engine.startJob(spec("backyard-1"));

		await engine.stopJob("backyard-1");
		expect(await engine.waitForExit("backyard-1")).toBe(143);
		await engine.stopJob("backyard-1");
		await engine.stopJob("gone");
	});

	test("removeJob removes a job, and is no error when it is gone", async () => {
		const engine = new FakeContainerEngine();
		await engine.startJob(spec("backyard-1"));
		const exit = engine.waitForExit("backyard-1");

		await engine.removeJob("backyard-1");
		await engine.removeJob("backyard-1");
		expect(await exit).toBe(137);
		expect(await engine.listJobs()).toEqual([]);
	});

	test("a name in use is refused", async () => {
		const engine = new FakeContainerEngine();
		await engine.startJob(spec("backyard-1"));

		await expect(engine.startJob(spec("backyard-1"))).rejects.toMatchObject({
			name: "ContainerEngineError",
			status: 409,
		});
	});

	test("waiting for a container that is gone fails", async () => {
		const engine = new FakeContainerEngine();
		await expect(engine.waitForExit("gone")).rejects.toMatchObject({
			name: "ContainerEngineError",
			status: 404,
		});
	});

	test("removeLeftovers removes the jobs that no longer run", async () => {
		const engine = new FakeContainerEngine();
		await engine.startJob(spec("backyard-1"));
		await engine.startJob(spec("backyard-2"));
		engine.exit("backyard-1", 0);

		expect(await engine.removeLeftovers()).toEqual(["backyard-1"]);
		expect((await engine.listJobs()).map((job) => job.name)).toEqual([
			"backyard-2",
		]);
	});

	test("records each call and fails one when asked", async () => {
		const engine = new FakeContainerEngine();
		engine.failNext("prepare", new ContainerEngineError("pull failed", 500));

		await expect(engine.prepare()).rejects.toThrow("pull failed");
		await engine.prepare();
		await engine.startJob(spec("backyard-1", { dockerAccess: true }));

		expect(engine.calls.map((call) => call.method)).toEqual([
			"prepare",
			"prepare",
			"startJob",
		]);
		expect(engine.jobs.get("backyard-1")?.spec.dockerAccess).toBe(true);
	});

	test("refuses a job with Docker access until prepare has succeeded, as the real engine does", async () => {
		const engine = new FakeContainerEngine();
		engine.failNext("prepare", new ContainerEngineError("pull failed", 500));
		await expect(engine.prepare()).rejects.toThrow("pull failed");

		await expect(
			engine.startJob(spec("backyard-1", { dockerAccess: true })),
		).rejects.toMatchObject({ name: "ContainerEngineError", status: 0 });
		expect(engine.jobs.has("backyard-1")).toBe(false);
		await engine.prepare();
		await engine.startJob(spec("backyard-1", { dockerAccess: true }));
	});

	test("isReachable answers what the test sets, and records no call", async () => {
		const engine = new FakeContainerEngine();
		expect(await engine.isReachable()).toBe(true);
		engine.reachable = false;
		expect(await engine.isReachable()).toBe(false);
		expect(engine.calls).toEqual([]);
	});

	describe("Docker going away", () => {
		test("ends the waits and the output in flight with an error", async () => {
			const engine = new FakeContainerEngine();
			await engine.startJob(spec("backyard-1"));
			const exit = engine.waitForExit("backyard-1").catch((e) => e);
			const lines = collect(engine.output("backyard-1")).catch((e) => e);

			engine.goAway();

			for (const error of [await exit, await lines]) {
				expect(error).toBeInstanceOf(ContainerEngineError);
				expect(error).toMatchObject({ status: 0 });
			}
		});

		test("refuses every call until it comes back, with its jobs as they were", async () => {
			const engine = new FakeContainerEngine();
			await engine.startJob(spec("backyard-1"));
			engine.goAway();

			expect(await engine.isReachable()).toBe(false);
			await expect(engine.listJobs()).rejects.toMatchObject({ status: 0 });
			await expect(engine.removeJob("backyard-1")).rejects.toMatchObject({
				status: 0,
			});

			engine.comeBack();
			expect(await engine.isReachable()).toBe(true);
			expect(await engine.listJobs()).toMatchObject([
				{ name: "backyard-1", running: true },
			]);
		});
	});

	test("clears a repo's cache only while no job container of the repo is left, as Docker refuses a mounted volume", async () => {
		const engine = new FakeContainerEngine();
		await engine.startJob(spec("backyard-1", { repo: "me/app" }));
		engine.exit("backyard-1", 0);

		await expect(engine.clearCache("Me/App")).rejects.toMatchObject({
			status: 409,
		});
		await engine.clearCache("me/site");
		await engine.removeJob("backyard-1");
		await engine.clearCache("me/app");

		expect(
			engine.calls.filter(({ method }) => method === "clearCache"),
		).toHaveLength(3);
	});
});

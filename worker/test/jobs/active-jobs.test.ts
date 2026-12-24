import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ActiveJobs, OFFLINE_GRACE_MS, START_TIMEOUT_MS } from "../../src/jobs/active-jobs";
import type { MoveReason } from "../../src/pick/reasons";

const NOW = 1_800_000_000_000;
let instance = 0;

const job = (jobId: number, runId = 42) => ({
    jobId,
    runId,
    runAttempt: 1,
    repository: "octo/repo",
    installationId: 555,
});
const target = (reason: MoveReason, runId = 42) => ({
    runId,
    repository: "octo/repo",
    installationId: 555,
    move: { fromAttempt: 1, reason },
});
const status = (jobId: number, action: "in_progress" | "completed", runId = 42) => ({
    jobId,
    runId,
    repository: "octo/repo",
    action,
});

const withJobs = (test: (jobs: ActiveJobs, clock: { now: number }) => Promise<void>) =>
    runInDurableObject(
        env.DEVICES.get(env.DEVICES.idFromName(`jobs-test-${instance++}`)),
        (_o, state) => {
            const clock = { now: NOW };
            return test(new ActiveJobs(state.storage, () => clock.now), clock);
        },
    );

describe("ActiveJobs", () => {
    it("forgets a job the device never received", async () => {
        await withJobs(async (jobs, clock) => {
            await jobs.track(job(1));
            await jobs.forget(1);
            clock.now += START_TIMEOUT_MS + 1;

            expect(await jobs.due(true)).toEqual([]);
            expect(await jobs.nextCheck()).toBeUndefined();
        });
    });

    it("has nothing to recover while the device is online and jobs start", async () => {
        await withJobs(async (jobs, clock) => {
            await jobs.track(job(1));
            await jobs.update(status(1, "in_progress"));
            clock.now += START_TIMEOUT_MS + 1;

            expect(await jobs.due(true)).toEqual([]);
        });
    });

    it("recovers a run whose job was handed to the device but never started", async () => {
        await withJobs(async (jobs, clock) => {
            await jobs.track(job(1));
            clock.now += START_TIMEOUT_MS;

            expect(await jobs.due(true)).toEqual([target("job_not_started")]);
            expect(await jobs.due(true)).toEqual([]);
        });
    });

    it("forgets completed jobs", async () => {
        await withJobs(async (jobs, clock) => {
            await jobs.track(job(1));
            await jobs.update(status(1, "completed"));
            clock.now += START_TIMEOUT_MS;

            expect(await jobs.due(false)).toEqual([]);
            clock.now += OFFLINE_GRACE_MS;
            expect(await jobs.due(false)).toEqual([]);
        });
    });

    it("recovers every active run once the device has been offline for the grace period", async () => {
        await withJobs(async (jobs, clock) => {
            await jobs.track(job(1, 42));
            await jobs.track(job(2, 42));
            await jobs.track(job(3, 43));
            await jobs.update(status(1, "in_progress"));
            await jobs.update(status(3, "in_progress", 43));

            expect(await jobs.due(false)).toEqual([]);
            clock.now += OFFLINE_GRACE_MS;

            expect(await jobs.due(false)).toEqual([
                target("device_lost", 42),
                target("device_lost", 43),
            ]);
            expect(await jobs.due(false)).toEqual([]);
        });
    });

    it("doesn't recover anything when the device comes back within the grace period", async () => {
        await withJobs(async (jobs, clock) => {
            await jobs.track(job(1));
            await jobs.update(status(1, "in_progress"));
            await jobs.due(false);
            clock.now += OFFLINE_GRACE_MS - 1;
            await jobs.due(true);

            clock.now += OFFLINE_GRACE_MS;

            expect(await jobs.due(false)).toEqual([]);
        });
    });

    it("tells when to check next", async () => {
        await withJobs(async (jobs) => {
            expect(await jobs.nextCheck()).toBeUndefined();

            await jobs.track(job(1));
            expect(await jobs.nextCheck()).toBe(NOW + START_TIMEOUT_MS);

            await jobs.update(status(1, "in_progress"));
            expect(await jobs.nextCheck()).toBeUndefined();

            await jobs.due(false);
            expect(await jobs.nextCheck()).toBe(NOW + OFFLINE_GRACE_MS);
        });
    });
});

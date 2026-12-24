import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, type Mock, vi } from "vitest";
import { Recovery, type RecoveryGitHub } from "../../src/jobs/recovery";

const NOW = 1_800_000_000_000;
const run = { runId: 42, repository: "octo/repo", installationId: 555 };
let instance = 0;

type FakeGitHub = { [K in keyof RecoveryGitHub]: Mock<RecoveryGitHub[K]> };

function fakeGitHub(overrides: Partial<FakeGitHub> = {}): FakeGitHub {
    return {
        cancelRun: vi.fn<RecoveryGitHub["cancelRun"]>(async () => "done"),
        rerunRun: vi.fn<RecoveryGitHub["rerunRun"]>(async () => "done"),
        ...overrides,
    };
}

/** Runs `test` against real Durable Object storage. */
const withStorage = (test: (storage: DurableObjectStorage) => Promise<void>) =>
    runInDurableObject(
        env.RUNS.get(env.RUNS.idFromName(`recovery-test-${instance++}`)),
        (_o, state) => test(state.storage),
    );

async function runToCompletion(recovery: Recovery, clock: { now: number }) {
    for (let next = await recovery.step(); next !== undefined; next = await recovery.step()) {
        if (next > clock.now + 60 * 60_000) return next; // only the cleanup is left
        clock.now = next;
    }
    return undefined;
}

describe("Recovery", () => {
    it("cancels and then re-runs a run", async () => {
        await withStorage(async (storage) => {
            const github = fakeGitHub();
            const clock = { now: NOW };
            const recovery = new Recovery(storage, github, () => clock.now);

            const move = { fromAttempt: 1, reason: "device_lost" } as const;
            expect(await recovery.start({ ...run, rerun: true, move })).toBe(NOW);
            await runToCompletion(recovery, clock);

            expect(github.cancelRun).toHaveBeenCalledWith(run);
            expect(github.rerunRun).toHaveBeenCalledWith(run);
            expect(github.cancelRun.mock.invocationCallOrder[0]).toBeLessThan(
                github.rerunRun.mock.invocationCallOrder[0] ?? 0,
            );
        });
    });

    it("only cancels a refused run", async () => {
        await withStorage(async (storage) => {
            const github = fakeGitHub();
            const clock = { now: NOW };
            const recovery = new Recovery(storage, github, () => clock.now);

            await recovery.start({ ...run, rerun: false });
            await runToCompletion(recovery, clock);

            expect(github.cancelRun).toHaveBeenCalledTimes(1);
            expect(github.rerunRun).not.toHaveBeenCalled();
        });
    });

    it("keeps trying the re-run until the cancelled run has finished", async () => {
        await withStorage(async (storage) => {
            const github = fakeGitHub({
                rerunRun: vi
                    .fn<RecoveryGitHub["rerunRun"]>()
                    .mockResolvedValueOnce("retry")
                    .mockResolvedValueOnce("retry")
                    .mockResolvedValue("done"),
            });
            const clock = { now: NOW };
            const recovery = new Recovery(storage, github, () => clock.now);

            await recovery.start({ ...run, rerun: true });
            await runToCompletion(recovery, clock);

            expect(github.rerunRun).toHaveBeenCalledTimes(3);
        });
    });

    it("retries GitHub errors with backoff and gives up eventually", async () => {
        await withStorage(async (storage) => {
            const github = fakeGitHub({
                cancelRun: vi.fn<RecoveryGitHub["cancelRun"]>(async () => {
                    throw new Error("502");
                }),
            });
            const clock = { now: NOW };
            const recovery = new Recovery(storage, github, () => clock.now);
            await recovery.start({ ...run, rerun: true });

            const first = (await recovery.step()) ?? 0;
            clock.now = first;
            const second = (await recovery.step()) ?? 0;
            expect(second - first).toBeGreaterThan(first - NOW);

            await runToCompletion(recovery, clock);
            expect(github.cancelRun.mock.calls.length).toBeLessThanOrEqual(20);
            expect(github.rerunRun).not.toHaveBeenCalled();
        });
    });

    it("re-runs a run at most once (no re-run loops)", async () => {
        await withStorage(async (storage) => {
            const github = fakeGitHub();
            const clock = { now: NOW };
            const recovery = new Recovery(storage, github, () => clock.now);
            await recovery.start({ ...run, rerun: true });
            await runToCompletion(recovery, clock);

            expect(await recovery.start({ ...run, rerun: true })).toBeUndefined();
            await runToCompletion(recovery, clock);

            expect(github.rerunRun).toHaveBeenCalledTimes(1);
        });
    });

    it("ignores a second request while one is in progress", async () => {
        await withStorage(async (storage) => {
            const recovery = new Recovery(storage, fakeGitHub(), () => NOW);
            await recovery.start({ ...run, rerun: true });

            expect(await recovery.start({ ...run, rerun: true })).toBeUndefined();
        });
    });

    it("remembers why it moved the run, for as long as it remembers the run", async () => {
        await withStorage(async (storage) => {
            const clock = { now: NOW };
            const recovery = new Recovery(storage, fakeGitHub(), () => clock.now);
            const move = { fromAttempt: 1, reason: "device_lost" } as const;
            expect(await recovery.move()).toBeUndefined();

            await recovery.start({ ...run, rerun: true, move });
            clock.now = (await runToCompletion(recovery, clock)) ?? 0;

            expect(await recovery.move()).toEqual(move);
            await recovery.step();
            expect(await recovery.move()).toBeUndefined();
        });
    });

    it("forgets the run a day after finishing", async () => {
        await withStorage(async (storage) => {
            const clock = { now: NOW };
            const recovery = new Recovery(storage, fakeGitHub(), () => clock.now);
            await recovery.start({ ...run, rerun: true });

            const cleanupAt = (await runToCompletion(recovery, clock)) ?? 0;
            expect(cleanupAt).toBeGreaterThanOrEqual(clock.now + 24 * 60 * 60_000);
            clock.now = cleanupAt;

            expect(await recovery.step()).toBeUndefined();
            expect(await storage.list()).toEqual(new Map());
        });
    });
});

import { describe, expect, it } from "vitest";
import { decide, type PickInput } from "../../src/pick/decide";

const input = (overrides: Partial<PickInput> = {}): PickInput => ({
    token: { runId: 42, repository: "octo/repo", repositoryId: 7 },
    run: {
        id: 42,
        event: "push",
        actorId: 1001,
        triggeringActorId: 1001,
        triggeringActor: "octocat",
        repositoryId: 7,
        headRepositoryId: 7,
        attempt: 1,
        workflowFile: "ci.yml",
    },
    ownerId: 1001,
    deviceOnline: true,
    ...overrides,
});

const withRun = (run: Partial<PickInput["run"]>) => input({ run: { ...input().run, ...run } });

describe("decide", () => {
    it("runs the owner's own run on their device", () => {
        expect(decide(input())).toEqual({ approved: true, runner: "backyard-42" });
    });

    it("runs a pull request from a branch of the same repository locally", () => {
        expect(decide(withRun({ event: "pull_request" }))).toMatchObject({ approved: true });
    });

    it.each([
        ["not_linked", input({ ownerId: undefined })],
        ["actor_not_owner", withRun({ actorId: 2002 })],
        ["triggering_actor_not_owner", withRun({ triggeringActorId: 2002 })],
        ["fork_pull_request", withRun({ event: "pull_request", headRepositoryId: 9 })],
        ["fork_pull_request", withRun({ event: "pull_request_target", headRepositoryId: 9 })],
        ["fork_pull_request", withRun({ event: "pull_request", headRepositoryId: null })],
        ["run_mismatch", withRun({ id: 43 })],
        ["run_mismatch", withRun({ repositoryId: 8 })],
        ["device_offline", input({ deviceOnline: false })],
    ])("falls back to ubuntu-latest: %s", (reason, pick) => {
        expect(decide(pick)).toEqual({ approved: false, runner: "ubuntu-latest", reason });
    });
});

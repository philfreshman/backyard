import * as core from "@actions/core";
import { pickRunner } from "./pick-runner";
import { run } from "./run";

const DEFAULT_TIMEOUT_SECONDS = 10;

function timeoutMs(): number {
    const seconds = Number(core.getInput("timeout-seconds") || DEFAULT_TIMEOUT_SECONDS);
    return (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_TIMEOUT_SECONDS) * 1000;
}

void run(
    () =>
        pickRunner({
            workerUrl: core.getInput("worker-url", { required: true }),
            runId: process.env.GITHUB_RUN_ID ?? "",
            image: core.getInput("image") || undefined,
            timeoutMs: timeoutMs(),
            getIdToken: (audience) => core.getIDToken(audience),
            fetch,
        }),
    core,
);

import { FALLBACK_RUNNER, type PickResult } from "./pick-runner";

export interface ActionIO {
    setOutput(name: string, value: string): void;
    info(message: string): void;
    warning(message: string): void;
}

/** Sets the `runner` output. Any failure degrades to the GitHub-hosted runner, never fails the job. */
export async function run(pick: () => Promise<PickResult>, io: ActionIO): Promise<void> {
    let result: PickResult;
    try {
        result = await pick();
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        io.warning(`pick-runner failed, using ${FALLBACK_RUNNER}: ${reason}`);
        result = { runner: FALLBACK_RUNNER, reason: "error" };
    }
    io.info(`Jobs run on ${result.runner} (${result.reason ?? "your device"}).`);
    io.setOutput("runner", result.runner);
}

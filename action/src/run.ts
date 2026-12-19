import { FALLBACK_RUNNER } from "./pick-runner";

export interface ActionIO {
  setOutput(name: string, value: string): void;
  warning(message: string): void;
}

/** Sets the `runner` output. Any failure degrades to the GitHub-hosted runner, never fails the job. */
export async function run(pick: () => Promise<string>, io: ActionIO): Promise<void> {
  let runner: string;
  try {
    runner = await pick();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    io.warning(`pick-runner failed, using ${FALLBACK_RUNNER}: ${reason}`);
    runner = FALLBACK_RUNNER;
  }
  io.setOutput("runner", runner);
}

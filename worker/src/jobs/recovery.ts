import type { RunRef } from "../github/app-client";
import type { MoveReason } from "../pick/reasons";

/** Why a run that was meant for the device is re-run on GitHub. */
export interface Move {
    /** The attempt that is cancelled. The next one is the App's re-run. */
    fromAttempt: number;
    reason: MoveReason;
}

export interface RecoveryRequest extends RunRef {
    /** Re-run on GitHub after cancelling (device trouble), or only cancel (refused run). */
    rerun: boolean;
    /** Set for a re-run, unless its job was handed out by an older version of the worker. */
    move?: Move;
}

export interface RecoveryGitHub {
    cancelRun(run: RunRef): Promise<"done" | "retry">;
    rerunRun(run: RunRef): Promise<"done" | "retry">;
}

type Step = "cancel" | "rerun" | "finished";

interface State {
    request: RecoveryRequest;
    step: Step;
    attempts: number;
    finishedAt?: number;
}

const KEY = "recovery";
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;
const MAX_ATTEMPTS = 20;
/** Finished recoveries are remembered this long, so a run is re-run at most once. */
export const RECOVERY_MEMORY_MS = 24 * 60 * 60_000;

/**
 * Gets one run out of a backyard runner's queue: cancel it, then (for device trouble) re-run it
 * in full, so `pick` sends it to `ubuntu-latest`. A step is retried with backoff while GitHub
 * isn't ready (the cancelled run is still finishing) or fails.
 *
 * Each method returns when the next step is due (an alarm time), or `undefined` when none is.
 */
export class Recovery {
    constructor(
        private readonly storage: DurableObjectStorage,
        private readonly github: RecoveryGitHub,
        private readonly now: () => number = () => Date.now(),
    ) {}

    /** Starts recovering the run, unless that is already in progress or done. */
    async start(request: RecoveryRequest): Promise<number | undefined> {
        if (await this.storage.get<State>(KEY)) return undefined;
        await this.storage.put<State>(KEY, { request, step: "cancel", attempts: 0 });
        return this.now();
    }

    /** The request being recovered, while that is in progress. */
    async pending(): Promise<RecoveryRequest | undefined> {
        const state = await this.storage.get<State>(KEY);
        return state && state.step !== "finished" ? state.request : undefined;
    }

    /** Why the run was moved, or is being moved, to GitHub. */
    async move(): Promise<Move | undefined> {
        return (await this.storage.get<State>(KEY))?.request.move;
    }

    /** Runs the current step. */
    async step(): Promise<number | undefined> {
        const state = await this.storage.get<State>(KEY);
        if (!state) return undefined;
        if (state.step === "finished") return this.forgetIfOld(state);

        const { rerun, move: _move, ...run } = state.request;
        let outcome: "done" | "retry";
        try {
            outcome =
                state.step === "cancel"
                    ? await this.github.cancelRun(run)
                    : await this.github.rerunRun(run);
        } catch (error) {
            console.error(`recovering run ${run.runId}: ${state.step} failed`, error);
            outcome = "retry";
        }

        if (outcome === "retry") return this.retry(state);
        const next: Step = state.step === "cancel" && rerun ? "rerun" : "finished";
        return this.save({ ...state, step: next, attempts: 0 });
    }

    private async retry(state: State): Promise<number | undefined> {
        const attempts = state.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
            console.error(`recovering run ${state.request.runId}: giving up on ${state.step}`);
            return this.save({ ...state, step: "finished", attempts });
        }
        await this.storage.put<State>(KEY, { ...state, attempts });
        return this.now() + Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), MAX_RETRY_MS);
    }

    private async save(state: State): Promise<number> {
        if (state.step !== "finished") {
            await this.storage.put<State>(KEY, state);
            return this.now();
        }
        const finishedAt = this.now();
        await this.storage.put<State>(KEY, { ...state, finishedAt });
        return finishedAt + RECOVERY_MEMORY_MS;
    }

    private async forgetIfOld(state: State): Promise<number | undefined> {
        const forgetAt = (state.finishedAt ?? 0) + RECOVERY_MEMORY_MS;
        if (this.now() < forgetAt) return forgetAt;
        await this.storage.deleteAll();
        return undefined;
    }
}

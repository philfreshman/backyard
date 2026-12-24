/** Runner label used whenever the job must not (or cannot) run on the local device. */
export const FALLBACK_RUNNER = "ubuntu-latest";
/** The audience the worker accepts OIDC tokens for. */
export const AUDIENCE = "backyard-ci";

export interface PickOptions {
    workerUrl: string;
    /** This run's ID (`GITHUB_RUN_ID`); the worker may only answer with this run's label. */
    runId: string;
    image?: string;
    /** Deadline for the whole pick: token and worker call. */
    timeoutMs: number;
    getIdToken: (audience: string) => Promise<string>;
    fetch: typeof fetch;
}

export interface PickResult {
    runner: string;
    /** Why the run goes to GitHub-hosted runners. */
    reason?: string;
}

class Fallback extends Error {
    constructor(readonly reason: string) {
        super(reason);
    }
}

/**
 * Asks the backyard-ci worker where this run's jobs execute. Never throws: anything that goes
 * wrong (no token on fork PRs, worker down or slow, odd answer) means `ubuntu-latest`.
 */
export async function pickRunner(options: PickOptions): Promise<PickResult> {
    const deadline = AbortSignal.timeout(options.timeoutMs);
    try {
        return await Promise.race([ask(options, deadline), rejectOnAbort(deadline)]);
    } catch (error) {
        const reason =
            error instanceof Fallback ? error.reason : deadline.aborted ? "timeout" : "error";
        return { runner: FALLBACK_RUNNER, reason };
    }
}

async function ask(options: PickOptions, signal: AbortSignal): Promise<PickResult> {
    const token = await options.getIdToken(AUDIENCE).catch(() => {
        throw new Fallback("no_oidc_token");
    });

    const response = await options
        .fetch(`${options.workerUrl.replace(/\/+$/, "")}/pick`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(options.image ? { image: options.image } : {}),
            signal,
        })
        .catch(() => {
            throw signal.aborted ? new Fallback("timeout") : new Fallback("worker_unreachable");
        });
    if (!response.ok) throw new Fallback("worker_error");

    const answer = (await response.json().catch(() => undefined)) as
        Partial<PickResult> | undefined;
    const allowed = [FALLBACK_RUNNER, `backyard-${options.runId}`];
    if (!answer || typeof answer.runner !== "string" || !allowed.includes(answer.runner)) {
        throw new Fallback("invalid_response");
    }
    return typeof answer.reason === "string"
        ? { runner: answer.runner, reason: answer.reason }
        : { runner: answer.runner };
}

const rejectOnAbort = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Fallback("timeout")), { once: true }),
    );

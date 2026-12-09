/** GitHub's API budget, from the headers of its latest answer. */
export interface ApiBudget {
	limit: number;
	remaining: number;
	/** When `remaining` goes back to `limit`. */
	resetAt: Date;
}

export interface RoundDelayInput {
	/** The polling interval from the settings. */
	intervalMs: number;
	/** The budget from GitHub's latest answer; unknown before the first. */
	rateLimit?: ApiBudget;
	/** When GitHub, refusing a request for its rate limit, said to try again. */
	retryAt?: Date;
	now: Date;
}

/** Below this share of the budget, the rounds slow down. */
const LOW_BUDGET = 0.2;
/** How much slower the rounds get then: 2 s becomes 10 s. */
const SLOWDOWN = 5;

/**
 * How long to wait before the next poll of GitHub: the interval, five times
 * the interval once less than a fifth of the API budget is left, until the
 * reset once it is used up, and at least until GitHub's retry time after it
 * refused a request for its rate limit. An unchanged answer costs no budget,
 * so idle repos never slow the rounds down.
 */
export function nextRoundDelay(input: RoundDelayInput): number {
	const { intervalMs, rateLimit, retryAt, now } = input;
	const waits = [intervalMs];
	// A budget whose reset has passed is full again.
	const budget = rateLimit && rateLimit.resetAt > now ? rateLimit : undefined;
	if (budget && budget.remaining < budget.limit * LOW_BUDGET) {
		waits.push(intervalMs * SLOWDOWN);
	}
	if (budget && budget.remaining <= 0) {
		waits.push(budget.resetAt.getTime() - now.getTime());
	}
	if (retryAt) waits.push(retryAt.getTime() - now.getTime());
	return Math.max(...waits);
}

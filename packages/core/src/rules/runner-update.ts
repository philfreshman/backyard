/** A release of the GitHub Actions runner, as `actions/runner` lists it. */
export interface RunnerRelease {
	/** Such as `2.339.0`, without the tag's `v`. */
	version: string;
	publishedAt: Date;
}

/** A runner newer than the gates' one, and by when the gates must have it. */
export interface RunnerUpdate {
	/** The runner version the gates run, which this build of Backyard pins. */
	pinned: string;
	/** The newest runner release. */
	latest: string;
	/**
	 * 30 days after the first release newer than `pinned`: GitHub expects a
	 * runner with automatic updates off to be updated by then, or the gates
	 * may stop working and every job goes to GitHub.
	 */
	deadline: Date;
}

/** How long GitHub gives a runner with automatic updates off to update. */
const UPDATE_DAYS = 30;

/**
 * The update the gates need, or none while `pinned` is the newest release.
 * The deadline counts from the oldest release newer than `pinned`, since
 * that one started the clock.
 */
export function runnerUpdate(
	pinned: string,
	releases: readonly RunnerRelease[],
): RunnerUpdate | undefined {
	const newer = releases.filter(
		(release) => compareVersions(release.version, pinned) > 0,
	);
	if (newer.length === 0) return undefined;
	const sorted = newer.toSorted((a, b) =>
		compareVersions(a.version, b.version),
	);
	const first = sorted[0] as RunnerRelease;
	const latest = sorted.at(-1) as RunnerRelease;
	return {
		pinned,
		latest: latest.version,
		deadline: new Date(
			first.publishedAt.getTime() + UPDATE_DAYS * 24 * 60 * 60 * 1000,
		),
	};
}

/** Below 0 when `a` is older than `b`, 0 when equal, above 0 when newer. */
function compareVersions(a: string, b: string): number {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	for (let index = 0; index < Math.max(left.length, right.length); index++) {
		const difference = (left[index] ?? 0) - (right[index] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

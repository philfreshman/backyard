/** A runner as GET /repos/{owner}/{repo}/actions/runners lists it. */
export function runner(name: string, status: string, labels: string[]) {
	return {
		id: 1,
		name,
		os: "macOS",
		status,
		busy: false,
		labels: labels.map((label) => ({ id: 1, name: label, type: "custom" })),
	};
}

/** The answer of GET /repos/{owner}/{repo}/actions/runners, as JSON. */
export function runnerList(...runners: ReturnType<typeof runner>[]): string {
	return JSON.stringify({ total_count: runners.length, runners });
}

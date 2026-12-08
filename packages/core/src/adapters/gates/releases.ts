/**
 * Where the gates adapter gets GitHub's runner program, so the tests of
 * `RunnerGates` can put `FakeReleases` in their place. `GitHubReleases`
 * gets it from the releases of `actions/runner`.
 */
export interface RunnerReleases {
	/**
	 * The SHA-256 that the release notes of `version` give for the macOS
	 * arm64 package, as hex. Throws a `GateError` when they give none.
	 */
	sha256(version: string): Promise<string>;
	/** Downloads the macOS arm64 package of `version` into `file`. */
	download(version: string, file: string): Promise<void>;
}

/** Runner label used whenever the job must not (or cannot) run on the local device. */
export const FALLBACK_RUNNER = "ubuntu-latest";

/**
 * Decides which runner the workflow's jobs should use.
 * Until the worker integration lands (#9) every run goes to GitHub-hosted runners.
 */
export async function pickRunner(): Promise<string> {
  return FALLBACK_RUNNER;
}

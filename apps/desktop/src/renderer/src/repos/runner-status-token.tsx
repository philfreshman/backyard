import type { BackyardApi } from "../../../shared/api.ts";
import { useTokenForm } from "../token-form.ts";

/**
 * Sets or replaces the RUNNER_STATUS_TOKEN value (`set-token`), which core
 * keeps encrypted and sets as a secret in every repo it serves. The token
 * is read from the field only when the form is sent, and the field is
 * cleared at once: the window keeps it nowhere, and core never answers it.
 * When core kept the token but could not set the secret in some repos, it
 * names them; the table says why for each.
 */
export function RunnerStatusToken({ api }: { api: BackyardApi }) {
	const { save, error, pending, saved, failedRepos } = useTokenForm(
		api,
		"runnerStatus",
	);
	return (
		<form
			aria-label="RUNNER_STATUS_TOKEN"
			className="repo-form"
			onSubmit={(event) => void save(event)}
		>
			<label htmlFor="runner-status-token" className="tone-running">
				RUNNER_STATUS_TOKEN
			</label>
			<input
				id="runner-status-token"
				name="token"
				type="password"
				aria-label="RUNNER_STATUS_TOKEN value"
				className="repo-input"
				placeholder="github_pat_…"
				autoComplete="off"
				spellCheck={false}
				required
			/>
			<button type="submit" className="button" disabled={pending}>
				save token
			</button>
			{error && (
				<p role="alert" className="repo-form-line tone-failed">
					{error}
				</p>
			)}
			{failedRepos.length > 0 && (
				<p role="alert" className="repo-form-line tone-failed">
					! saved, but the secret is not set in {failedRepos.join(", ")}
				</p>
			)}
			{saved && (
				<p role="status" className="repo-form-line tone-running">
					✓ saved
				</p>
			)}
			<p className="repo-form-line muted">
				# the read-only token pick-runner reads the gates with; Backyard keeps
				it encrypted, sets it as a secret in every repo it serves, and never
				shows it again
			</p>
		</form>
	);
}

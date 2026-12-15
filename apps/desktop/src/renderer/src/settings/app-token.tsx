import type { BackyardApi } from "../../../shared/api.ts";
import { useTokenForm } from "../token-form.ts";

/**
 * Sets or replaces the app's GitHub token (`set-token`), which core keeps
 * encrypted and checks is fine-grained, the way the Repos screen takes
 * RUNNER_STATUS_TOKEN: the window keeps it nowhere.
 */
export function AppToken({ api }: { api: BackyardApi }) {
	const { save, error, pending, saved } = useTokenForm(api, "app");
	return (
		<form
			aria-label="app token"
			className="setting-row"
			onSubmit={(event) => void save(event)}
		>
			<label htmlFor="app-token" className="setting-key">
				token
			</label>
			<input
				id="app-token"
				name="token"
				type="password"
				aria-label="app token value"
				className="text-setting"
				placeholder="github_pat_…"
				autoComplete="off"
				spellCheck={false}
				required
			/>
			<button type="submit" className="button" disabled={pending}>
				save token
			</button>
			{saved && (
				<span role="status" className="tone-running">
					✓ saved
				</span>
			)}
			{error && (
				<span role="alert" className="setting-line tone-failed">
					{error}
				</span>
			)}
			<span className="setting-line muted">
				# fine-grained, with your account as its owner (see the docs, "Token
				setup"); Backyard keeps it encrypted and never shows it again
			</span>
		</form>
	);
}

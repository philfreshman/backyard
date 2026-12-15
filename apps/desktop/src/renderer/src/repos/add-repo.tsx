import type { FormEvent } from "react";
import type { BackyardApi } from "../../../shared/api.ts";
import { useRepoChange } from "../core-change.ts";
import { formText } from "../form-text.ts";

/**
 * "+ add repo": core sets the repo's RUNNER_STATUS_TOKEN secret and
 * registers its gate (`add-repo`, as `backyard add-repo`), with Docker
 * access off. The name stays when core refuses it, so I can correct it.
 */
export function AddRepo({ api }: { api: BackyardApi }) {
	const { change, error, pending } = useRepoChange(api);
	const add = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = event.currentTarget;
		const repo = formText(form, "repo").trim();
		const added = await change({ type: "add-repo", repo, dockerAccess: false });
		if (added) form.reset();
	};
	return (
		<form
			aria-label="add repo"
			className="repo-form"
			onSubmit={(event) => void add(event)}
		>
			<label htmlFor="add-repo-name" className="tone-running">
				+ add repo
			</label>
			<input
				id="add-repo-name"
				name="repo"
				className="repo-input"
				placeholder="owner/name"
				autoComplete="off"
				spellCheck={false}
				required
			/>
			<button
				type="submit"
				className="button button-primary"
				disabled={pending}
			>
				register gate + set secret
			</button>
			{error && (
				<p role="alert" className="repo-form-line tone-failed">
					{error}
				</p>
			)}
			<p className="repo-form-line muted">
				# sets the repo's RUNNER_STATUS_TOKEN secret and registers its gate
				runner; Docker access stays off
			</p>
		</form>
	);
}

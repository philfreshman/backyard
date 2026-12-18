import type { CallRequest } from "@backyard/core";
import { type FormEvent, useState } from "react";
import type { BackyardApi } from "../../shared/api.ts";
import { useCoreChange } from "./core-change.ts";
import { formText } from "./form-text.ts";

type TokenName = Extract<CallRequest, { type: "set-token" }>["name"];

/**
 * Sends the token typed into a form's `token` field to core with
 * `set-token`, as token `name`. The token is read from the field only when
 * the form is sent, and the field is cleared at once: the window keeps it
 * nowhere, and core never answers it. `saved` says whether core kept the
 * last one and set it everywhere; `failedRepos` names the repos whose
 * RUNNER_STATUS_TOKEN secret core could not set, though it kept the token.
 */
export function useTokenForm(api: BackyardApi, name: TokenName) {
	const { send, error, pending } = useCoreChange(api);
	const [saved, setSaved] = useState(false);
	const [failedRepos, setFailedRepos] = useState<string[]>([]);
	const save = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = event.currentTarget;
		const token = formText(form, "token");
		form.reset();
		const sent = await send({ type: "set-token", name, token });
		const failed = sent?.result.failedRepos.map(({ repo }) => repo) ?? [];
		setFailedRepos(failed);
		setSaved(sent !== undefined && failed.length === 0);
	};
	return { save, error, pending, saved, failedRepos };
}

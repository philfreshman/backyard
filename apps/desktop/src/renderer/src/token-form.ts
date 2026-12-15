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
 * last one.
 */
export function useTokenForm(api: BackyardApi, name: TokenName) {
	const { change, error, pending } = useCoreChange(api);
	const [saved, setSaved] = useState(false);
	const save = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = event.currentTarget;
		const token = formText(form, "token");
		form.reset();
		setSaved(await change({ type: "set-token", name, token }));
	};
	return { save, error, pending, saved };
}

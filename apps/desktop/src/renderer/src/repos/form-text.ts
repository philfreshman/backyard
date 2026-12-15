/** The text in `form`'s field `name`; empty when it has none. */
export function formText(form: HTMLFormElement, name: string): string {
	const value = new FormData(form).get(name);
	return typeof value === "string" ? value : "";
}

/**
 * The text of a thrown value for a message to me: an `Error`'s message, or
 * the value itself as text, since JavaScript can throw anything.
 */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

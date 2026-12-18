import type { CoreErrorCode } from "../rules/messages.ts";

/** A change core refused, with a message for me. */
export class CoreError extends Error {
	override readonly name = "CoreError";

	constructor(
		readonly code: CoreErrorCode,
		message: string,
	) {
		super(message);
	}
}

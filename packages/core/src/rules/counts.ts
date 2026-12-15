import * as z from "zod";

/**
 * A setting that counts something, such as jobs, days or seconds: a whole
 * number of at least 1, refused with a message that says so plainly.
 */
export function countSchema() {
	return z
		.int({ error: "Must be a whole number" })
		.min(1, { error: "Must be at least 1" });
}

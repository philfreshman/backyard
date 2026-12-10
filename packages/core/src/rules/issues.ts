import type * as z from "zod";

/**
 * Zod's issues as one line for me, each with the path of the field it is
 * about, such as `capacity.maxTotalJobs: Too small: expected number to be
 * >=1`. Zod's messages name the expected type, never the value received, so
 * a refused token does not end up in the line.
 */
export function describeIssues(error: z.ZodError): string {
	return error.issues
		.map(({ path, message }) =>
			path.length === 0 ? message : `${path.join(".")}: ${message}`,
		)
		.join("; ");
}

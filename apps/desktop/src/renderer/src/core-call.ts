import type { CallRequest, ReadResult } from "@backyard/core";
import type { BackyardApi } from "../../shared/api.ts";

/**
 * Sends `request` to core and answers its result; throws with core's
 * message when core answers an error, so TanStack Query shows it as one.
 */
export async function callCore<Request extends CallRequest>(
	api: BackyardApi,
	request: Request,
): Promise<ReadResult<Request["type"]>> {
	const answer = await api.call(request);
	if (!answer.ok) throw new Error(answer.error.message);
	return answer.result;
}

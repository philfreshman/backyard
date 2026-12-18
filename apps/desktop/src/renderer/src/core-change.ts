import type { CallRequest, ReadResult } from "@backyard/core";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { BackyardApi } from "../../shared/api.ts";
import { callCore } from "./core-call.ts";

/**
 * Sends a change to core, such as `pause`, then asks for core's status
 * again: core sends no event when a repo or a setting changes. Keeps core's
 * message when it refused, and whether a change is on its way, so it is not
 * sent twice. `send` answers core's result, or nothing when core refused;
 * `change` answers only whether core made it.
 */
export function useCoreChange(api: BackyardApi) {
	const queryClient = useQueryClient();
	const [error, setError] = useState<string>();
	const [pending, setPending] = useState(false);
	const send = async <Request extends CallRequest>(
		request: Request,
	): Promise<{ result: ReadResult<Request["type"]> } | undefined> => {
		setPending(true);
		try {
			const result = await callCore(api, request);
			setError(undefined);
			return { result };
		} catch (failure) {
			setError((failure as Error).message);
			return undefined;
		} finally {
			await queryClient.invalidateQueries({ queryKey: ["status"] });
			setPending(false);
		}
	};
	const change = async (request: CallRequest): Promise<boolean> =>
		(await send(request)) !== undefined;
	return { send, change, error, pending };
}

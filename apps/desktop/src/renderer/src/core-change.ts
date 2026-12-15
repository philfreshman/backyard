import type { CallRequest } from "@backyard/core";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { BackyardApi } from "../../shared/api.ts";
import { callCore } from "./core-call.ts";

/**
 * Sends a change to core, such as `pause`, then asks for core's status
 * again: core sends no event when a repo or a setting changes. Keeps core's
 * message when it refused, and whether a change is on its way, so it is not
 * sent twice. `change` answers whether core made it.
 */
export function useCoreChange(api: BackyardApi) {
	const queryClient = useQueryClient();
	const [error, setError] = useState<string>();
	const [pending, setPending] = useState(false);
	const change = async (request: CallRequest): Promise<boolean> => {
		setPending(true);
		try {
			await callCore(api, request);
			setError(undefined);
			return true;
		} catch (failure) {
			setError((failure as Error).message);
			return false;
		} finally {
			await queryClient.invalidateQueries({ queryKey: ["status"] });
			setPending(false);
		}
	};
	return { change, error, pending };
}

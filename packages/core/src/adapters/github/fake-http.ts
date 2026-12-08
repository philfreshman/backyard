/**
 * A fake HTTP layer for the Octokit adapter's tests: it stands in for `fetch`,
 * records every request and answers from a list of routes, so no test reaches
 * the network.
 */

export interface SentRequest {
	method: string;
	/** Path and query, such as `/repos/me/app/actions/runs?status=queued`. */
	path: string;
	headers: Record<string, string>;
	body: unknown;
}

/** Answers a request, or `undefined` to leave it to the next route. */
type Route = (request: SentRequest) => Response | undefined;

export interface FakeHttp {
	fetch: typeof fetch;
	requests: SentRequest[];
	/** Adds a route, tried before the ones added earlier. */
	on(method: string, path: string, answer: Answer): void;
}

/** A response, or a function that makes a fresh one for each request. */
type Answer = Response | ((request: SentRequest) => Response);

/** A JSON answer with GitHub's rate limit headers. */
export function json(
	status: number,
	body: unknown,
	headers: Record<string, string> = {},
): Response {
	return new Response(
		status === 204 || status === 304 ? null : JSON.stringify(body),
		{
			status,
			headers: {
				"content-type": "application/json; charset=utf-8",
				"x-ratelimit-limit": "5000",
				"x-ratelimit-remaining": "4999",
				"x-ratelimit-reset": "1796731200",
				...headers,
			},
		},
	);
}

export function fakeHttp(): FakeHttp {
	const requests: SentRequest[] = [];
	const routes: Route[] = [];

	const fakeFetch = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : input);
		const request: SentRequest = {
			method: init?.method ?? "GET",
			path: url.pathname + url.search,
			headers: Object.fromEntries(new Headers(init?.headers)),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
		};
		requests.push(request);
		for (const route of routes) {
			const response = route(request);
			if (response) return response;
		}
		return json(404, { message: "Not Found" });
	};

	return {
		fetch: fakeFetch as typeof fetch,
		requests,
		on(method, path, answer) {
			routes.unshift((request) => {
				if (request.method !== method || request.path !== path) return;
				return typeof answer === "function" ? answer(request) : answer.clone();
			});
		},
	};
}

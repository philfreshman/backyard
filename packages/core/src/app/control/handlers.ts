import { messageOf } from "../../rules/errors.ts";
import {
	type Answer,
	type CallRequest,
	errorAnswer,
	type EventLine,
	parseRequest,
	type RequestType,
	type Result,
} from "../../rules/messages.ts";
import { CoreError } from "../core-error.ts";
import type { Core } from "../core.ts";

type Call = Exclude<RequestType, "subscribe">;

/** What the handlers use of core. */
export type ControlledCore = Pick<
	Core,
	| "status"
	| "jobs"
	| "jobLog"
	| "history"
	| "addRepo"
	| "removeRepo"
	| "pause"
	| "resume"
	| "setDockerAccess"
	| "cancelRun"
	| "clearCache"
	| "changeSettings"
	| "setStartAtLogin"
	| "setToken"
	| "quit"
	| "onEvent"
>;

/**
 * One handler per message that gets one answer. They know nothing of the
 * transport, so the socket calls them now and Electron's IPC in the window
 * later.
 */
const handlers: {
	[Type in Call]: (
		core: ControlledCore,
		request: Extract<CallRequest, { type: Type }>,
	) => Result<Type> | Promise<Result<Type>>;
} = {
	status: (core) => core.status(),
	"list-jobs": (core) => core.jobs(),
	"job-log": (core, { container, from }) => core.jobLog(container, from),
	"list-history": (core, { type: _type, ...query }) => core.history(query),
	"add-repo": (core, { repo, dockerAccess }) =>
		core.addRepo(repo, { dockerAccess }),
	"remove-repo": async (core, { repo }) => {
		await core.removeRepo(repo);
		return null;
	},
	pause: async (core, { repo }) => {
		await core.pause(repo);
		return null;
	},
	resume: async (core, { repo }) => {
		await core.resume(repo);
		return null;
	},
	"set-docker-access": async (core, { repo, dockerAccess }) => {
		await core.setDockerAccess(repo, dockerAccess);
		return null;
	},
	"cancel-run": async (core, { repo, runId }) => {
		await core.cancelRun(repo, runId);
		return null;
	},
	"clear-cache": async (core, { repo }) => {
		await core.clearCache(repo);
		return null;
	},
	"set-settings": (core, { settings }) => core.changeSettings(settings),
	"set-start-at-login": (core, { startAtLogin }) => {
		core.setStartAtLogin(startAtLogin);
		return null;
	},
	"set-token": (core, { name, token }) => core.setToken(name, token),
	quit: (core) => {
		core.quit();
		return null;
	},
};

/**
 * Answers `request` with its handler. A change core refused answers its
 * code; any other error, such as GitHub's, answers `failed` with its
 * message, which never holds a token.
 */
export async function answerRequest(
	core: ControlledCore,
	request: CallRequest,
): Promise<Answer> {
	const handler = handlers[request.type] as (
		core: ControlledCore,
		request: CallRequest,
	) => Result<Call> | Promise<Result<Call>>;
	try {
		return { ok: true, result: await handler(core, request) };
	} catch (error) {
		const code = error instanceof CoreError ? error.code : "failed";
		return { ok: false, error: { code, message: messageOf(error) } };
	}
}

/**
 * Answers a message that comes as a value, as Electron's IPC brings the
 * window's: reads it with the messages' schemas, then answers it with its
 * handler. `subscribe` is refused: the window gets core's events without
 * asking, on a channel of their own.
 */
export async function answerMessage(
	core: ControlledCore,
	input: unknown,
): Promise<Answer> {
	const parsed = parseRequest(input);
	if (!parsed.ok) return parsed;
	if (parsed.request.type === "subscribe") {
		return errorAnswer(
			"invalid-message",
			"subscribe is not answered here: core's events come without it",
		);
	}
	return answerRequest(core, parsed.request);
}

/**
 * Sends every event of core to `send` as it comes, as the `subscribe`
 * stream's lines. Answers a function that stops it.
 */
export function subscribeEvents(
	core: ControlledCore,
	send: (line: EventLine) => void,
): () => void {
	return core.onEvent((event) => send({ event }));
}

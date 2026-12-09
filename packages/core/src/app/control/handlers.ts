import type {
	Answer,
	CallRequest,
	EventLine,
	RequestType,
	Result,
} from "../../rules/messages.ts";
import { type Core, CoreError } from "../core.ts";
import { messageOf } from "../gate-sync.ts";

type Call = Exclude<RequestType, "subscribe">;

/** What the handlers use of core. */
export type ControlledCore = Pick<
	Core,
	| "status"
	| "jobs"
	| "addRepo"
	| "removeRepo"
	| "pause"
	| "resume"
	| "changeSettings"
	| "setToken"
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
	"set-settings": (core, { settings }) => core.changeSettings(settings),
	"set-token": (core, { name, token }) => core.setToken(name, token),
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
 * Sends every event of core to `send` as it comes, as the `subscribe`
 * stream's lines. Answers a function that stops it.
 */
export function subscribeEvents(
	core: ControlledCore,
	send: (line: EventLine) => void,
): () => void {
	return core.onEvent((event) => send({ event }));
}

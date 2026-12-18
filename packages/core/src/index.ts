// core's public entry: the only file `apps/*` may import (see "Zones inside
// core" in docs/app.md).
export { Core, type CoreEvent } from "./app/core.ts";
export { dataFolder } from "./app/data-folder.ts";
export { openAdapters } from "./app/open-adapters.ts";
export type { KeepAwake } from "./adapters/keep-awake/keep-awake.ts";
export {
	type LoginItem,
	memoryLoginItem,
} from "./adapters/login-item/login-item.ts";
export { answerMessage } from "./app/control/handlers.ts";
export { serveControlSocket, socketPath } from "./app/control/socket-server.ts";
export {
	answerSchema,
	type CallRequest,
	type ErrorCode,
	eventLineSchema,
	type JobList,
	parseRequest,
	type ReadAnswer,
	type ReadEvent,
	type ReadResult,
	type Status,
} from "./rules/messages.ts";
export { messageOf } from "./rules/errors.ts";
export { changeSettings } from "./rules/settings.ts";

// core's public entry: the only file `apps/*` may import (see "Zones inside
// core" in docs/app.md).
export { Core, type CoreEvent } from "./app/core.ts";
export { dataFolder } from "./app/data-folder.ts";
export { openAdapters } from "./app/open-adapters.ts";
export { serveControlSocket, socketPath } from "./app/control/socket-server.ts";
export {
	answerSchema,
	type CallRequest,
	type ErrorCode,
	type JobList,
	type ReadAnswer,
	type ReadResult,
	type Status,
} from "./rules/messages.ts";

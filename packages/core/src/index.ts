// core's public entry: the only file `apps/*` may import (see "Zones inside
// core" in docs/overview.md).
export { Core, type CoreEvent } from "./app/core.ts";
export { openAdapters } from "./app/open-adapters.ts";
export { serveControlSocket, socketPath } from "./app/control/socket-server.ts";

// Types `env` and `exports` from "cloudflare:workers" with this Worker's bindings and exports.
type WorkerEnv = import("../src/index").Env;

declare namespace Cloudflare {
    interface Env extends WorkerEnv {}
    interface GlobalProps {
        mainModule: typeof import("../src/index");
    }
}

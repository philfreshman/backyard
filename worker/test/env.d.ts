// Types `env` from "cloudflare:test" with this Worker's bindings.
type WorkerEnv = import("../src/index").Env;

declare namespace Cloudflare {
  interface Env extends WorkerEnv {}
}

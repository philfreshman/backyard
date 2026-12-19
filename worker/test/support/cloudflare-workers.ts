/** Minimal stand-in for the `cloudflare:workers` runtime module in Node-based unit tests. */
export class DurableObject<Env = unknown> {
  constructor(
    protected readonly ctx: DurableObjectState,
    protected readonly env: Env,
  ) {}
}

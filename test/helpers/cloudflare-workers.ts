/** Stand-in for the "cloudflare:workers" module in Node tests (only what our dependencies import). */
export class WorkerEntrypoint<Env = unknown> {
  constructor(
    public ctx: ExecutionContext,
    public env: Env,
  ) {}
}

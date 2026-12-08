/**
 * Count subrequests (#36). Cloudflare's free plan allows 50 per invocation, and every D1 call,
 * KV call and fetch counts; one `DB.batch([...])` counts as one. Wrap a test Env, run the code
 * with a few rows and with many, and compare: a count that grows with the rows will fail in
 * production once the list is long enough.
 *
 *   const n = countCalls(env, { kv: ["CAM_FILES"] });
 *   await doThing(env);
 *   expect(n.d1).toBe(5);
 */
export interface CallCounts {
  /** D1 round trips: each first/all/run/raw on a statement, and each batch. */
  d1: number;
  /** KV calls (get/put/delete/list/getWithMetadata) on the bindings named in `kv`. */
  kv: number;
  /** Calls to global fetch and to the `fetch` of the bindings named in `fetchers` (service bindings). */
  fetch: number;
  /** Set every count back to 0. */
  reset(): void;
  /** Put the original DB, KV bindings, fetchers and global fetch back. */
  restore(): void;
}

const STMT_CALLS = new Set(["first", "all", "run", "raw"]);
const KV_CALLS = new Set(["get", "getWithMetadata", "put", "delete", "list"]);

/** Wrap `env` in place so its D1, KV and fetch calls are counted. */
export function countCalls(env: any, opts: { kv?: string[]; fetchers?: string[]; globalFetch?: boolean } = {}): CallCounts {
  const counts: CallCounts = {
    d1: 0,
    kv: 0,
    fetch: 0,
    reset() {
      counts.d1 = counts.kv = counts.fetch = 0;
    },
    restore() {
      env.DB = db;
      for (const [k, v] of saved) env[k] = v;
      if (realFetch) globalThis.fetch = realFetch;
    },
  };

  const db = env.DB;
  const wrapStmt = (s: any): any =>
    new Proxy(s, {
      get(t, p) {
        if (p === "bind") return (...args: unknown[]) => wrapStmt(t.bind(...args));
        const v = t[p];
        if (typeof v !== "function") return v;
        if (STMT_CALLS.has(String(p)))
          return (...args: unknown[]) => {
            counts.d1++;
            return v.apply(t, args);
          };
        return v.bind(t);
      },
    });
  env.DB = new Proxy(db, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => wrapStmt(t.prepare(sql));
      if (p === "batch")
        return (stmts: unknown[]) => {
          counts.d1++;
          return t.batch(stmts);
        };
      const v = t[p];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });

  const saved: [string, unknown][] = [];
  const wrapMethods = (name: string, methods: Set<string>, bump: () => void) => {
    const target = env[name];
    if (!target) return;
    saved.push([name, target]);
    env[name] = new Proxy(target, {
      get(t, p) {
        const v = t[p];
        if (typeof v !== "function") return v;
        if (methods.has(String(p)))
          return (...args: unknown[]) => {
            bump();
            return v.apply(t, args);
          };
        return v.bind(t);
      },
    });
  };
  for (const k of opts.kv ?? []) wrapMethods(k, KV_CALLS, () => counts.kv++);
  for (const k of opts.fetchers ?? []) wrapMethods(k, new Set(["fetch"]), () => counts.fetch++);

  let realFetch: typeof fetch | null = null;
  if (opts.globalFetch) {
    realFetch = globalThis.fetch;
    const inner = realFetch;
    globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
      counts.fetch++;
      return inner(...args);
    }) as typeof fetch;
  }
  return counts;
}

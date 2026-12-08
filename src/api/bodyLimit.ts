/**
 * Size limits on request bodies (GitHub issue #47).
 *
 * Every body is counted as it is read, so a chunked request (no Content-Length) cannot get
 * past the limit, and a Content-Length over the limit is refused before anything is read.
 * Hono's `bodyLimit` (hono/body-limit) trusts Content-Length when it is present and copies the
 * whole body into memory before the route runs, which would let an anonymous caller make the
 * Worker hold a large upload before its route checks who they are. This wraps the stream
 * instead: nothing is read until the route reads it (after its sign-in check), and reading
 * stops as soon as the limit is passed. Whatever the route then answers, the reply is a 413
 * in the API's usual {error, message} shape.
 */
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env";

const MiB = 1024 * 1024;

/**
 * Default for every route. The largest JSON body outside file uploads is a Settings save: the
 * whole config YAML (at most 200,000 characters, src/api/config.ts; about 12 KB today), or the
 * CAM config (at most 256 KB) with its summary. Encoded as JSON either stays under 1 MiB.
 */
export const DEFAULT_BODY_LIMIT = 1 * MiB;

export class BodyTooLargeError extends Error {
  constructor(public limit: number) {
    super(`Request body is over ${limitLabel(limit)}.`);
  }
}

const limitLabel = (bytes: number) => (bytes % MiB === 0 ? `${bytes / MiB} MB` : `${Math.ceil(bytes / 1024)} KB`);

/** A fresh response, so nothing (e.g. a content-length) is kept from what the route answered. */
function tooLarge(limit: number): Response {
  return new Response(JSON.stringify({ error: "payload_too_large", message: `The request is too large (over ${limitLabel(limit)}).` }), {
    status: 413,
    headers: { "content-type": "application/json; charset=UTF-8", "cache-control": "no-store" },
  });
}

/** Limit request bodies; `limitFor` picks the limit for a request path. */
export function requestBodyLimit(limitFor: (path: string) => number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const req = c.req.raw;
    if (!req.body) return next();
    const limit = limitFor(c.req.path);

    // Refuse a declared size over the limit without reading anything.
    const declared = req.headers.get("content-length");
    if (declared !== null && /^\s*\d+\s*$/.test(declared) && Number(declared) > limit) return tooLarge(limit);

    // Count the bytes actually read, whatever the headers said.
    let read = 0;
    let tripped = false;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        read += chunk.byteLength;
        if (read > limit) {
          tripped = true;
          ctl.error(new BodyTooLargeError(limit));
          return;
        }
        ctl.enqueue(chunk);
      },
    });
    c.req.raw = new Request(req, { body: req.body.pipeThrough(counter), duplex: "half" } as RequestInit);

    try {
      await next();
    } catch (e) {
      if (!tripped) throw e;
    }
    // The route saw a failed read and answered in its own way (often a 400); say what happened.
    if (tripped) {
      c.res = undefined;
      c.res = tooLarge(limit);
    }
  };
}

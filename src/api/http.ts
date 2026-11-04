/** Small helpers for the dashboard API: JSON errors, zod input validation, query parsing. */
import type { Context, ErrorHandler, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { AppEnv } from "../env";

export class ApiError extends Error {
  constructor(
    public status: ContentfulStatusCode,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const notFound = (what = "Not found") => new ApiError(404, "not_found", what);

/** Error handler that always answers with {error, message}. */
export const jsonErrorHandler: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof ApiError) return c.json({ error: err.code, message: err.message, ...err.extra }, err.status);
  if (err instanceof HTTPException) return c.json({ error: "http_error", message: err.message }, err.status as ContentfulStatusCode);
  console.error("API error", err);
  return c.json({ error: "internal_error", message: "Something went wrong. Try again." }, 500);
};

function zodMessage(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ");
}

/** Parse and validate a JSON body. */
export async function jsonBody<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    const text = await c.req.text();
    raw = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(400, "bad_request", "Request body must be JSON.");
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ApiError(400, "bad_request", zodMessage(r.error));
  return r.data;
}

/** Validate query parameters. */
export function queryParams<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): z.infer<T> {
  const r = schema.safeParse(c.req.query());
  if (!r.success) throw new ApiError(400, "bad_request", zodMessage(r.error));
  return r.data;
}

/** A time query param: ms since epoch, or anything Date.parse understands (e.g. 2026-11-04). Empty -> undefined. */
export const TimeParam = z
  .string()
  .optional()
  .transform((s, ctx) => {
    if (s === undefined || s.trim() === "") return undefined;
    const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
    if (!Number.isFinite(n)) {
      ctx.addIssue({ code: "custom", message: "Expected a date or a timestamp in ms" });
      return z.NEVER;
    }
    return n;
  });

export const OptString = z
  .string()
  .optional()
  .transform((s) => (s && s.trim() !== "" ? s.trim() : undefined));

/**
 * CSRF defence for state-changing requests (in addition to SameSite=Lax cookies):
 * if the browser sends an Origin header, it must be this site.
 */
export const sameOriginOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.req.method;
  if (m !== "GET" && m !== "HEAD" && m !== "OPTIONS") {
    const origin = c.req.header("origin");
    if (origin) {
      const allowed = new Set<string>([new URL(c.req.url).origin]);
      try {
        allowed.add(new URL(c.env.PUBLIC_BASE_URL).origin);
      } catch {
        /* ignore bad config */
      }
      if (!allowed.has(origin)) return c.json({ error: "forbidden", message: "Cross-site request blocked." }, 403);
    }
  }
  await next();
};

/**
 * Minimal Slack Web API client (fetch-based, Workers-friendly).
 * Shared by the Slack module, slips and jobs.
 */
import type { Env } from "../env";
import { dmPlainText, logDm, type DmMeta } from "./dmLog";

export class SlackApiError extends Error {
  constructor(public method: string, public code: string, public response: unknown) {
    super(`Slack ${method} failed: ${code}`);
  }
}

export class FileTooLargeError extends Error {
  constructor(public bytes: number, public maxBytes: number) {
    super(`File is ${bytes} bytes; the limit is ${maxBytes}`);
  }
}

// Slack Block Kit is loosely typed here on purpose.
export type Block = Record<string, unknown>;

export class SlackClient {
  // Default resolves the global fetch at call time (and never calls it with `this` bound to
  // the client, which Workers rejects with "Illegal invocation").
  constructor(
    private token: string,
    private fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    /** Where postDm records DMs (dm_log). fromEnv sets it; clients built by hand don't log. */
    private env?: Env,
  ) {}

  static fromEnv(env: Env): SlackClient {
    return new SlackClient(env.SLACK_BOT_TOKEN, undefined, env);
  }

  /** Call any Web API method with a JSON body (POST). Retries once on rate limit. */
  async call<T = Record<string, unknown>>(method: string, body: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(`https://slack.com/api/${method}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
      });
      if (res.status === 429 && attempt < 2) {
        const wait = Number(res.headers.get("retry-after") ?? "1");
        await new Promise((r) => setTimeout(r, Math.min(wait, 5) * 1000));
        continue;
      }
      const json = (await res.json()) as { ok: boolean; error?: string } & T;
      if (!json.ok) throw new SlackApiError(method, json.error ?? `http_${res.status}`, json);
      return json;
    }
  }

  /** GET-style methods that need form/query params (e.g. usergroups.users.list). */
  async get<T = Record<string, unknown>>(method: string, params: Record<string, string> = {}): Promise<T> {
    const qs = new URLSearchParams(params).toString();
    const res = await this.fetchImpl(`https://slack.com/api/${method}${qs ? `?${qs}` : ""}`, {
      headers: { authorization: `Bearer ${this.token}` },
    });
    const json = (await res.json()) as { ok: boolean; error?: string } & T;
    if (!json.ok) throw new SlackApiError(method, json.error ?? `http_${res.status}`, json);
    return json;
  }

  postMessage(channel: string, text: string, blocks?: Block[], extra: Record<string, unknown> = {}) {
    return this.call<{ ts: string; channel: string }>("chat.postMessage", { channel, text, blocks, unfurl_links: false, unfurl_media: false, ...extra });
  }

  updateMessage(channel: string, ts: string, text: string, blocks?: Block[], extra: Record<string, unknown> = {}) {
    return this.call<{ ts: string; channel: string }>("chat.update", { channel, ts, text, blocks, ...extra });
  }

  deleteMessage(channel: string, ts: string) {
    return this.call("chat.delete", { channel, ts });
  }

  postEphemeral(channel: string, user: string, text: string, blocks?: Block[]) {
    return this.call("chat.postEphemeral", { channel, user, text, blocks });
  }

  /** Open (or reuse) a DM with a user and return the DM channel id. */
  async openDm(userId: string): Promise<string> {
    const r = await this.call<{ channel: { id: string } }>("conversations.open", { users: userId });
    return r.channel.id;
  }

  /**
   * Open the DM and post, without logging. Only postDm and the outbox drain (src/slack/outbox.ts,
   * which logs a whole run in one batch) call this; everything else uses postDm or queueDms.
   */
  async sendDm(userId: string, text: string, blocks?: Block[]) {
    const channel = await this.openDm(userId);
    return this.postMessage(channel, text, blocks);
  }

  /**
   * DM a user. Every DM (sent or failed) is recorded in dm_log with `meta` (what it was for), which
   * the Activity feed can show. Throws like any other call if Slack refuses.
   * For a DM to many people at once, queue them with queueDms (src/slack/outbox.ts) instead: one
   * invocation can only afford a handful of these.
   */
  async postDm(userId: string, text: string, blocks?: Block[], meta: DmMeta = { kind: "other" }) {
    try {
      const r = await this.sendDm(userId, text, blocks);
      if (this.env) await logDm(this.env, { ...meta, userId, text: dmPlainText(text, blocks), ok: true });
      return r;
    } catch (e) {
      if (this.env) await logDm(this.env, { ...meta, userId, text: dmPlainText(text, blocks), ok: false, error: (e as Error).message });
      throw e;
    }
  }

  getPermalink(channel: string, messageTs: string) {
    return this.get<{ permalink: string }>("chat.getPermalink", { channel, message_ts: messageTs });
  }

  usersInfo(userId: string) {
    return this.get<{ user: SlackUser }>("users.info", { user: userId });
  }

  /** All workspace users (paginated). */
  async usersList(): Promise<SlackUser[]> {
    const out: SlackUser[] = [];
    let cursor = "";
    do {
      const r = await this.get<{ members: SlackUser[]; response_metadata?: { next_cursor?: string } }>("users.list", {
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      out.push(...r.members);
      cursor = r.response_metadata?.next_cursor ?? "";
    } while (cursor);
    return out;
  }

  /** Channels the bot can see (public + private it's in), excluding archived. Paginated. */
  async conversationsList(types = "public_channel,private_channel"): Promise<SlackChannel[]> {
    const out: SlackChannel[] = [];
    let cursor = "";
    do {
      const r = await this.get<{ channels: SlackChannel[]; response_metadata?: { next_cursor?: string } }>("conversations.list", {
        types,
        exclude_archived: "true",
        limit: "1000",
        ...(cursor ? { cursor } : {}),
      });
      out.push(...r.channels.filter((ch) => !ch.is_archived));
      cursor = r.response_metadata?.next_cursor ?? "";
    } while (cursor);
    return out;
  }

  usergroupsList() {
    return this.get<{ usergroups: { id: string; handle: string; name: string }[] }>("usergroups.list", { include_disabled: "false" });
  }

  usergroupUsers(usergroupId: string) {
    return this.get<{ users: string[] }>("usergroups.users.list", { usergroup: usergroupId });
  }

  /** POST a message to an interaction's response_url (e.g. {replace_original: true, text, blocks}). */
  async respond(responseUrl: string, body: Record<string, unknown>): Promise<void> {
    const res = await this.fetchImpl(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new SlackApiError("response_url", `http_${res.status}`, await res.text().catch(() => ""));
  }

  viewsOpen(triggerId: string, view: Record<string, unknown>) {
    return this.call<{ view: { id: string } }>("views.open", { trigger_id: triggerId, view });
  }

  filesInfo(fileId: string) {
    return this.get<{ file: SlackFile }>("files.info", { file: fileId });
  }

  /** Download a private file (url_private / url_private_download). */
  /** `maxBytes`: refuse (FileTooLargeError) a file Slack says is bigger, before reading it into memory. */
  async downloadPrivate(url: string, maxBytes?: number): Promise<{ bytes: ArrayBuffer; contentType: string }> {
    const res = await this.fetchImpl(url, { headers: { authorization: `Bearer ${this.token}` } });
    if (!res.ok) throw new Error(`Slack file download failed: ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? "");
    if (maxBytes !== undefined && Number.isFinite(declared) && declared > maxBytes) throw new FileTooLargeError(declared, maxBytes);
    const bytes = await res.arrayBuffer();
    if (maxBytes !== undefined && bytes.byteLength > maxBytes) throw new FileTooLargeError(bytes.byteLength, maxBytes);
    return { bytes, contentType: res.headers.get("content-type") ?? "application/octet-stream" };
  }
}

export interface SlackUser {
  id: string;
  name: string;
  deleted?: boolean;
  is_bot?: boolean;
  real_name?: string;
  profile?: { display_name?: string; real_name?: string; email?: string; image_72?: string; image_192?: string };
}

export interface SlackFile {
  id: string;
  name: string;
  title?: string;
  mimetype: string;
  filetype: string;
  size: number;
  url_private: string;
  url_private_download?: string;
}

export interface SlackChannel {
  id: string;
  name: string;
  is_private?: boolean;
  is_archived?: boolean;
}

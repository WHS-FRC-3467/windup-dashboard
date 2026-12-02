/** In-memory Workers KV for tests (get/put/delete/list/getWithMetadata, TTLs, metadata, cursors). */
export class TestKV {
  private store = new Map<string, { value: string | Uint8Array; metadata?: unknown; expiration?: number }>();

  private live(key: string) {
    const e = this.store.get(key);
    if (!e) return null;
    if (e.expiration && e.expiration * 1000 <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return e;
  }

  private decode(value: string | Uint8Array, type?: string): any {
    if (type === "stream") {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      return new Response(bytes).body;
    }
    if (type === "arrayBuffer") {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    }
    const text = typeof value === "string" ? value : new TextDecoder().decode(value);
    return type === "json" ? JSON.parse(text) : text;
  }

  async get(key: string, opts?: string | { type?: string }): Promise<any> {
    const e = this.live(key);
    if (!e) return null;
    return this.decode(e.value, typeof opts === "string" ? opts : opts?.type);
  }

  async getWithMetadata(key: string, opts?: string | { type?: string }): Promise<{ value: any; metadata: unknown }> {
    const e = this.live(key);
    if (!e) return { value: null, metadata: null };
    return { value: this.decode(e.value, typeof opts === "string" ? opts : opts?.type), metadata: e.metadata ?? null };
  }

  async put(key: string, value: string | ArrayBuffer | ArrayBufferView, opts: { expiration?: number; expirationTtl?: number; metadata?: unknown } = {}): Promise<void> {
    // Binary values are kept as bytes (a PNG does not survive a UTF-8 round trip).
    const v =
      typeof value === "string"
        ? value
        : value instanceof ArrayBuffer
          ? new Uint8Array(value.slice(0))
          : new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    const expiration = opts.expiration ?? (opts.expirationTtl ? Math.floor(Date.now() / 1000) + opts.expirationTtl : undefined);
    this.store.set(key, { value: v, metadata: opts.metadata, expiration });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(opts: { prefix?: string; limit?: number; cursor?: string } = {}) {
    const keys = [...this.store.keys()].filter((k) => this.live(k) && k.startsWith(opts.prefix ?? "")).sort();
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const limit = opts.limit ?? 1000;
    const page = keys.slice(start, start + limit);
    const done = start + limit >= keys.length;
    return {
      keys: page.map((name) => {
        const e = this.store.get(name)!;
        return { name, ...(e.metadata !== undefined ? { metadata: e.metadata } : {}), ...(e.expiration ? { expiration: e.expiration } : {}) };
      }),
      list_complete: done,
      ...(done ? {} : { cursor: String(start + limit) }),
      cacheStatus: null,
    };
  }
}

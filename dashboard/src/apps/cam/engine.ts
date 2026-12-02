/**
 * Browser mode: the CAM engine running in this tab (a web worker with the generator in
 * Pyodide, served from /cam/x/engine/<version>/). One worker is shared by the page; it starts
 * on first use and takes a few seconds the first time.
 *
 * Used only when the dashboard has no windup-cam service (meta.mode === "browser").
 */
import type { CamMeta } from "../../../../src/apps/cam/types";

type Engine = NonNullable<CamMeta["engine"]>;

let worker: Worker | null = null;
let workerVersion = "";
let seq = 0;
const pending = new Map<number, (result: any) => void>();
const listeners = new Set<(text: string) => void>();

function start(engine: Engine): Worker {
  if (worker && workerVersion === engine.version) return worker;
  worker?.terminate();
  workerVersion = engine.version;
  const w = new Worker(`${engine.base}/${engine.worker}?base=${encodeURIComponent(engine.base)}`, { type: "module" });
  w.onmessage = (e: MessageEvent) => {
    const d = e.data ?? {};
    if (d.progress !== undefined) {
      for (const l of listeners) l(String(d.progress));
      return;
    }
    const resolve = pending.get(d.id);
    pending.delete(d.id);
    resolve?.(d.result);
  };
  w.onerror = (e) => {
    const message = `The CAM engine failed to load${e.message ? `: ${e.message}` : "."}`;
    for (const [id, resolve] of pending) {
      resolve({ ok: false, error: message });
      pending.delete(id);
    }
    if (worker === w) worker = null;
  };
  worker = w;
  return w;
}

export type EngineFn = "describe_config" | "part_outline" | "generate" | "render";

/** Run one generator function in this browser. Resolves to its JSON ({ ok, ... }); never rejects. */
export function callEngine<T = any>(engine: Engine, fn: EngineFn, request: unknown): Promise<T> {
  const w = start(engine);
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    w.postMessage({ id, fn, request });
  });
}

/** Hear the engine's start-up messages ("Loading Python…"). Returns the unsubscribe function. */
export function onEngineProgress(listener: (text: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

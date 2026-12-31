import { useCallback, useEffect, useState } from "react";

/** Sends a change to the pit server. Returns an error message, or null if it was saved. */
export async function send(method: "POST" | "PUT", path: string, body: unknown): Promise<string | null> {
  try {
    const res = await fetch(path.startsWith("/api/") ? path : `/api/crew${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "Not saved. Try again";
  } catch {
    return "Not saved: the pit server isn't answering";
  }
}

/** An error to show for a few seconds, and a `run` that shows whatever `send` returns. */
export function useSend() {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!error) return;
    const t = window.setTimeout(() => setError(null), 8000);
    return () => window.clearTimeout(t);
  }, [error]);
  const run = useCallback(async (...args: Parameters<typeof send>) => {
    const problem = await send(...args);
    setError(problem);
    return !problem;
  }, []);
  return { error, run };
}

/** Up and Down move between the buttons marked data-row inside a list. */
export function moveRow(e: React.KeyboardEvent<HTMLElement>): void {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-row]")];
  const at = rows.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  e.preventDefault();
  rows[Math.max(0, Math.min(rows.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))].focus();
}

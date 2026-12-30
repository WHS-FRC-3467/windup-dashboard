import { useEffect, useState } from "react";
import type { PitState } from "../../shared/state.ts";

/** The server sends at least once a second, so this much silence means it has stopped. */
const SILENT_MS = 4000;

/** Live state from the pit server, or null when it isn't answering. Never returns old state. */
export function usePitState(): PitState | null {
  const [state, setState] = useState<PitState | null>(null);
  useEffect(() => {
    let source: EventSource;
    let timer: number;
    const open = () => {
      source = new EventSource("/api/events");
      source.addEventListener("state", (e) => {
        setState(JSON.parse(e.data));
        arm();
      });
      arm();
    };
    const arm = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        setState(null);
        source.close();
        open();
      }, SILENT_MS);
    };
    open();
    return () => {
      window.clearTimeout(timer);
      source.close();
    };
  }, []);
  return state;
}

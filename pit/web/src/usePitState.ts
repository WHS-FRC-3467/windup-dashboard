import { useEffect, useState } from "react";
import type { CrewState } from "../../shared/crew.ts";
import type { EventData } from "../../shared/event.ts";
import type { LogsState } from "../../shared/logReport.ts";
import type { ModelState } from "../../shared/model.ts";
import type { PitTestState } from "../../shared/pitTest.ts";
import type { OnlineState, PitState } from "../../shared/state.ts";

/** The server sends at least once a second, so this much silence means it has stopped. */
const SILENT_MS = 4000;

export interface Live {
  /** null when the pit server isn't answering. Never old state. */
  state: PitState | null;
  /** The event as last received. It carries its own time, so the screen can say how old it is. */
  event: EventData | null;
  /** Checklist, batteries and borrowed tools. */
  crew: CrewState | null;
  pitTest: PitTestState | null;
  /** Robot logs on this computer, with their reports. */
  logs: LogsState | null;
  /** The robot's 3D model and the notes on it. */
  model: ModelState | null;
  /** Shifts and people from Windup Dashboard. */
  online: OnlineState | null;
}

export function usePitState(): Live {
  const [state, setState] = useState<PitState | null>(null);
  const [event, setEvent] = useState<EventData | null>(null);
  const [crew, setCrew] = useState<CrewState | null>(null);
  const [online, setOnline] = useState<OnlineState | null>(null);
  const [logs, setLogs] = useState<LogsState | null>(null);
  const [model, setModel] = useState<ModelState | null>(null);
  const [pitTest, setPitTest] = useState<PitTestState | null>(null);
  useEffect(() => {
    let source: EventSource;
    let timer: number;
    const open = () => {
      source = new EventSource("/api/events");
      source.addEventListener("event", (e) => setEvent(JSON.parse(e.data)));
      source.addEventListener("crew", (e) => setCrew(JSON.parse(e.data)));
      source.addEventListener("pitTest", (e) => setPitTest(JSON.parse(e.data)));
      source.addEventListener("logs", (e) => setLogs(JSON.parse(e.data)));
      source.addEventListener("model", (e) => setModel(JSON.parse(e.data)));
      source.addEventListener("online", (e) => setOnline(JSON.parse(e.data)));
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
  return { state, event, crew, pitTest, logs, model, online };
}

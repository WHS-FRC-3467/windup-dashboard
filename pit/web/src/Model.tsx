import { useEffect, useRef, useState } from "react";
import type { ModelInfo, ModelState, Note } from "../../shared/model.ts";
import type { Part, Point, RobotView } from "./robotView.ts";
import { moveRow, useSend } from "./send.ts";

/** The robot in 3D. Click a part to pin a note to it. */
export function ModelScreen({ state }: { state: ModelState }) {
  if (!state.model)
    return (
      <div className="pit-message">
        <h2>No 3D model yet</h2>
        <p>
          Add the robot to the log-viewer repo, then run <code>npm run viewer</code> in the pit folder.
        </p>
      </div>
    );
  return <Model key={state.model.version} model={state.model} notes={state.notes} />;
}

function Model({ model, notes }: { model: ModelInfo; notes: Note[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<RobotView | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const down = useRef<{ x: number; y: number } | null>(null);
  const pins = useRef(new Map<number | "new", HTMLButtonElement>());
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [picked, setPicked] = useState<{ part: Part; at: Point } | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [hidden, setHidden] = useState(0);
  const [text, setText] = useState("");
  const { error, run } = useSend();

  useEffect(() => {
    let gone = false;
    import("./robotView.ts")
      .then(async ({ RobotView }) => {
        if (gone) return;
        const v = new RobotView(canvas.current!);
        view.current = v;
        await v.load(`/replay/model/robot.glb?v=${model.version}`);
        if (!gone) setStatus("ready");
      })
      .catch((e) => {
        console.error(e);
        if (!gone) setStatus("failed");
      });
    return () => {
      gone = true;
      view.current?.close();
      view.current = null;
    };
  }, [model.version]);

  // Pins are moved by hand after each drawing. Going through React would make them trail behind the robot.
  const spots = [...notes.map((n): [number | "new", Point] => [n.id, n.at]), ...(picked ? [["new", picked.at] as ["new", Point]] : [])];
  useEffect(() => {
    const v = view.current;
    if (!v || status !== "ready") return;
    v.onDraw = () => {
      for (const [id, at] of spots) {
        const pin = pins.current.get(id);
        const p = v.place(at);
        if (pin) pin.style.cssText = p ? `left:${p.x * 100}%;top:${p.y * 100}%` : "display:none";
      }
    };
    v.onDraw();
  });

  const pick = (to: { part: Part; at: Point } | null) => {
    setPicked(to);
    setOpen(null);
    view.current?.mark(to?.part ?? null);
  };
  const show = (n: Note) => {
    pick(null);
    setOpen(n.id);
    view.current?.lookAt(n.at);
  };
  const hide = () => {
    if (!picked || !view.current) return;
    view.current.hide(picked.part);
    setHidden((h) => h + 1);
    setPicked(null);
  };
  const showAll = () => {
    view.current?.hide(null);
    setHidden(0);
    pick(null);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const v = view.current;
      const typing = (e.target as HTMLElement).matches?.("input, textarea, select");
      if (e.ctrlKey || e.metaKey || e.altKey || !v) return;
      if (e.key === "Escape") {
        (document.activeElement as HTMLElement | null)?.blur();
        pick(null);
        return;
      }
      if (typing) return;
      const key = e.key.toLowerCase();
      // Up and Down move through the notes when one is chosen.
      if ((e.target as HTMLElement).matches?.("[data-row]") && (key === "arrowup" || key === "arrowdown")) return;
      if (key === "arrowleft") v.turn(-10, 0);
      else if (key === "arrowright") v.turn(10, 0);
      else if (key === "arrowup") v.turn(0, -10);
      else if (key === "arrowdown") v.turn(0, 10);
      else if (key === "+" || key === "=") v.zoom(0.85);
      else if (key === "-") v.zoom(1 / 0.85);
      else if (key === "f") v.home();
      else if (key === "h") hide();
      else if (key === "a") showAll();
      else if (key === "n" && picked) input.current?.focus();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!picked || !text.trim()) return;
    if (await run("POST", "/api/model/notes", { part: picked.part.name, text, at: picked.at })) {
      setText("");
      pick(null);
      input.current?.blur();
    }
  };
  const pinRef = (id: number | "new") => (el: HTMLButtonElement | null) => {
    if (el) pins.current.set(id, el);
    else pins.current.delete(id);
  };
  const waiting = notes.filter((n) => n.doneAt === null);
  const done = notes.filter((n) => n.doneAt !== null);
  return (
    <div className="model">
      <div className="model-view">
        <canvas
          ref={canvas}
          aria-label={`${model.name} in 3D`}
          onPointerDown={(e) => (down.current = { x: e.clientX, y: e.clientY })}
          onPointerUp={(e) => {
            // A drag turns the robot. Only a press in one place picks a part.
            const from = down.current;
            if (status === "ready" && e.button === 0 && from && Math.hypot(e.clientX - from.x, e.clientY - from.y) < 5) pick(view.current!.pick(e.clientX, e.clientY));
          }}
        />
        {status === "ready" &&
          waiting.map((n, i) => (
            <button key={n.id} ref={pinRef(n.id)} type="button" tabIndex={-1} className="pin" aria-current={open === n.id ? "true" : undefined} aria-label={`Note ${i + 1}: ${n.text}`} onClick={() => show(n)}>
              {i + 1}
            </button>
          ))}
        {picked && <button ref={pinRef("new")} type="button" tabIndex={-1} className="pin pin-new" aria-label="Here" />}
        {status !== "ready" && <p className="model-status">{status === "loading" ? `Opening ${model.name}` : "This computer couldn't show the model. The notes still work."}</p>}
        <p className="model-help">Drag to turn, scroll to zoom, click a part</p>
      </div>
      <aside className="model-side">
        <h2>{model.name}</h2>
        {picked ? (
          <form onSubmit={save}>
            <b>{picked.part.name}</b>
            {picked.part.assembly && <small className="muted">in {picked.part.assembly}</small>}
            <label>
              <span className="sr-only">Note</span>
              <input ref={input} value={text} maxLength={500} placeholder="What needs doing?" onChange={(e) => setText(e.target.value)} />
            </label>
            <div className="model-actions">
              <button type="submit" className="btn" disabled={!text.trim()}>
                Pin note
              </button>
              <button type="button" className="btn" onClick={hide}>
                <kbd>H</kbd> Hide part
              </button>
            </div>
          </form>
        ) : (
          <p className="muted">Click a part to pin a note to it or hide it.</p>
        )}
        {hidden > 0 && (
          <button type="button" className="btn" onClick={showAll}>
            <kbd>A</kbd> Show {hidden} hidden {hidden === 1 ? "part" : "parts"}
          </button>
        )}
        <p className="panel-error" role="alert">
          {error}
        </p>
        <h3>{waiting.length ? `To do: ${waiting.length}` : "No notes to do"}</h3>
        <ul onKeyDown={moveRow}>
          {waiting.map((n, i) => (
            <li key={n.id} aria-current={open === n.id ? "true" : undefined}>
              <button type="button" data-row className="note" onClick={() => show(n)}>
                <i>{i + 1}</i> <b>{n.text}</b>
                <small>{n.part}</small>
              </button>
              <button type="button" className="btn" onClick={() => run("PUT", "/api/model/notes", { id: n.id, done: true })}>
                Done
              </button>
            </li>
          ))}
          {done.map((n) => (
            <li key={n.id} className="note-done">
              <span className="note">
                <i>✓</i> <b>{n.text}</b>
                <small>{n.part}</small>
              </span>
              <button type="button" className="btn" onClick={() => run("PUT", "/api/model/notes", { id: n.id, done: false })}>
                Undo
              </button>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

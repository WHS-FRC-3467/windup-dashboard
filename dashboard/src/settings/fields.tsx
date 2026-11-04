/** Small form controls for the Settings page. List inputs keep a local draft and commit on blur. */
import { useEffect, useId, useState, type ReactNode } from "react";

export function Field({ label, hint, children, id }: { label: string; hint?: ReactNode; children: ReactNode; id: string }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

export function TextInput(props: { label: string; value: string | undefined; onChange: (v: string) => void; placeholder?: string; hint?: ReactNode; mono?: boolean }) {
  const id = useId();
  const [draft, setDraft] = useState(props.value ?? "");
  useEffect(() => setDraft(props.value ?? ""), [props.value]);
  return (
    <Field label={props.label} hint={props.hint} id={id}>
      <input
        id={id}
        type="text"
        className={props.mono ? "mono" : undefined}
        value={draft}
        placeholder={props.placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => draft !== (props.value ?? "") && props.onChange(draft.trim())}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    </Field>
  );
}

export function NumberInput(props: { label: string; value: number | undefined; onChange: (v: number | undefined) => void; placeholder?: string; hint?: ReactNode; min?: number; max?: number; step?: number }) {
  const id = useId();
  const [draft, setDraft] = useState(props.value === undefined ? "" : String(props.value));
  useEffect(() => setDraft(props.value === undefined ? "" : String(props.value)), [props.value]);
  return (
    <Field label={props.label} hint={props.hint} id={id}>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        min={props.min}
        max={props.max}
        step={props.step ?? "any"}
        value={draft}
        placeholder={props.placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const v = draft.trim() === "" ? undefined : Number(draft);
          if (v === undefined || Number.isFinite(v)) {
            if (v !== props.value) props.onChange(v);
          }
        }}
      />
    </Field>
  );
}

const splitList = (s: string, sep: RegExp) =>
  s
    .split(sep)
    .map((x) => x.trim())
    .filter(Boolean);

/** Comma-separated list (or one-per-line when `lines`). */
export function ListInput(props: { label: string; value: string[] | undefined; onChange: (v: string[]) => void; placeholder?: string; hint?: ReactNode; lines?: boolean }) {
  const id = useId();
  const join = (v: string[] | undefined) => (v ?? []).join(props.lines ? "\n" : ", ");
  const [draft, setDraft] = useState(join(props.value));
  useEffect(() => setDraft(join(props.value)), [JSON.stringify(props.value)]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => {
    const list = splitList(draft, props.lines ? /[\n,]+/ : /,/);
    if (JSON.stringify(list) !== JSON.stringify(props.value ?? [])) props.onChange(list);
  };
  return (
    <Field label={props.label} hint={props.hint} id={id}>
      {props.lines ? (
        <textarea id={id} rows={Math.max(2, (props.value?.length ?? 0) + 1)} value={draft} placeholder={props.placeholder} onChange={(e) => setDraft(e.target.value)} onBlur={commit} />
      ) : (
        <input id={id} type="text" value={draft} placeholder={props.placeholder} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      )}
    </Field>
  );
}

export function Checkbox(props: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: ReactNode }) {
  const id = useId();
  return (
    <div className="field field-check">
      <input id={id} type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.target.checked)} />
      <label htmlFor={id}>{props.label}</label>
      {props.hint && <p className="hint">{props.hint}</p>}
    </div>
  );
}

export function Select<T extends string>(props: { label: string; value: T | undefined; options: { value: T; label: string }[]; onChange: (v: T) => void; hint?: ReactNode }) {
  const id = useId();
  return (
    <Field label={props.label} hint={props.hint} id={id}>
      <select id={id} value={props.value ?? ""} onChange={(e) => props.onChange(e.target.value as T)}>
        {props.value === undefined && <option value="">Choose…</option>}
        {props.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

export interface PickOption {
  id: string;
  label: string;
}

/** Pick one id from a list (e.g. a Slack channel), with a raw id fallback. */
export function IdPicker(props: { label: string; value: string | undefined; options: PickOption[]; onChange: (v: string) => void; placeholder?: string; hint?: ReactNode }) {
  const id = useId();
  const known = props.options.some((o) => o.id === props.value);
  const [manual, setManual] = useState(props.options.length === 0 || (!!props.value && !known));
  const [draft, setDraft] = useState(props.value ?? "");
  useEffect(() => setDraft(props.value ?? ""), [props.value]);
  useEffect(() => {
    if (props.options.length > 0 && props.value && props.options.some((o) => o.id === props.value)) setManual(false);
  }, [props.options, props.value]);
  return (
    <Field label={props.label} hint={props.hint} id={id}>
      {manual || props.options.length === 0 ? (
        <span className="input-row">
          <input
            id={id}
            type="text"
            className="mono"
            value={draft}
            placeholder={props.placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => draft.trim() !== (props.value ?? "") && props.onChange(draft.trim())}
          />
          {props.options.length > 0 && (
            <button type="button" className="btn-link small" onClick={() => setManual(false)}>
              Pick from list
            </button>
          )}
        </span>
      ) : (
        <span className="input-row">
          <select id={id} value={props.value ?? ""} onChange={(e) => (e.target.value === "__manual" ? setManual(true) : props.onChange(e.target.value))}>
            {!props.value && <option value="">Choose…</option>}
            {props.options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
            <option value="__manual">Other (enter an id)…</option>
          </select>
        </span>
      )}
    </Field>
  );
}

/** Pick several ids (e.g. Slack user groups or users). Shows chips; unknown ids are kept and shown raw. */
export function MultiIdPicker(props: { label: string; value: string[] | undefined; options: PickOption[]; onChange: (v: string[]) => void; placeholder?: string; hint?: ReactNode }) {
  const id = useId();
  const value = props.value ?? [];
  const [raw, setRaw] = useState("");
  const labelFor = (v: string) => props.options.find((o) => o.id === v)?.label ?? v;
  const add = (v: string) => {
    const t = v.trim();
    if (t && !value.includes(t)) props.onChange([...value, t]);
  };
  const remaining = props.options.filter((o) => !value.includes(o.id));
  return (
    <Field label={props.label} hint={props.hint} id={id}>
      <div className="chips" aria-live="polite">
        {value.length === 0 && <span className="muted small">None</span>}
        {value.map((v) => (
          <span key={v} className="chip">
            {labelFor(v)}
            <button type="button" aria-label={`Remove ${labelFor(v)}`} onClick={() => props.onChange(value.filter((x) => x !== v))}>
              ×
            </button>
          </span>
        ))}
      </div>
      <span className="input-row">
        {remaining.length > 0 && (
          <select
            id={id}
            value=""
            onChange={(e) => {
              add(e.target.value);
              e.target.value = "";
            }}
          >
            <option value="">Add…</option>
            {remaining.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        )}
        <input
          id={remaining.length > 0 ? undefined : id}
          aria-label={`${props.label}: add by id`}
          type="text"
          className="mono"
          placeholder={props.placeholder ?? "Add by id"}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add(raw);
              setRaw("");
            }
          }}
          onBlur={() => {
            if (raw.trim()) {
              add(raw);
              setRaw("");
            }
          }}
        />
      </span>
    </Field>
  );
}

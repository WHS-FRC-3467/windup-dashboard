/**
 * Ordered-quantity boxes, one per item, for when the real order doesn't match the request
 * (the "Mark ordered" popup and "Change quantities" on an order). Parse with qtyChanges().
 */
import { useId } from "react";
import type { ItemDto } from "../../../../src/apps/purchases/types";
import { MAX_LINE_QTY } from "./logic";

export { qtyChanges } from "./logic";

export function QtyInputs({
  items,
  values,
  onChange,
  legend,
  hint,
  disabled,
}: {
  items: Array<Pick<ItemDto, "id" | "name" | "variantLabel" | "sku" | "qty" | "requestedQty">>;
  values: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  legend: string;
  hint?: string;
  disabled?: boolean;
}) {
  const uid = useId();
  return (
    <fieldset className="pu-qty-edit">
      <legend>{legend}</legend>
      {hint && <p className="hint">{hint}</p>}
      <ul className="pu-plain-list">
        {items.map((i, n) => {
          const id = `${uid}-${n}`;
          const v = values[i.id] ?? String(i.qty);
          const asked = i.requestedQty ?? i.qty;
          const differs = v.trim() !== "" && Number(v) !== asked;
          return (
            <li key={i.id} className="pu-qty-row">
              <label htmlFor={id}>
                {i.name}
                <span className="muted small block">
                  {[i.variantLabel, i.sku ? `SKU ${i.sku}` : null, differs ? `asked for ${asked}` : null].filter(Boolean).join(" · ")}
                </span>
              </label>
              <input
                id={id}
                type="number"
                className="pu-qty"
                min={1}
                max={MAX_LINE_QTY}
                step={1}
                inputMode="numeric"
                disabled={disabled}
                value={v}
                onChange={(e) => onChange({ ...values, [i.id]: e.target.value })}
              />
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

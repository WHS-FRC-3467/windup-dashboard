/** The cart-builder form: find parts (vendor search, pasted link, other store), list them, then describe the request. */
import { useEffect, useId, useRef, useState } from "react";
import type { LookupResponse, NewItem, NewRequest, ProductDto, PurchasesMeta, SearchHit, SearchResponse, VariantDto } from "../../../../src/apps/purchases/types";
import { api, errorMessage } from "../../api";
import { Badge, ErrorBox } from "../../components";
import { relative } from "../../format";
import { centsToInput, draftIsEmpty, draftToRequest, itemStore, lineTotal, money, parseDollars, saveDraft, vendorForSku, type RequestDraft } from "./logic";
import { API, ExtLink, HistoryLink, StockBadge, TagPicker, Thumb } from "./shared";

const OTHER = "other";
const MIN_QUERY = 2;

interface ManualPrefill {
  store: string;
  url: string;
  name: string;
  price: string;
  note: string | null;
  vendorKey?: string;
}

export function RequestForm({
  meta,
  initial,
  persist,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  meta: PurchasesMeta;
  initial: RequestDraft;
  /** Keep the draft in localStorage (new requests only). */
  persist: boolean;
  submitLabel: string;
  onSubmit: (req: NewRequest) => Promise<void>;
  onCancel?: () => void;
}) {
  const uid = useId();
  const [d, setD] = useState<RequestDraft>(initial);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);

  useEffect(() => {
    if (persist) saveDraft(meta.me, draftIsEmpty(d) ? null : d);
  }, [d, persist, meta.me]);

  const addItem = (item: NewItem) => {
    setD((x) => {
      // Same part & variant again → bump the quantity instead of a second line.
      const same = x.items.findIndex(
        (i) => i.vendorKey === item.vendorKey && !!item.sku && i.sku === item.sku && (i.variantId ?? null) === (item.variantId ?? null) && i.source !== "manual",
      );
      if (same >= 0) return { ...x, items: x.items.map((i, k) => (k === same ? { ...i, qty: i.qty + item.qty } : i)) };
      return { ...x, items: [...x.items, item] };
    });
    setAdded(`Added ${item.qty} × ${item.name}.`);
    window.setTimeout(() => setAdded(null), 3000);
  };
  const setItem = (k: number, patch: Partial<NewItem>) => setD((x) => ({ ...x, items: x.items.map((i, j) => (j === k ? { ...i, ...patch } : i)) }));
  const removeItem = (k: number) => setD((x) => ({ ...x, items: x.items.filter((_, j) => j !== k) }));

  const total = lineTotal(d.items);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!d.items.length) {
      setProblem("Add at least one part first.");
      return;
    }
    if (d.items.some((i) => !Number.isInteger(i.qty) || i.qty < 1)) {
      setProblem("Every quantity must be a whole number, 1 or more.");
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await onSubmit(draftToRequest(d));
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="pu-builder">
      <PartFinder meta={meta} onAdd={addItem} />
      {added && (
        <p className="alert alert-good" role="status">
          {added}
        </p>
      )}

      <form className="card" onSubmit={submit} aria-labelledby={`${uid}-h`}>
        <h2 id={`${uid}-h`}>Your request</h2>
        {d.items.length === 0 ? (
          <p className="empty">No parts yet. Search a vendor above, paste a link, or add an item from another store.</p>
        ) : (
          <div className="table-wrap">
            <table className="table pu-table">
              <thead>
                <tr>
                  <th scope="col">Part</th>
                  <th scope="col">Store</th>
                  <th scope="col" className="num">
                    Each
                  </th>
                  <th scope="col" className="num">
                    Qty
                  </th>
                  <th scope="col" className="num">
                    Total
                  </th>
                  <th scope="col">
                    <span className="sr-only">Remove</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.items.map((i, k) => (
                  <tr key={k}>
                    <td data-label="Part">
                      <span className="pu-item-name">
                        <Thumb src={i.imageUrl} size={36} />
                        <span>
                          <ExtLink href={i.url}>{i.name}</ExtLink>
                          <span className="muted small block">{[i.variantLabel, i.sku ? `SKU ${i.sku}` : null].filter(Boolean).join(" · ")}</span>
                        </span>
                      </span>
                    </td>
                    <td data-label="Store">{itemStore(i, meta.vendors)}</td>
                    <td data-label="Each" className="num">
                      {money(i.unitPriceCents)}
                    </td>
                    <td data-label="Qty" className="num">
                      <input
                        type="number"
                        className="pu-qty"
                        min={1}
                        step={1}
                        value={i.qty}
                        aria-label={`Quantity of ${i.name}`}
                        onChange={(e) => setItem(k, { qty: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                      />
                    </td>
                    <td data-label="Total" className="num">
                      {money(i.unitPriceCents * i.qty)}
                    </td>
                    <td>
                      <button type="button" className="btn btn-xs btn-ghost danger" onClick={() => removeItem(k)} aria-label={`Remove ${i.name}`}>
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={4} className="num">
                    Estimated total
                  </th>
                  <td className="num pu-money">{money(total)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <p className="hint">Prices are estimates. Admins see the current price and stock when they approve; shipping and tax are added when the order is placed.</p>

        <div className="grid-2 pu-reqfields">
          <div className="field">
            <label htmlFor={`${uid}-title`}>Title (optional)</label>
            <input id={`${uid}-title`} type="text" maxLength={120} value={d.title} placeholder="e.g. Swerve spares" onChange={(e) => setD({ ...d, title: e.target.value })} />
          </div>
          <TagPicker
            tags={meta.tags}
            value={{ tagIds: d.tagIds, newTags: d.newTags }}
            onChange={(v) => setD({ ...d, ...v })}
            hint="What it's for, e.g. Drivetrain or Outreach. Type a new one if nothing fits."
          />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-reason`}>What is it for?</label>
          <textarea id={`${uid}-reason`} rows={3} maxLength={2000} value={d.reason} onChange={(e) => setD({ ...d, reason: e.target.value })} />
        </div>
        <div className="grid-2">
          <div className="field">
            <label htmlFor={`${uid}-needed`}>Needed by (optional)</label>
            <input id={`${uid}-needed`} type="date" value={d.neededBy} onChange={(e) => setD({ ...d, neededBy: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`${uid}-prio`}>Priority</label>
            <select id={`${uid}-prio`} value={d.priority} onChange={(e) => setD({ ...d, priority: e.target.value as RequestDraft["priority"] })}>
              <option value="normal">Normal</option>
              <option value="urgent">Urgent</option>
            </select>
          </div>
        </div>
        {problem && <ErrorBox message={problem} />}
        <div className="btn-row">
          <button type="submit" className="btn btn-primary" disabled={busy || !d.items.length}>
            {busy ? "Sending…" : submitLabel}
          </button>
          {onCancel && (
            <button type="button" className="btn" onClick={onCancel}>
              Cancel
            </button>
          )}
          {persist && !draftIsEmpty(d) && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                if (confirm("Clear this request and start over?")) setD({ title: "", reason: "", tagIds: [], newTags: [], neededBy: "", priority: "normal", items: [] });
              }}
            >
              Start over
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

// ---------- finding parts ----------

function PartFinder({ meta, onAdd }: { meta: PurchasesMeta; onAdd: (i: NewItem) => void }) {
  const uid = useId();
  const [vendor, setVendor] = useState<string>(meta.vendors[0]?.key ?? OTHER);
  const [product, setProduct] = useState<{ p: ProductDto; source: "vendor" | "link" } | null>(null);
  const [manual, setManual] = useState<ManualPrefill | null>(null);
  const [link, setLink] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkProblem, setLinkProblem] = useState<string | null>(null);
  /** Search text carried over when a SKU prefix switched the store ("WCP-2114" typed under AndyMark). */
  const [carried, setCarried] = useState<{ q: string; from: string } | null>(null);
  const v = meta.vendors.find((x) => x.key === vendor);

  const lookupLink = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = link.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      setLinkProblem("Paste a full link starting with https://");
      return;
    }
    setLinkBusy(true);
    setLinkProblem(null);
    try {
      const r = await api<LookupResponse>(`${API}/lookup?url=${encodeURIComponent(url)}`);
      if (r.kind === "product") {
        setProduct({ p: r.product, source: "link" });
        setManual(null);
        if (meta.vendors.some((x) => x.key === r.product.vendorKey)) setVendor(r.product.vendorKey);
      } else {
        setProduct(null);
        setVendor(OTHER);
        setManual({
          store: r.vendorName,
          url: r.url,
          name: r.name ?? "",
          price: centsToInput(r.priceCents),
          note: r.note,
          vendorKey: meta.vendors.some((x) => x.key === r.vendorKey) ? r.vendorKey : undefined,
        });
      }
      setLink("");
    } catch (err) {
      setLinkProblem(errorMessage(err));
    } finally {
      setLinkBusy(false);
    }
  };

  return (
    <section className="card" aria-labelledby={`${uid}-h`}>
      <h2 id={`${uid}-h`}>Find a part</h2>
      <div className="pu-finder-top">
        <div className="field">
          <label htmlFor={`${uid}-vendor`}>Store</label>
          <select
            id={`${uid}-vendor`}
            value={vendor}
            onChange={(e) => {
              setVendor(e.target.value);
              setCarried(null);
              setProduct(null);
              if (e.target.value !== OTHER) setManual(null);
            }}
          >
            {meta.vendors.map((x) => (
              <option key={x.key} value={x.key}>
                {x.name}
                {x.available ? "" : " (not answering: saved results)"}
              </option>
            ))}
            <option value={OTHER}>Other store (Amazon, Home Depot…)</option>
          </select>
        </div>
        <form className="field pu-link-form" onSubmit={lookupLink}>
          <label htmlFor={`${uid}-link`}>…or paste a product link</label>
          <span className="input-row">
            <input id={`${uid}-link`} type="text" inputMode="url" placeholder="https://wcproducts.com/products/…" value={link} onChange={(e) => setLink(e.target.value)} />
            <button type="submit" className="btn btn-small" disabled={linkBusy || !link.trim()}>
              {linkBusy ? "Looking…" : "Look up"}
            </button>
          </span>
        </form>
      </div>
      {linkProblem && <ErrorBox message={linkProblem} />}

      {product ? (
        <ProductPanel product={product.p} source={product.source} onAdd={(i) => onAdd(i)} onClose={() => setProduct(null)} />
      ) : vendor === OTHER ? (
        <OtherStoreForm key={manual ? `${manual.url}|${manual.name}` : "blank"} stores={meta.otherStores} prefill={manual} onAdd={onAdd} />
      ) : v ? (
        <VendorSearch
          key={v.key}
          vendorKey={v.key}
          vendorName={v.name}
          available={v.available}
          vendors={meta.vendors}
          initialQuery={carried?.q ?? ""}
          switchedFrom={carried?.from ?? null}
          onSkuVendor={(key, q) => {
            setCarried({ q, from: v.name });
            setVendor(key);
          }}
          onPick={(p) => setProduct({ p, source: "vendor" })}
        />
      ) : null}
    </section>
  );
}

function VendorSearch({
  vendorKey,
  vendorName,
  available,
  vendors,
  initialQuery,
  switchedFrom,
  onSkuVendor,
  onPick,
}: {
  vendorKey: string;
  vendorName: string;
  available: boolean;
  vendors: PurchasesMeta["vendors"];
  initialQuery: string;
  switchedFrom: string | null;
  onSkuVendor: (vendorKey: string, query: string) => void;
  onPick: (p: ProductDto) => void;
}) {
  const uid = useId();
  const [q, setQ] = useState(initialQuery);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // After a SKU switched the store, keep typing where they were.
  useEffect(() => {
    if (switchedFrom) inputRef.current?.focus();
  }, [switchedFrom]);
  const onType = (text: string) => {
    const other = vendorForSku(text, vendors);
    if (other && other !== vendorKey) onSkuVendor(other, text);
    else setQ(text);
  };
  const [res, setRes] = useState<SearchResponse | null>(null);
  const [searching, setSearching] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const ctl = useRef<AbortController | null>(null);

  useEffect(() => {
    const query = q.trim();
    ctl.current?.abort();
    if (query.length < MIN_QUERY) {
      setRes(null);
      setSearching(false);
      return;
    }
    const c = new AbortController();
    ctl.current = c;
    const t = window.setTimeout(async () => {
      setSearching(true);
      setProblem(null);
      try {
        const r = await api<SearchResponse>(`${API}/search?vendor=${encodeURIComponent(vendorKey)}&q=${encodeURIComponent(query)}`, { signal: c.signal });
        if (!c.signal.aborted) setRes(r);
      } catch (err) {
        if (!c.signal.aborted) setProblem(errorMessage(err));
      } finally {
        if (!c.signal.aborted) setSearching(false);
      }
    }, 400);
    return () => {
      window.clearTimeout(t);
      c.abort();
    };
  }, [q, vendorKey]);

  const open = async (hit: SearchHit) => {
    if (hit.product) {
      onPick(hit.product);
      return;
    }
    if (!hit.handle) {
      setProblem("This result can't be opened. Paste its link instead.");
      return;
    }
    const key = hit.handle;
    setOpening(key);
    setProblem(null);
    try {
      const r = await api<LookupResponse>(`${API}/lookup?vendor=${encodeURIComponent(vendorKey)}&handle=${encodeURIComponent(hit.handle)}`);
      if (r.kind === "product") onPick(r.product);
      else setProblem(r.note || "Couldn't read that product. Paste its link or add it as another store.");
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setOpening(null);
    }
  };

  return (
    <div className="pu-search">
      {!available && <p className="alert alert-warn">{vendorName} isn't answering right now, so results come from what we saw earlier and may be out of date.</p>}
      <div className="field">
        <label htmlFor={`${uid}-q`}>Search {vendorName}</label>
        <input id={`${uid}-q`} type="search" autoComplete="off" placeholder="Part name or SKU, e.g. Kraken X60" value={q} ref={inputRef} onChange={(e) => onType(e.target.value)} />
        {switchedFrom && <p className="hint">Switched from {switchedFrom} to {vendorName} because of the SKU.</p>}
        <p className="hint" aria-live="polite">
          {searching ? "Searching…" : q.trim().length > 0 && q.trim().length < MIN_QUERY ? `Type at least ${MIN_QUERY} letters.` : res ? `${res.results.length} results` : ""}
        </p>
      </div>
      {problem && <ErrorBox message={problem} />}
      {res && (res.stale || res.note) && <p className="alert alert-warn">{res.note ?? "These results are from a while ago; prices and stock may have changed."}</p>}
      {res && res.results.length === 0 && !searching && <p className="muted">Nothing found at {vendorName}. Try a SKU, a shorter word, or paste the product link.</p>}
      {res && res.results.length > 0 && (
        <ul className="pu-results">
          {res.results.map((h, k) => (
            <li key={`${h.handle ?? h.sku ?? k}`}>
              <button type="button" className="pu-result" onClick={() => open(h)} disabled={opening !== null}>
                <Thumb src={h.imageUrl} size={56} />
                <span className="pu-result-main">
                  <span className="pu-result-name">{h.name}</span>
                  <span className="muted small block">{h.sku ? `SKU ${h.sku}` : ""}</span>
                  <span className="badges">
                    <StockBadge inStock={h.inStock} />
                    {opening === h.handle && <Badge tone="info">Opening…</Badge>}
                  </span>
                </span>
                <span className="pu-money">
                  {h.priceCents === null ? "—" : h.priceMaxCents && h.priceMaxCents !== h.priceCents ? `${money(h.priceCents)}–${money(h.priceMaxCents)}` : money(h.priceCents)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ProductPanel({ product: p, source, onAdd, onClose }: { product: ProductDto; source: "vendor" | "link"; onAdd: (i: NewItem) => void; onClose: () => void }) {
  const uid = useId();
  const firstAvail = Math.max(
    0,
    p.variants.findIndex((x) => x.inStock !== false),
  );
  const [sel, setSel] = useState(firstAvail);
  const [qty, setQty] = useState("1");
  const [notes, setNotes] = useState("");
  const variant: VariantDto | undefined = p.variants[sel];
  const n = Math.floor(Number(qty));
  const qtyOk = Number.isInteger(n) && n >= 1 && n <= 9999;
  const many = p.variants.length > 1;

  const add = () => {
    if (!qtyOk) return;
    onAdd({
      vendorKey: p.vendorKey,
      source,
      handle: p.handle,
      variantId: variant?.variantId ?? null,
      sku: variant?.sku ?? null,
      name: p.name,
      variantLabel: variant?.label ?? null,
      url: p.url,
      imageUrl: p.imageUrl,
      unitPriceCents: variant?.priceCents ?? 0,
      qty: n,
      notes: notes.trim() || null,
    });
    setQty("1");
    setNotes("");
  };

  return (
    <div className="pu-product" aria-labelledby={`${uid}-h`}>
      <div className="pu-product-head">
        <Thumb src={p.imageUrl} size={88} />
        <div>
          <h3 id={`${uid}-h`} className="pu-product-name">
            <ExtLink href={p.url}>{p.name}</ExtLink>
          </h3>
          <p className="muted small">
            {p.vendorName} · prices read {relative(p.fetchedAt)}
          </p>
          <HistoryLink url={p.historyUrl} />
        </div>
        <button type="button" className="btn btn-small btn-ghost pu-product-close" onClick={onClose}>
          Back to search
        </button>
      </div>
      {p.stale && <p className="alert alert-warn">{p.vendorName} couldn't be asked just now, so this price and stock are from earlier.</p>}
      {p.variants.length === 0 ? (
        <p className="muted">No variants listed. Add it as an "Other store" item instead.</p>
      ) : (
        <div className="table-wrap">
          <table className="table pu-table">
            <caption className="sr-only">Variants of {p.name}</caption>
            <thead>
              <tr>
                {many && (
                  <th scope="col">
                    <span className="sr-only">Choose</span>
                  </th>
                )}
                <th scope="col">Option</th>
                <th scope="col">SKU</th>
                <th scope="col" className="num">
                  Price
                </th>
                <th scope="col">Stock</th>
              </tr>
            </thead>
            <tbody>
              {p.variants.map((x, k) => (
                <tr key={x.variantId ?? x.sku ?? k} className={k === sel ? "pu-row-selected" : undefined} onClick={() => setSel(k)}>
                  {many && (
                    <td>
                      <input type="radio" name={`${uid}-v`} checked={k === sel} onChange={() => setSel(k)} aria-label={x.label ?? x.sku ?? `Option ${k + 1}`} />
                    </td>
                  )}
                  <td data-label="Option">{x.label ?? <span className="muted">Standard</span>}</td>
                  <td data-label="SKU" className="mono">
                    {x.sku ?? "—"}
                  </td>
                  <td data-label="Price" className="num">
                    {money(x.priceCents)}
                  </td>
                  <td data-label="Stock">
                    <StockBadge inStock={x.inStock} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {variant && (
        <div className="pu-add-row">
          <div className="field">
            <label htmlFor={`${uid}-qty`}>Quantity</label>
            <input id={`${uid}-qty`} type="number" className="pu-qty" min={1} step={1} value={qty} onChange={(e) => setQty(e.target.value)} />
          </div>
          <div className="field pu-grow">
            <label htmlFor={`${uid}-notes`}>Note for this item (optional)</label>
            <input id={`${uid}-notes`} type="text" maxLength={300} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
          <button type="button" className="btn btn-primary" onClick={add} disabled={!qtyOk}>
            Add {qtyOk ? `${n} · ${money((variant.priceCents ?? 0) * n)}` : ""}
          </button>
        </div>
      )}
      {variant?.inStock === false && <p className="small tr-warn-text">This option is out of stock. You can still ask for it; admins will see the flag.</p>}
      {variant && variant.priceCents === null && <p className="small muted">No price listed; it's added at $0.00 and the admin fills it in.</p>}
    </div>
  );
}

function OtherStoreForm({ stores, prefill, onAdd }: { stores: string[]; prefill: ManualPrefill | null; onAdd: (i: NewItem) => void }) {
  const uid = useId();
  const [store, setStore] = useState(prefill?.store ?? "");
  const [url, setUrl] = useState(prefill?.url ?? "");
  const [name, setName] = useState(prefill?.name ?? "");
  const [price, setPrice] = useState(prefill?.price ?? "");
  const [qty, setQty] = useState("1");
  const [notes, setNotes] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const cents = parseDollars(price);
    const n = Math.floor(Number(qty));
    if (!store.trim()) return setProblem("Which store?");
    if (!name.trim()) return setProblem("What's the item called?");
    if (cents === null) return setProblem("Enter the price in dollars, e.g. 12.99.");
    if (!Number.isInteger(n) || n < 1) return setProblem("Quantity must be 1 or more.");
    if (url.trim() && !/^https?:\/\//i.test(url.trim())) return setProblem("The link should start with https://");
    setProblem(null);
    onAdd({
      ...(prefill?.vendorKey ? { vendorKey: prefill.vendorKey } : { vendorKey: OTHER, storeName: store.trim() }),
      source: prefill ? "link" : "manual",
      name: name.trim(),
      url: url.trim() || null,
      unitPriceCents: cents,
      qty: n,
      notes: notes.trim() || null,
    });
    setName("");
    setUrl("");
    setPrice("");
    setQty("1");
    setNotes("");
  };

  return (
    <form className="pu-other" onSubmit={add} aria-label="Item from another store">
      {prefill?.note && <p className="alert alert-warn">{prefill.note}</p>}
      <div className="grid-2">
        <div className="field">
          <label htmlFor={`${uid}-store`}>Store</label>
          <input id={`${uid}-store`} type="text" list={`${uid}-stores`} value={store} placeholder="Amazon" onChange={(e) => setStore(e.target.value)} />
          <datalist id={`${uid}-stores`}>
            {stores.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </div>
        <div className="field">
          <label htmlFor={`${uid}-url`}>Link</label>
          <input id={`${uid}-url`} type="text" inputMode="url" value={url} placeholder="https://…" onChange={(e) => setUrl(e.target.value)} />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-name`}>Item name</label>
        <input id={`${uid}-name`} type="text" maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="pu-add-row">
        <div className="field">
          <label htmlFor={`${uid}-price`}>Price each ($)</label>
          <input id={`${uid}-price`} type="text" inputMode="decimal" className="pu-price" value={price} placeholder="0.00" onChange={(e) => setPrice(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-qty`}>Quantity</label>
          <input id={`${uid}-qty`} type="number" className="pu-qty" min={1} step={1} value={qty} onChange={(e) => setQty(e.target.value)} />
        </div>
        <div className="field pu-grow">
          <label htmlFor={`${uid}-notes`}>Note (optional)</label>
          <input id={`${uid}-notes`} type="text" maxLength={300} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        <button type="submit" className="btn btn-primary">
          Add item
        </button>
      </div>
      {problem && <ErrorBox message={problem} />}
    </form>
  );
}

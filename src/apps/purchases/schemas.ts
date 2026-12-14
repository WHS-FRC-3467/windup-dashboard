/**
 * Windup Purchases input schemas (zod), shared by the dashboard API (./api.ts) and the Claude
 * connector tools (./mcp.ts) so both check input the same way. The .describe() texts become the
 * connector's JSON Schema descriptions, so they are written for a model reading them.
 */
import { z } from "zod";

export const Cents = z.number().int().min(0).max(100_000_000).describe("Integer cents (e.g. $12.34 = 1234).");
export const OptCents = Cents.nullable().optional();
export const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD").describe("A date, YYYY-MM-DD.");
export const OptText = (n: number) => z.string().max(n).nullable().optional();

export const ItemZ = z.object({
  vendorKey: z.string().max(40).optional(),
  storeName: z.string().max(60).optional(),
  source: z.enum(["vendor", "link", "manual"]),
  handle: OptText(200),
  variantId: OptText(40),
  sku: OptText(80),
  name: z.string().min(1).max(200),
  variantLabel: OptText(120),
  url: OptText(1000),
  imageUrl: OptText(1000),
  unitPriceCents: Cents,
  qty: z.number().int().min(1).max(10_000),
  notes: OptText(500),
});

export const TagsZ = {
  tagIds: z.array(z.number().int()).max(20).optional().describe("Ids of existing Purchases tags."),
  newTags: z.array(z.string().max(60)).max(10).optional().describe("Tag names; an existing tag with the same name (any case) is reused."),
};

export const RequestZ = z.object({
  title: OptText(120),
  reason: OptText(2000),
  ...TagsZ,
  neededBy: DateStr.nullable().optional(),
  priority: z.enum(["normal", "urgent"]).optional(),
  items: z.array(ItemZ).min(1).max(50),
});

export const DecideZ = z.object({ decision: z.enum(["approve", "deny"]), note: OptText(500), qty: z.number().int().min(1).max(10_000).optional() });

/** "Approve all" on a request: optionally the quantities edited on the page, per pending item. */
export const DecideAllZ = z.object({
  decision: z.enum(["approve", "deny"]),
  note: OptText(500),
  items: z
    .array(z.object({ id: z.string().min(1).max(40), qty: z.number().int().min(1).max(10_000) }))
    .max(50)
    .optional(),
  /** Ids of the pending items the admin was shown: the decision is refused if they changed since. */
  seen: z.array(z.string().min(1).max(40)).max(200).optional(),
});

export const AccountZ = z
  .string()
  .max(40)
  .nullable()
  .optional()
  .describe("Financial account paying for it: one of the account names from purchases_list_vendors (e.g. \"WHS\"). Leave it out unless the email or the person says which; never guess. A mentor sets it later.");

/** Most quantity an order line may have (matches recorded orders and receiving). */
export const MAX_LINE_QTY = 100_000;

export const QtyChangeZ = z.object({ id: z.string().min(1).max(40), qty: z.number().int().min(1).max(MAX_LINE_QTY) });
export const QtyChangesZ = z.array(QtyChangeZ).min(1).max(200);

export const PlaceZ = z.object({
  vendorOrderNo: OptText(80).describe("The vendor's order number, as printed on the confirmation."),
  placedAt: z.number().int().positive().optional(),
  subtotalCents: OptCents.describe("Items subtotal in integer cents. Leave out to use the cart's estimate."),
  shippingCents: OptCents.describe("Shipping in integer cents."),
  taxCents: OptCents.describe("Tax in integer cents."),
  totalCents: OptCents.describe("Order total in integer cents. Leave out to add subtotal + shipping + tax."),
  notes: OptText(2000).describe("Short note for mentors (optional)."),
  account: AccountZ,
  items: QtyChangesZ.optional(),
});

/** The dashboard's "Mark ordered": PlaceZ plus the in-cart items the admin was shown (see placeOrder). */
export const PlaceCartZ = PlaceZ.extend({ itemIds: z.array(z.string().max(60)).max(2000).optional() });

export const PastLineZ = z.object({
  sku: OptText(80).describe("Vendor part number / SKU, if shown."),
  name: z.string().min(1).max(200).describe("Part name as on the order."),
  variantLabel: OptText(120).describe("Variant, e.g. size or color (optional)."),
  url: OptText(1000).describe("Product link (optional, http/https)."),
  unitPriceCents: Cents.describe("Unit price in integer cents."),
  qty: z.number().int().min(1).max(100_000).describe("Quantity ordered."),
});

export const PastZ = z.object({
  vendorKey: z.string().max(40).optional().describe("Key of a supported vendor (see purchases_list_vendors). Leave out for any other store and give storeName."),
  storeName: z.string().max(60).optional().describe("Store name when it isn't a supported vendor, e.g. \"Amazon\"."),
  vendorOrderNo: OptText(80).describe("The vendor's order number."),
  orderedOn: DateStr.describe("Date the order was placed, YYYY-MM-DD (team's local date)."),
  requesterName: OptText(80).describe("Who the parts were for (optional)."),
  ...TagsZ,
  notes: OptText(2000).describe("Short note for mentors (optional)."),
  lines: z.array(PastLineZ).min(1).max(200).describe("Order lines."),
  subtotalCents: OptCents.describe("Items subtotal in integer cents. Leave out to add up the lines."),
  shippingCents: OptCents.describe("Shipping in integer cents."),
  taxCents: OptCents.describe("Tax in integer cents."),
  totalCents: OptCents.describe("Order total in integer cents. Leave out to add subtotal + shipping + tax."),
  account: AccountZ,
  received: z.boolean().describe("True only if the parts have already arrived; usually false for a new order confirmation."),
  receivedOn: DateStr.nullable().optional().describe("Date received, YYYY-MM-DD (only when received is true)."),
  trackingNumbers: z.array(z.string().max(60)).max(20).optional().describe("Tracking numbers, if the email has them (ignored when received is true)."),
});

export const ReimbZ = z.object({ store: z.string().min(1).max(60), purchasedOn: DateStr, amountCents: Cents, description: z.string().min(1).max(2000), ...TagsZ });

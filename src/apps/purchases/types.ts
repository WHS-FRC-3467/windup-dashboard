/**
 * Windup Purchases: API contract shared by the Worker (src/apps/purchases/api.ts) and the
 * dashboard (dashboard/src/apps/purchases). Money is integer cents; times are ms since epoch.
 * See docs/PURCHASES_PLAN.md.
 *
 * Endpoints, all under /api/purchases. "member" = anyone signed in (mentor via Google on the
 * access list, or student via Slack); "staff" = mentors and admins; "admin" = admins.
 *
 *   member  GET    /meta                         -> PurchasesMeta
 *   member  GET    /search?vendor=&q=            -> SearchResponse
 *   member  GET    /lookup?url=  | ?vendor=&handle=   -> LookupResponse
 *   member  POST   /tags            {name}       -> TagDto           (creates or returns existing)
 *   member  POST   /requests        NewRequest   -> RequestDto
 *   member  GET    /my/requests                  -> RequestDto[]
 *   member  GET    /requests/:id                 -> RequestDto       (own, or staff)
 *   member  PUT    /requests/:id    NewRequest   -> RequestDto       (own, only while every item is pending)
 *   member  POST   /requests/:id/withdraw        -> RequestDto       (own; withdraws pending items)
 *   member  GET    /my/reimbursements            -> ReimbursementDto[]
 *   member  POST   /reimbursements  NewReimbursement -> ReimbursementDto
 *   member  POST   /reimbursements/:id/receipt   multipart "file"  -> ReimbursementDto (own or admin)
 *   staff   GET    /requests?status=pending|open|all  -> RequestDto[]
 *   staff   GET    /board                        -> BoardItem[]
 *   staff   GET    /orders?view=carts|open|history|review   -> OrderDto[]   (review: imports waiting for a check)
 *   staff   GET    /orders/:id                   -> OrderDto
 *   staff   GET    /orders/:id/export.csv        -> text/csv
 *   staff   GET    /spending                     -> SpendingDto
 *   staff   GET    /spending/accounts/:key       -> AccountSpendingDto (a By account row's orders and reimbursements; key from SpendingDto.byAccount)
 *   staff   GET    /spending.csv                 -> text/csv (every order line + reimbursement this season)
 *   staff   GET    /reimbursements               -> ReimbursementDto[]
 *   admin   POST   /requests/:id/decide  {decision, note?}            -> RequestDto (all pending items)
 *   admin   POST   /items/:id/decide     {decision, note?, qty?}      -> RequestDto
 *   admin   POST   /items/:id/unapprove                               -> RequestDto (in_cart -> pending)
 *   admin   POST   /items/:id/cancel     {note?}                      -> RequestDto (a placed order's line: its estimate comes off the order's subtotal/total)
 *   admin   POST   /items/:id/recheck                                 -> RequestDto (fresh price/stock)
 *   admin   POST   /orders/:id/recheck                                -> OrderDto   (every item in a cart)
 *   admin   POST   /orders/:id/place     PlaceOrder (+ itemIds)       -> OrderDto   (409 if the cart no longer holds exactly itemIds)
 *   admin   PATCH  /orders/:id           Partial<PlaceOrder>          -> OrderDto   (edit actuals/notes; amounts refused on a cart; total = subtotal + shipping + tax unless given)
 *   admin   POST   /orders/:id/unplace                                -> OrderDto   ("Undo Mark ordered": back to the vendor's open cart, which is returned)
 *   admin   PATCH  /orders/:id/quantities {items: QtyChange[]}       -> OrderDto   (what was really ordered)
 *   admin   DELETE /orders/:id                                        -> {ok}       (past orders only)
 *   admin   POST   /orders/:id/review                                 -> OrderDto   ("Looks right": clears needsReview)
 *   admin   POST   /orders/past          PastOrderInput               -> OrderDto
 *   admin   POST   /orders/:id/shipments {tracking_no, carrier?}      -> OrderDto
 *   admin   PATCH  /shipments/:id        {status?, carrier?, tracking_no?, eta?}  -> OrderDto
 *   admin   DELETE /shipments/:id                                     -> OrderDto
 *   admin   POST   /shipments/:id/refresh                             -> OrderDto   (17TRACK now)
 *   admin   POST   /orders/:id/receive   {items?: [{id, qty}], all?: true}  -> OrderDto
 *   admin   POST   /orders/:id/files     multipart "file"             -> OrderDto
 *   admin   POST   /reimbursements/:id/decide {decision, note?}       -> ReimbursementDto
 *   admin   POST   /reimbursements/:id/paid   {paid_on, paid_ref?, account} -> ReimbursementDto
 *   admin   PATCH  /requests/:id/tags {tagIds?, newTags?}          -> RequestDto (replace tags; any status)
 *   admin   PATCH  /orders/:id/details {requesterName?, tagIds?, newTags?} -> OrderDto (recorded/imported orders only)
 *   admin   PATCH  /tags/:id     {name?, color?, hidden?}             -> TagDto
 *   admin   POST   /tags/:id/merge {into: number}                     -> {ok}
 *
 * Treasurer tab (./treasurer.ts; docs/PURCHASES_PLAN.md §12):
 *   staff   GET    /treasurer/month-end?month=YYYY-MM           -> MonthEndDto
 *   staff   GET    /treasurer/month-end.csv?month=&layout=lines|summary -> text/csv
 *   staff   GET    /treasurer/categories                        -> CategoriesDto
 *   admin   PATCH  /treasurer/tags/:id/category   {category}    -> CategoriesDto (null = the default)
 *   admin   PATCH  /treasurer/orders/:id/category {category}    -> {ok}          (null = from its tags)
 *   admin   PATCH  /treasurer/reimbursements/:id/category {category} -> {ok}
 *   staff   GET    /treasurer/boosters                          -> BoostersDto
 *   admin   POST   /treasurer/boosters        BoosterRequestInput -> BoosterRequestDto
 *   admin   PATCH  /treasurer/boosters/:id    Partial<BoosterRequestInput> -> BoosterRequestDto (a changed amount or title clears both sign-offs)
 *   staff   POST   /treasurer/boosters/:id/sign   {office, undo?} -> BoosterRequestDto (only a signer for that office; see BoostersDto.canSign)
 *   admin   POST   /treasurer/boosters/:id/board  {vote, on?, note?} -> BoosterRequestDto (vote null clears it)
 *   admin   POST   /treasurer/boosters/:id/deny   {denied, note?} -> BoosterRequestDto
 *   admin   PATCH  /treasurer/boosters/:id/link   {orderId?, reimbursementId?} -> BoosterRequestDto
 *   admin   DELETE /treasurer/boosters/:id                       -> {ok}
 *   staff   GET    /treasurer/pos                               -> SchoolPoDto[]
 *   admin   POST   /treasurer/pos             SchoolPoInput     -> SchoolPoDto
 *   admin   PATCH  /treasurer/pos/:id         Partial<SchoolPoInput> -> SchoolPoDto
 *   admin   DELETE /treasurer/pos/:id                           -> {ok}
 *
 * Errors: {error, message} with 400/401/403/404/409.
 *
 * Claude connector tools (purchases_*, ./mcp.ts) call the same functions as these routes.
 */

export type VendorPlatform = "shopify" | "rev" | "other";

export interface VendorInfo {
  /** 'wcp', 'andymark', 'rev', ... */
  key: string;
  name: string;
  platform: VendorPlatform;
  /** Store home page. */
  url: string;
  /** VendorDiff slug, for "price & stock history" links. */
  vendordiffSlug: string;
  /** SKU prefixes only this vendor uses, e.g. ["wcp-"]; typing one in search switches to this store. */
  skuPrefixes: string[];
  /** False while this vendor's circuit breaker is open (search serves cached results). */
  available: boolean;
}

export interface TagDto {
  id: number;
  name: string;
  /** CSS color, e.g. "#4f9dff"; null = default. */
  color: string | null;
  hidden: boolean;
}

export interface PurchasesMeta {
  vendors: VendorInfo[];
  tags: TagDto[];
  otherStores: string[];
  /** Financial accounts an order can be paid from (purchases.accounts). Staff only; empty for students. */
  accounts: string[];
  /** The signed-in person. */
  me: { kind: "staff" | "student"; id: string; name: string | null; role: "admin" | "mentor" | "student" };
  canApprove: boolean;
  /** May add tracking numbers and refresh tracking (admins and mentors). */
  canTrack: boolean;
  /** Staff only (mentors); never students. */
  canSeeSpending: boolean;
  /** purchases.drive_folder_id is set. */
  receiptsEnabled: boolean;
  /** SEVENTEENTRACK_API_KEY is set. */
  trackingAuto: boolean;
  /** Present for staff only. */
  budget?: { seasonTotalCents: number; seasonStart: string; seasonLabel: string; seasonFrom: number; seasonTo: number };
}

export interface VariantDto {
  /** Shopify numeric variant id (string), when known. */
  variantId: string | null;
  sku: string | null;
  /** "Default Title" is reported as null. */
  label: string | null;
  priceCents: number | null;
  inStock: boolean | null;
}

/** A product as read from the vendor. */
export interface ProductDto {
  vendorKey: string;
  vendorName: string;
  handle: string | null;
  name: string;
  url: string | null;
  imageUrl: string | null;
  variants: VariantDto[];
  /** VendorDiff history link, when the vendor is tracked there. */
  historyUrl: string | null;
  /** When the data was read from the vendor. */
  fetchedAt: number;
  /** True when served from an older cache because the vendor couldn't be asked. */
  stale: boolean;
}

export interface SearchHit {
  vendorKey: string;
  handle: string | null;
  name: string;
  url: string | null;
  imageUrl: string | null;
  sku: string | null;
  /** Lowest price across variants. */
  priceCents: number | null;
  priceMaxCents: number | null;
  inStock: boolean | null;
  /** For REV (feed rows are single variants) the full product is already known. */
  product?: ProductDto;
}

export interface SearchResponse {
  results: SearchHit[];
  /** Results came from cache older than an hour (vendor busy or down). */
  stale: boolean;
  /** Human note, e.g. "WCP isn't answering right now; showing results from 2 h ago." */
  note: string | null;
}

/** /lookup: a product from a link, or what we could tell about an unsupported link. */
export type LookupResponse =
  | { kind: "product"; product: ProductDto }
  | { kind: "manual"; vendorKey: string; vendorName: string; url: string; name: string | null; priceCents: number | null; imageUrl: string | null; note: string };

export type ItemStatus = "pending" | "in_cart" | "ordered" | "received" | "denied" | "withdrawn" | "cancelled";
export type RequestStatus = "pending" | "partly_approved" | "approved" | "denied" | "ordered" | "received" | "withdrawn" | "mixed";
export type ShipmentStatus = "unknown" | "info_received" | "in_transit" | "out_for_delivery" | "delivered" | "exception" | "expired";
export type OrderStatus = "cart" | "ordered" | "received" | "cancelled";

export interface NewItem {
  /** Supported vendor key, or omitted/"other" for another store. */
  vendorKey?: string;
  /** Store name for other stores ("Amazon"). Required when vendorKey is not a supported vendor. */
  storeName?: string;
  source: "vendor" | "link" | "manual";
  handle?: string | null;
  variantId?: string | null;
  sku?: string | null;
  name: string;
  variantLabel?: string | null;
  url?: string | null;
  imageUrl?: string | null;
  /** Estimated unit price (dollars * 100). The server re-reads vendor prices when it can. */
  unitPriceCents: number;
  qty: number;
  notes?: string | null;
}

export interface NewRequest {
  title?: string | null;
  reason?: string | null;
  /** Existing tag ids... */
  tagIds?: number[];
  /** ...and/or new tag names (created on the fly; duplicates fold into existing tags). */
  newTags?: string[];
  neededBy?: string | null; // YYYY-MM-DD
  priority?: "normal" | "urgent";
  items: NewItem[];
}

export interface ShipmentDto {
  id: string;
  carrier: string | null;
  trackingNo: string;
  /** Carrier tracking page. */
  trackingUrl: string | null;
  status: ShipmentStatus;
  statusSource: "manual" | "17track";
  lastEvent: string | null;
  lastLocation: string | null;
  eta: string | null;
  deliveredAt: number | null;
  checkedAt: number | null;
  /** Automatic tracking keeps failing on this number (null when healthy). Staff pages only. */
  trackingProblem: TrackingProblem | null;
}

/** Consecutive failed 17TRACK lookups of one shipment (#41). */
export interface TrackingProblem {
  /** "rejected": 17TRACK turned the number down; "error": it gave no usable answer (network, 5xx…). */
  kind: "rejected" | "error";
  /** 17TRACK's reason or the error, if any. */
  reason: string | null;
  failures: number;
  /** The cron gave up; only Refresh tracking (or editing the number or carrier) tries again. */
  stopped: boolean;
  /** When the cron tries again (null when stopped). */
  retryAt: number | null;
}

export interface ItemDto {
  id: string;
  requestId: string;
  vendorKey: string;
  vendorName: string;
  source: "vendor" | "link" | "manual";
  handle: string | null;
  variantId: string | null;
  sku: string | null;
  name: string;
  variantLabel: string | null;
  url: string | null;
  imageUrl: string | null;
  unitPriceCents: number;
  /** How many are (or will be) ordered. */
  qty: number;
  /** How many were asked for, when an admin changed qty since (approval or the real order); null = same as qty. */
  requestedQty: number | null;
  lineCents: number;
  inStockAtRequest: boolean | null;
  inStockNow: boolean | null;
  priceNowCents: number | null;
  checkedAt: number | null;
  /** Out of stock now, or price changed since the request. */
  flags: Array<"out_of_stock" | "price_changed">;
  notes: string | null;
  status: ItemStatus;
  decidedBy: string | null;
  decidedAt: number | null;
  decisionNote: string | null;
  orderId: string | null;
  orderStatus: OrderStatus | null;
  /** Best shipment status of the item's order, for students' "where is my part". */
  shipping: ShipmentStatus | null;
  receivedQty: number;
  receivedAt: number | null;
  historyUrl: string | null;
}

export interface RequestDto {
  id: string;
  requester: { kind: "slack" | "google"; id: string; name: string | null };
  title: string | null;
  reason: string | null;
  tags: TagDto[];
  neededBy: string | null;
  priority: "normal" | "urgent";
  source: "dashboard" | "slack" | "past_order";
  status: RequestStatus;
  items: ItemDto[];
  estimatedCents: number;
  createdAt: number;
  updatedAt: number;
  /** The viewer may edit/withdraw it (own request, every item still pending). */
  editable: boolean;
}

export interface FileDto {
  id: string;
  driveFileId: string;
  name: string;
  uploadedBy: string | null;
  at: number;
}

export interface OrderDto {
  id: string;
  vendorKey: string;
  vendorName: string;
  status: OrderStatus;
  origin: "cart" | "past_order";
  vendorOrderNo: string | null;
  placedBy: string | null;
  placedAt: number | null;
  /** Sum of item estimates. */
  estimatedCents: number;
  subtotalCents: number | null;
  shippingCents: number | null;
  taxCents: number | null;
  totalCents: number | null;
  /** Financial account that paid for it (one of purchases.accounts when picked); null = not set. */
  account: string | null;
  notes: string | null;
  receivedAt: number | null;
  /** Recorded through the Claude connector (e.g. from an email) and not yet checked by an admin. */
  needsReview: boolean;
  /** Where an imported order came from (an email's Message-ID); null otherwise. */
  sourceRef: string | null;
  items: Array<ItemDto & { requesterName: string | null; tags: TagDto[] }>;
  shipments: ShipmentDto[];
  files: FileDto[];
  /** Carts: items needing attention (out of stock / price changed). */
  flaggedCount: number;
  /** Shopify cart permalink that fills the vendor's cart; null for other vendors. */
  cartUrl: string | null;
  /** "SKU qty" lines for quick-order boxes. */
  copyList: string;
  createdAt: number;
  updatedAt: number;
}

export interface PlaceOrder {
  vendorOrderNo?: string | null;
  placedAt?: number; // default now
  subtotalCents?: number | null;
  shippingCents?: number | null;
  taxCents?: number | null;
  totalCents?: number | null;
  notes?: string | null;
  /** Financial account paying for the order: a name from PurchasesMeta.accounts. The dashboard requires it. */
  account?: string | null;
  /**
   * POST /orders/:id/place only: ids of the in-cart items the person was shown. When sent, the
   * cart is marked ordered only if those are exactly the items in it now; otherwise 409.
   */
  itemIds?: string[];
  /** Quantities actually ordered, for cart items where the real order differs (POST /place only). */
  items?: QtyChange[];
}

/** A new ordered quantity for one item of an order. */
export interface QtyChange {
  id: string;
  qty: number;
}

export interface PastOrderLine {
  sku?: string | null;
  name: string;
  variantLabel?: string | null;
  url?: string | null;
  unitPriceCents: number;
  qty: number;
}

export interface PastOrderInput {
  vendorKey?: string;
  storeName?: string;
  vendorOrderNo?: string | null;
  /** YYYY-MM-DD the order was placed. */
  orderedOn: string;
  requesterName?: string | null;
  tagIds?: number[];
  newTags?: string[];
  notes?: string | null;
  lines: PastOrderLine[];
  subtotalCents?: number | null;
  shippingCents?: number | null;
  taxCents?: number | null;
  totalCents?: number | null;
  /** Financial account that paid: a name from PurchasesMeta.accounts. The dashboard requires it. */
  account?: string | null;
  /** Received (with date) or still on the way (then tracking numbers are optional). */
  received: boolean;
  receivedOn?: string | null;
  trackingNumbers?: string[];
}

export interface BoardItem extends ItemDto {
  requesterName: string | null;
  requestTitle: string | null;
  tags: TagDto[];
  /** Kanban column. */
  column: "requested" | "in_cart" | "ordered" | "shipped" | "received";
  /** The cart or order the item is in (the Board shows one card per order); null while it awaits approval. */
  order: BoardOrder | null;
}

/** What a Board card shows about an order or cart. */
export interface BoardOrder {
  id: string;
  status: OrderStatus;
  origin: "cart" | "past_order";
  vendorOrderNo: string | null;
  placedAt: number | null;
  /** Recorded total, else the sum of item estimates. */
  totalCents: number | null;
  needsReview: boolean;
}

export interface SpendingRow {
  key: string;
  label: string;
  spentCents: number;
  committedCents: number;
  pendingCents: number;
  /** byAccount only: the part of spentCents from orders still under Needs review. */
  awaitingReviewCents?: number;
}

/** GET /spending/accounts/:key: one By account row and what makes it up this season. */
export interface AccountSpendingDto extends SpendingRow {
  /** Placed orders paid from the account; spentCents = what the order adds to the row (its actual total). */
  orders: Array<OrderDto & { spentCents: number }>;
  /** Paid reimbursements paid from the account. */
  reimbursements: Array<ReimbursementDto & { spentCents: number }>;
}

export interface SpendingDto {
  seasonLabel: string;
  seasonFrom: number;
  seasonTo: number;
  budgetCents: number;
  /** Placed orders (actual totals incl. shipping/tax) + paid reimbursements. */
  spentCents: number;
  /** Items in carts (estimates) + approved, unpaid reimbursements. */
  committedCents: number;
  /** Items awaiting approval + submitted reimbursements. */
  pendingCents: number;
  remainingCents: number;
  /**
   * The part of spentCents from placed orders still under Needs review (recorded through the
   * Claude connector or flagged as a probable duplicate). Already included in spentCents.
   */
  awaitingReviewCents: number;
  /** How many orders make up awaitingReviewCents. */
  awaitingReviewOrders: number;
  /** Per tag. A request with two tags counts toward both, so these can add up to more than the total. */
  byTag: SpendingRow[];
  byVendor: SpendingRow[];
  /**
   * Money spent per financial account (placed orders + paid reimbursements; each counts once, so
   * these add up to spentCents). Every account in Settings is listed, then "No account" if any.
   * Carts and requests have no account yet, so committed and pending are always 0 here.
   */
  byAccount: SpendingRow[];
  /** "2026-09" → spent that month. */
  byMonth: Array<{ month: string; spentCents: number }>;
}

export type ReimbursementStatus = "submitted" | "approved" | "denied" | "paid";

export interface NewReimbursement {
  store: string;
  purchasedOn: string; // YYYY-MM-DD
  amountCents: number;
  description: string;
  tagIds?: number[];
  newTags?: string[];
}

export interface ReimbursementDto {
  id: string;
  submitter: { kind: "slack" | "google"; id: string; name: string | null };
  store: string;
  purchasedOn: string;
  amountCents: number;
  description: string;
  tags: TagDto[];
  status: ReimbursementStatus;
  decidedBy: string | null;
  decidedAt: number | null;
  decisionNote: string | null;
  paidOn: string | null;
  paidRef: string | null;
  /** Financial account it was paid from; null until paid (and always null for students). */
  account: string | null;
  files: FileDto[];
  /** No receipt uploaded yet. */
  receiptNeeded: boolean;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Treasurer tab
// ---------------------------------------------------------------------------

/** The category used when nothing maps a line to one. */
export const UNCATEGORIZED = "Uncategorized";

/** GET /treasurer/categories: the report's categories and which one each tag goes under. */
export interface CategoriesDto {
  categories: string[];
  tags: Array<{
    id: number;
    name: string;
    hidden: boolean;
    /** The category this tag's spending goes under; null = none (Uncategorized). */
    category: string | null;
    /** True when `category` is the built-in default for the tag's name, not one an admin picked. */
    isDefault: boolean;
    /** An admin picked this tag's category (or picked none); Reset goes back to the default. */
    custom: boolean;
  }>;
}

/** One line of the month-end report: one order's (or reimbursement's) money in one category. */
export interface MonthEndLine {
  kind: "order" | "reimbursement";
  /** The order's or reimbursement's id. */
  ref: string;
  /** YYYY-MM-DD: when the order was placed, or the reimbursement paid. */
  date: string;
  /** Financial account (as in Settings); null = not set. */
  account: string | null;
  category: string;
  /** How the category was picked: set on the order itself, from its tags, or none. */
  categoryFrom: "order" | "tags" | "none";
  /** Vendor, or the store and who was paid back. */
  payee: string;
  description: string;
  /** Vendor order number, or the reimbursement's payment reference. */
  reference: string | null;
  cents: number;
  /** Receipts, invoices or packing slips uploaded. */
  receipts: number;
  /** Order still under Needs review. */
  needsReview: boolean;
  /** Paid from a Boosters account without an approved Booster request covering it. */
  boosterUnapproved: boolean;
}

export interface MonthEndDto {
  /** YYYY-MM */
  month: string;
  /** "December 2026" */
  label: string;
  from: number;
  to: number;
  totalCents: number;
  uncategorizedCents: number;
  noAccountCents: number;
  lines: MonthEndLine[];
  /** Accounts in Settings order (then others, then "No account"), each with its categories. */
  byAccount: Array<{ account: string; totalCents: number; categories: Array<{ category: string; cents: number }> }>;
  /** Categories in Settings order, then others, then Uncategorized; cents per account label. */
  byCategory: Array<{ category: string; totalCents: number; byAccount: Record<string, number> }>;
  /** Reimbursements submitted or approved and not yet paid (any month): what the team owes people. */
  owed: Array<{ id: string; name: string | null; store: string; purchasedOn: string; amountCents: number; status: "submitted" | "approved"; description: string }>;
  /** WHS purchase orders requested this month or still open at its end. */
  schoolPos: SchoolPoDto[];
  /** Booster requests decided or still waiting in this month. */
  boosterRequests: BoosterRequestDto[];
}

export type BoosterOffice = "president" | "treasurer";
export type BoosterStatus = "waiting" | "needs_board" | "approved" | "denied";

export interface BoosterRequestInput {
  title: string;
  description?: string | null;
  amountCents: number;
  category?: string | null;
  outsideBudget?: boolean;
}

export interface BoosterRequestDto {
  id: string;
  title: string;
  description: string | null;
  amountCents: number;
  category: string | null;
  outsideBudget: boolean;
  status: BoosterStatus;
  /** What is still missing, in words ("President", "Treasurer", "Board vote"). */
  missing: string[];
  president: { by: string; at: number } | null;
  treasurer: { by: string; at: number } | null;
  board: { vote: "approved" | "denied"; on: string | null; note: string | null } | null;
  denied: { by: string; at: number; note: string | null } | null;
  order: { id: string; vendorName: string; vendorOrderNo: string | null; status: OrderStatus; totalCents: number | null } | null;
  reimbursement: { id: string; store: string; submitterName: string | null; status: ReimbursementStatus; amountCents: number } | null;
  /** The linked order's or reimbursement's amount is above what was approved. */
  overApproved: boolean;
  createdBy: string | null;
  createdAt: number;
}

/** Money paid from a Boosters account without an approved request covering it. */
export interface BoosterGap {
  kind: "order" | "reimbursement";
  id: string;
  /** YYYY-MM-DD */
  date: string;
  payee: string;
  account: string;
  cents: number;
  /** A linked request that isn't approved yet, if any. */
  requestId: string | null;
}

export interface BoostersDto {
  /** purchases.boosters.accounts */
  accounts: string[];
  /** Which offices the signed-in person may sign for. */
  canSign: { president: boolean; treasurer: boolean };
  /** True when an office has no named signers, so any admin records it. */
  openOffices: { president: boolean; treasurer: boolean };
  requests: BoosterRequestDto[];
  /** This season's Boosters spending with no approved request. */
  gaps: BoosterGap[];
}

export type SchoolPoStatus = "requested" | "approved" | "ordered" | "received" | "paid" | "denied" | "cancelled";
export const SCHOOL_PO_STATUSES: SchoolPoStatus[] = ["requested", "approved", "ordered", "received", "paid", "denied", "cancelled"];
/** A PO in one of these is still in progress. */
export const SCHOOL_PO_OPEN: SchoolPoStatus[] = ["requested", "approved", "ordered"];

export interface SchoolPoInput {
  poNumber?: string | null;
  vendor: string;
  description: string;
  amountCents: number;
  account?: string | null;
  category?: string | null;
  status?: SchoolPoStatus;
  /** YYYY-MM-DD */
  requestedOn: string;
  /** YYYY-MM-DD of the latest status change; defaults to today when the status changes. */
  statusOn?: string | null;
  orderId?: string | null;
  notes?: string | null;
}

export interface SchoolPoDto {
  id: string;
  poNumber: string | null;
  vendor: string;
  description: string;
  amountCents: number;
  account: string | null;
  category: string | null;
  status: SchoolPoStatus;
  requestedOn: string;
  statusOn: string | null;
  order: { id: string; vendorName: string; vendorOrderNo: string | null; status: OrderStatus } | null;
  notes: string | null;
  createdBy: string | null;
  updatedAt: number;
}

/** POST /reminders/send: who the manual reminder went to, and what it listed. */
export interface ReminderSent {
  /** Names of the people messaged. */
  to: string[];
  /** Recipients left out because they have no Slack account linked. */
  notLinked: number;
  toApprove: number;
  carts: number;
}

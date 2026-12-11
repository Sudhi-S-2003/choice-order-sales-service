import { OrderStatus, SalesChannel } from '@prisma/client';

/**
 * Choice ERP Order & Sales business constants.
 */

export const PAYMENT_MODES = ['CASH', 'UPI', 'CREDIT'];
// Receivables' customer types (its CustomerType enum), which an order keeps as customerType: GET /orders?customerType= takes these
export const CUSTOMER_TYPES = ['HORECA', 'SUPERMARKET', 'RETAIL', 'WALKIN'] as const;
// The GST rates an item or a document line may carry (the owner, 18 Nov 2026): GST 2.0 (22 Sep 2025) added 40%, and 12% and
// 28% stay for the goods the business still bills at them. The same list in inventory, order-sales, procurement and
// document-scan, and in the web client (domain/schemas.ts): change them together. 3% added 2 Dec 2026 (the owner, "accept all
// these GST rates too", 0.2.0 D2-52): no item is blocked for its rate.
export const GST_RATES = [0, 3, 5, 12, 18, 28, 40];

export const DOCUMENT_SERIES = {
  ORDER: 'ORD',
} as const;

// Sister legal entities on the platform (AGENT.md §3.6)
export const COMPANIES = ['CTL', 'FS'];
export const DEFAULT_COMPANY = 'CTL';

// Invoice series each channel bills on, per company
export const SERIES_PREFIXES: Record<string, Record<SalesChannel, string>> = {
  CTL: { INSTITUTIONAL: 'CW', RETAIL: 'CR', LULU: 'CLU' },
  FS: { INSTITUTIONAL: 'FW', RETAIL: 'FR', LULU: 'FLU' },
};

export function seriesPrefixFor(companyId: string, channel: SalesChannel): string {
  return SERIES_PREFIXES[companyId][channel];
}

/**
 * Allowed lifecycle transitions. Anything not listed is rejected with ORDER_INVALID_STATE.
 */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  // DRAFT -> COMPLETED_COUNTER is only taken by the atomic walk-in counter sale
  DRAFT: ['CREDIT_HOLD', 'PRICE_HOLD', 'PENDING_INVENTORY', 'COMPLETED_COUNTER', 'CANCELLED'],
  // A hold ends at the godown when lines are left to pick, else back on its truck or in staging
  CREDIT_HOLD: ['PENDING_INVENTORY', 'RECHECK', 'VERIFIED', 'LOADING', 'PRICE_HOLD', 'DRAFT', 'CANCELLED'],
  PRICE_HOLD: ['CREDIT_HOLD', 'PENDING_INVENTORY', 'RECHECK', 'VERIFIED', 'LOADING', 'DRAFT', 'CANCELLED'],
  // DRAFT: the godown could not reserve the stock, which the blueprint refuses at submit
  PENDING_INVENTORY: ['VERIFIED', 'LOADING', 'DISCREPANCY_FLAGGED', 'CREDIT_HOLD', 'PRICE_HOLD', 'DRAFT', 'CANCELLED'],
  DISCREPANCY_FLAGGED: ['PENDING_INVENTORY', 'VERIFIED', 'LOADING', 'CREDIT_HOLD', 'PRICE_HOLD', 'CANCELLED'],
  // DRAFT: the lines of an edit could not be reserved
  RECHECK: ['VERIFIED', 'LOADING', 'DISCREPANCY_FLAGGED', 'CREDIT_HOLD', 'PRICE_HOLD', 'DRAFT'],
  VERIFIED: ['LOADING', 'ASSIGNED_TO_VEHICLE', 'RECHECK', 'PENDING_INVENTORY', 'CREDIT_HOLD', 'PRICE_HOLD', 'COMPLETED_COUNTER', 'CANCELLED'],
  // RETURNED_TO_DEPOT: an invoiced order taken off a truck that is loading it again
  LOADING: ['LOAD_CHECKED', 'RECHECK', 'VERIFIED', 'PENDING_INVENTORY', 'CREDIT_HOLD', 'PRICE_HOLD', 'RETURNED_TO_DEPOT'],
  // LOAD_CHECKED -> LOADING when the stop moves to a truck that must pass the gate again, or its load changes
  LOAD_CHECKED: ['ASSIGNED_TO_VEHICLE', 'LOADING', 'RECHECK', 'VERIFIED', 'PENDING_INVENTORY', 'CREDIT_HOLD', 'PRICE_HOLD', 'RETURNED_TO_DEPOT'],
  // ASSIGNED_TO_VEHICLE -> RETURNED_TO_DEPOT when a supervisor removes the stop before departure
  ASSIGNED_TO_VEHICLE: ['OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'LOADING'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'RETURNED_TO_DEPOT', 'LOADING', 'ASSIGNED_TO_VEHICLE'],
  // Back on a truck: it keeps its invoice and goes through the gate again, or straight out on one already on the road
  RETURNED_TO_DEPOT: ['LOADING', 'ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY'],
  DELIVERED: [],
  COMPLETED_COUNTER: [],
  CANCELLED: [],
};

// Everything before release, a truck being loaded included (a counter pickup: before payment)
export const EDITABLE_STATUSES: OrderStatus[] = [
  'DRAFT',
  'CREDIT_HOLD',
  'PRICE_HOLD',
  'PENDING_INVENTORY',
  'DISCREPANCY_FLAGGED',
  'VERIFIED',
  'RECHECK',
  'LOADING',
  'LOAD_CHECKED',
];

// Statuses at or after trip release; the order carries a tax invoice and is locked
export const INVOICED_STATUSES: OrderStatus[] = [
  'ASSIGNED_TO_VEHICLE',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'RETURNED_TO_DEPOT',
  'COMPLETED_COUNTER',
];

export const CANCELLABLE_STATUSES: OrderStatus[] = ['DRAFT', 'CREDIT_HOLD', 'PRICE_HOLD', 'PENDING_INVENTORY', 'DISCREPANCY_FLAGGED', 'VERIFIED'];

// A recheck can be asked for once the godown has verified, until release
export const RECHECK_FROM_STATUSES: OrderStatus[] = ['VERIFIED', 'LOADING', 'LOAD_CHECKED'];

// Counter pickup orders ready for payment at the desk
export const COUNTER_COMPLETABLE_STATUSES: OrderStatus[] = ['VERIFIED'];

// Godown wording for a flagged line, on the discrepancy note and the audit trail
export const DISCREPANCY_LABELS: Record<string, string> = {
  SHORTAGE: 'Insufficient Physical Stock',
  DAMAGED: 'Physical Damage / Packaging Leak',
  EXPIRED: 'Near Expiry / Expired Batch',
  // D-B8 (release 0.1.0 A7): the old WRONG_BRAND_BATCH split in two
  WRONG_BRAND: 'Wrong Brand Stored in Location',
  WRONG_BATCH: 'Wrong Batch Picked',
};

/**
 * Why the godown could not reserve an order (choice.inventory.reservation_failed, reasonCode, release 0.1.0 A7), in the words
 * billing reads on the draft it gets back. The godown's own message follows, with the item and how much is short. A code not
 * listed (the stock reasons) shows the godown's message alone, as before.
 */
export const RESERVATION_FAILURE_WORDS: Record<string, { lead: string; next: string }> = {
  BATCH_EXPIRED: {
    lead: 'The chosen batch has expired, so it cannot be sold.',
    next: 'Choose another batch and submit again.',
  },
  SHELF_LIFE_SHORT: {
    lead: "Not enough stock has the customer's minimum shelf life left.",
    next: 'Choose a batch (one with fewer days left needs a reason and the supervisor’s approval) or cut the quantity, then submit again.',
  },
  CHOSEN_BATCH_UNAVAILABLE: {
    lead: 'The chosen batch is no longer in stock, and no other batch covers the line.',
    next: 'Choose another batch or cut the quantity, then submit again.',
  },
};

export const CHANNEL_LABEL: Record<SalesChannel, string> = { INSTITUTIONAL: 'Institutional', RETAIL: 'Retail', LULU: 'Lulu' };

export const KAFKA_TOPICS = {
  ORDER_LIFECYCLE: 'order-lifecycle-events',
  INVENTORY_STOCK_EVENTS: 'inventory-stock-events',
  LOGISTICS_TRIP_EVENTS: 'logistics-trip-events',
  COMPLIANCE_STATUTORY_EVENTS: 'compliance-statutory-events',
  // 0.2.0 step 4-3: tally-sync's voucher.numbered, for the number Tally gave a counter receipt (receivables owns the receipt)
  TALLY_SYNC_EVENTS: 'tally-sync-events',
} as const;

export const KAFKA_EVENTS = {
  ORDER_CREATED: 'choice.order.created',
  ORDER_PLACED: 'choice.order.placed',
  ORDER_CREDIT_HOLD: 'choice.order.credit_hold',
  ORDER_CREDIT_APPROVED: 'choice.order.credit_approved',
  ORDER_CREDIT_REJECTED: 'choice.order.credit_rejected',
  ORDER_PRICE_HOLD: 'choice.order.price_hold',
  ORDER_PRICE_APPROVED: 'choice.order.price_approved',
  ORDER_PRICE_REJECTED: 'choice.order.price_rejected',
  ORDER_ADJUSTED: 'choice.order.adjusted',
  ORDER_VERIFIED: 'choice.order.verified',
  ORDER_RECHECK_REQUESTED: 'choice.order.recheck_requested',
  ORDER_REVOKED: 'choice.order.revoked',
  ORDER_CANCELLED: 'choice.order.cancelled',
  ORDER_COUNTER_COMPLETED: 'choice.order.counter_completed',
  // An invoice, or part of one, went on the customer's account: customer-receivables posts the bill
  ORDER_CHARGED_TO_ACCOUNT: 'choice.order.charged_to_account',
  // At invoicing (trip release, counter completion), never at submit: the lines billed off their list or customer rate (A9).
  // inventory records each as an INVOICE_RATE rate change. Keyed rate:<orderId>; no cost
  ORDER_INVOICE_RATE_OVERRIDDEN: 'choice.order.invoice_rate_overridden',
  // Lines of a saved order whose saved customer price was behind its base price (P6e): receivables works them out again
  CUSTOMER_PRICE_STALE: 'choice.order.customer_price_stale',
  INVENTORY_VERIFIED: 'choice.inventory.verified',
  INVENTORY_DISCREPANCY: 'choice.inventory.discrepancy',
  INVENTORY_RESERVATION_FAILED: 'choice.inventory.reservation_failed',
  TRIP_ASSIGNED: 'choice.logistics.trip_assigned',
  TRIP_LOAD_CHECKED: 'choice.logistics.trip_load_checked',
  LOAD_FLAGGED: 'choice.logistics.load_flagged',
  TRIP_RELEASED: 'choice.logistics.trip_released',
  TRIP_STARTED: 'choice.logistics.trip_started',
  DELIVERED: 'choice.logistics.delivered',
  STOP_ADDED: 'choice.logistics.stop_added',
  STOP_REMOVED: 'choice.logistics.stop_removed',
  STOP_UNASSIGNED: 'choice.logistics.stop_unassigned',
  STOP_MOVED: 'choice.logistics.stop_moved',
  // A trip's driver changed after assignment: { tripId, driverId, orderIds }
  TRIP_DRIVER_CHANGED: 'choice.logistics.trip_driver_changed',
  DOCUMENT_MINTED: 'choice.compliance.document_minted',
  // 0.2.0 step 4-3: tally-sync's number of one of our vouchers (contract 7.3); read here only for a counter receipt (kind RECEIPT)
  TALLY_VOUCHER_NUMBERED: 'choice.tally.voucher_numbered',
  // Where Tally has the voucher now: IN_TALLY, CANCELLED (cancelled there by a person) or REMOVED (deleted there)
  TALLY_VOUCHER_STANDING: 'choice.tally.voucher_standing',
  EINVOICE_CANCELLED: 'choice.compliance.einvoice_cancelled',
  EWAY_BILL_CANCELLED: 'choice.compliance.eway_bill_cancelled',
} as const;

export const ERROR_CODES = {
  // A path id not of the shape ids have (SafeIdPipe), or a non-uuid id reaching PostgreSQL (HttpExceptionFilter)
  INVALID_ID: 'INVALID_ID',
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  ORDER_ALREADY_INVOICED: 'ORDER_ALREADY_INVOICED',
  NUMBER_ON_ANOTHER_ORDER: 'NUMBER_ON_ANOTHER_ORDER',
  ORDER_HAS_LIVE_DOCUMENTS: 'ORDER_HAS_LIVE_DOCUMENTS',
  ORDER_HAS_COUNTER_RECEIPT: 'ORDER_HAS_COUNTER_RECEIPT',
  ORDER_INSUFFICIENT_STOCK: 'ORDER_INSUFFICIENT_STOCK',
  ORDER_CREDIT_BLOCKED: 'ORDER_CREDIT_BLOCKED',
  ORDER_INVALID_STATE: 'ORDER_INVALID_STATE',
  DUTY_HOLDER_CHANGED: 'DUTY_HOLDER_CHANGED',
  OVERRIDE_NOTE_REQUIRED: 'OVERRIDE_NOTE_REQUIRED',
  NO_CHANGES: 'NO_CHANGES',
  NOT_ON_TRUCK: 'NOT_ON_TRUCK',
  TRIP_RELEASING: 'TRIP_RELEASING',
  DELIVERY_ORDER: 'DELIVERY_ORDER',
  PAST_DATE: 'PAST_DATE',
  UOM_PRECISION: 'UOM_PRECISION',
  GODOWN_NOT_FOUND: 'GODOWN_NOT_FOUND',
  UNBALANCED: 'UNBALANCED',
  CASH_SHORT: 'CASH_SHORT',
  NO_CREDIT: 'NO_CREDIT',
  CREDIT_BLOCKED: 'CREDIT_BLOCKED',
  REFERENCE_REQUIRED: 'REFERENCE_REQUIRED',
  DUTY_MOVE_REFUSED: 'DUTY_MOVE_REFUSED',
  ITEM_NOT_FOUND: 'ITEM_NOT_FOUND',
  PAYMENT_MISMATCH: 'PAYMENT_MISMATCH',
  CUSTOMER_NOT_FOUND: 'CUSTOMER_NOT_FOUND',
  // A deactivated customer (M3, release 0.1.0): no new order, customer change or counter sale. Orders already placed go on
  CUSTOMER_INACTIVE: 'CUSTOMER_INACTIVE',
  // No state on the customer, so no place of supply (0.2.0 D2-48): never the company's own state in its place
  CUSTOMER_STATE_MISSING: 'CUSTOMER_STATE_MISSING',
  // A Ship to that cannot decide a place of supply, or a third-party tick without a Ship to (0.2.0 D2-52)
  SHIP_TO_INVALID: 'SHIP_TO_INVALID',
  // A price level typed on an order that this book does not have, or that is inactive (P6e)
  PRICE_LEVEL_NOT_FOUND: 'PRICE_LEVEL_NOT_FOUND',
  LEVEL_INACTIVE: 'LEVEL_INACTIVE',
  DOWNSTREAM_UNAVAILABLE: 'DOWNSTREAM_UNAVAILABLE',
  INVALID_COMPANY: 'INVALID_COMPANY',
  CHANNEL_REASON: 'CHANNEL_REASON',
  PRICE_REASON: 'PRICE_REASON',
  PRICE_APPROVAL_NEEDED: 'PRICE_APPROVAL_NEEDED',
  // A draft whose counter sale is being taken (its tenders are on it): not edited or sold again until that sale ends
  SALE_IN_PROGRESS: 'SALE_IN_PROGRESS',
  // A Tally entry the app's rules refuse (docs/architecture/tally-bring-in-contract.md): nothing was created
  BRING_IN_REFUSED: 'BRING_IN_REFUSED',
  // A brought-in order still waiting for its invoice is finished only by repeating the bring-in
  BROUGHT_IN_FROM_TALLY: 'BROUGHT_IN_FROM_TALLY',
  // A list's dates the wrong way round, or more days than the filter can take
  INVALID_DATE_RANGE: 'INVALID_DATE_RANGE',
  // GET /orders?late= without deliveredFrom and deliveredTo
  DELIVERED_DATES_REQUIRED: 'DELIVERED_DATES_REQUIRED',
  // The supervisor's credit allowance (release 0.1.0, S2): never for a customer without a credit facility; it must cover the
  // part of the bill being approved that is not yet approved; a change or revoke only while it runs, with a reason
  NO_CREDIT_FACILITY: 'NO_CREDIT_FACILITY',
  ALLOWANCE_TOO_SMALL: 'ALLOWANCE_TOO_SMALL',
  ALLOWANCE_NOT_FOUND: 'ALLOWANCE_NOT_FOUND',
  ALLOWANCE_ENDED: 'ALLOWANCE_ENDED',
  // Another allowance for the same customer was given at the same moment
  ALLOWANCE_CHANGED: 'ALLOWANCE_CHANGED',
  END_IN_PAST: 'END_IN_PAST',
  INVALID_END_DATE: 'INVALID_END_DATE',
  REASON_REQUIRED: 'REASON_REQUIRED',
  // Batch choice and minimum shelf life (release 0.1.0 A7). An instant counter sale cannot wait for the supervisor, so a batch
  // with fewer days left than the customer's minimum is refused there
  SHELF_LIFE_SHORT: 'SHELF_LIFE_SHORT',
  // "Use batch X" on an expired batch (D-B6); or the picked batch is no longer stock of that item at that godown
  BATCH_EXPIRED: 'BATCH_EXPIRED',
  CHOSEN_BATCH_GONE: 'CHOSEN_BATCH_GONE',
  // "Use batch X" on a short batch without the reason it needs
  SHELF_NOTE_REQUIRED: 'SHELF_NOTE_REQUIRED',
  // The discrepancy actions: the line is not on the order, or not flagged as a wrong batch
  LINE_NOT_FOUND: 'LINE_NOT_FOUND',
  NOT_WRONG_BATCH: 'NOT_WRONG_BATCH',
  // Claim tags (A10): only an invoiced sale (released or completed, not cancelled) is tagged; untagging what has no tag; a
  // supplier that is not in this company's book
  ORDER_NOT_INVOICED: 'ORDER_NOT_INVOICED',
  CLAIM_NOT_FOUND: 'CLAIM_NOT_FOUND',
  SUPPLIER_NOT_FOUND: 'SUPPLIER_NOT_FOUND',
  SUPPLIER_INACTIVE: 'SUPPLIER_INACTIVE',
  // A list's sort with a filter no index serves it with (the paging audit)
  SORT_NOT_SUPPORTED: 'SORT_NOT_SUPPORTED',
  // A claim's brand (P6 M6): inventory's own codes for its lists
  TAXON_NOT_FOUND: 'TAXON_NOT_FOUND',
  TAXON_INACTIVE: 'TAXON_INACTIVE',
  TAXON_MERGED: 'TAXON_MERGED',
} as const;

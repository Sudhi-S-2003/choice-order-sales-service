import { OrderStatus, SalesChannel, PriceLevel } from '@prisma/client';

/**
 * Choice ERP Order & Sales business constants.
 */

// Fallback only, when compliance's v_system_settings cannot be read: the company master's state code is the one in
// force. Seller GST state (Kerala = 32); buyers in another state are taxed IGST
export const SELLER_STATE_CODE = process.env.SELLER_STATE_CODE ?? '32';

// Fallback only, as above: the supervisor's values on PUT /compliance/settings are the ones in force
export const CREDIT_RULES = {
  WARN_PCT: Number(process.env.CREDIT_WARN_PCT ?? 80),
  OVERDUE_GRACE_DAYS: Number(process.env.OVERDUE_GRACE_DAYS ?? 30),
} as const;

// Business day boundaries (Asia/Kolkata = UTC+05:30)
export const BUSINESS_TZ_OFFSET_MINUTES = Number(
  process.env.BUSINESS_TIMEZONE_OFFSET_MINUTES ?? 330,
);

export const PRICE_LEVELS = Object.values(PriceLevel);
export const PAYMENT_MODES = ['CASH', 'UPI', 'CREDIT'];
// The GST rates an item or a document line may carry (the owner, 18 Nov 2026): GST 2.0 (22 Sep 2025) added 40%, and 12% and
// 28% stay for the goods the business still bills at them. The same list in inventory, order-sales, procurement and
// document-scan, and in the web client (domain/schemas.ts): change them together.
export const GST_RATES = [0, 5, 12, 18, 28, 40];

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
  WRONG_BRAND_BATCH: 'Wrong Brand Stored in Location',
};

export const CHANNEL_LABEL: Record<SalesChannel, string> = { INSTITUTIONAL: 'Institutional', RETAIL: 'Retail', LULU: 'Lulu' };

export const KAFKA_TOPICS = {
  ORDER_LIFECYCLE: 'order-lifecycle-events',
  INVENTORY_STOCK_EVENTS: 'inventory-stock-events',
  LOGISTICS_TRIP_EVENTS: 'logistics-trip-events',
  COMPLIANCE_STATUTORY_EVENTS: 'compliance-statutory-events',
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
  INVENTORY_VERIFIED: 'choice.inventory.verified',
  INVENTORY_DISCREPANCY: 'choice.inventory.discrepancy',
  INVENTORY_RECHECK_REQUESTED: 'choice.inventory.recheck_requested',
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
  EINVOICE_CANCELLED: 'choice.compliance.einvoice_cancelled',
} as const;

export const ERROR_CODES = {
  ORDER_NOT_FOUND: 'ORDER_NOT_FOUND',
  ORDER_ALREADY_INVOICED: 'ORDER_ALREADY_INVOICED',
  ORDER_HAS_LIVE_DOCUMENTS: 'ORDER_HAS_LIVE_DOCUMENTS',
  ORDER_INSUFFICIENT_STOCK: 'ORDER_INSUFFICIENT_STOCK',
  ORDER_CREDIT_BLOCKED: 'ORDER_CREDIT_BLOCKED',
  ORDER_INVALID_STATE: 'ORDER_INVALID_STATE',
  DUTY_HOLDER_CHANGED: 'DUTY_HOLDER_CHANGED',
  OVERRIDE_NOTE_REQUIRED: 'OVERRIDE_NOTE_REQUIRED',
  NO_CHANGES: 'NO_CHANGES',
  NOT_ON_TRUCK: 'NOT_ON_TRUCK',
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
  DOWNSTREAM_UNAVAILABLE: 'DOWNSTREAM_UNAVAILABLE',
  INVALID_COMPANY: 'INVALID_COMPANY',
  CHANNEL_REASON: 'CHANNEL_REASON',
  PRICE_REASON: 'PRICE_REASON',
  PRICE_APPROVAL_NEEDED: 'PRICE_APPROVAL_NEEDED',
  // A Tally entry the app's rules refuse (docs/architecture/tally-bring-in-contract.md): nothing was created
  BRING_IN_REFUSED: 'BRING_IN_REFUSED',
  // A brought-in order still waiting for its invoice is finished only by repeating the bring-in
  BROUGHT_IN_FROM_TALLY: 'BROUGHT_IN_FROM_TALLY',
  // A list's dates the wrong way round, or more days than the filter can take
  INVALID_DATE_RANGE: 'INVALID_DATE_RANGE',
  // GET /orders?late= without deliveredFrom and deliveredTo
  DELIVERED_DATES_REQUIRED: 'DELIVERED_DATES_REQUIRED',
} as const;

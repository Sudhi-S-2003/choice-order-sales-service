import { DiscountReason, OrderStatus, PriceSource, Prisma, RateReason } from '@prisma/client';
import { applicablePrice, PRICE_DECIMALS, PriceBook, PriceFacts, priceInr, priceNumber } from '../../common/utils/customer-price.util';
import { grossBeforeDiscount, lineAmounts, orderTotals, round2 } from '../../common/utils/gst-calc.util';
import { formatInr as inr, toNumber, ZERO } from '../../common/utils/money.util';
import { countOf } from '../../common/utils/plural.util';
import { formatBusinessDate } from '../../common/utils/date.util';

/**
 * The price rules (port of the blueprint's services/pricing.ts) on exact decimals. Pure: prices, cost and settings
 * are passed in, so nothing here touches a database.
 *
 * A line's rate is checked against the price that applies (customer-price.util.ts): the customer's own price, else its wider rule's,
 * else the order's level's or that level's fallback's:
 *  - a different rate needs a reason, audited per line;
 *  - more than `rateCutHoldPct` below it holds the order for the supervisor; above it needs a reason only;
 *  - below cost holds the order; below `minMarginPct` warns.
 * The invoice discount is one amount after tax. Above billing's limit it holds the order too.
 * Cost and margin are only for callers with pricing:cost_view: everything billing can read says "below cost" or
 * "below minimum margin", never the figure. `holdReasons`, `warnings` and `missing` must never carry a cost.
 * A line's chosen batch (release 0.1.0 A7): an expired batch, or one that is not this item at this godown, is a reason still
 * missing; one with fewer days left than the customer's minimum needs a shelf note and holds the order for the supervisor
 * ("short shelf life"), whose approval names the line and the batch (shortShelf), so that batch is not held again.
 */

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/** Amounts have 2 decimals. A cost is compared with it too: it is a batch's or an average, no price a line is held to the last decimal of. */
export const EPS = new D('0.004');
/** A rate and a price have 4: they are the same or they are not. */
const RATE_EPS = new D('0.00004');

export const RATE_REASON_LABEL: Record<RateReason, string> = {
  CUSTOMER_AGREED: 'Rate agreed with the customer',
  COMPETITOR: 'Matching a competitor',
  BULK: 'Bulk quantity',
  CLEARANCE: 'Short expiry / clearance',
  DAMAGED_PACK: 'Damaged packaging',
  LIST_OUTDATED: 'List price out of date',
  SCHEME: 'Scheme or promotion',
  NO_LIST_PRICE: 'No list price yet',
  OTHER: 'Other (note)',
};

export const DISCOUNT_REASON_LABEL: Record<DiscountReason, string> = {
  PROMPT_PAYMENT: 'Prompt payment',
  CUSTOMER_AGREED: 'Agreed with the customer',
  SHORT_OR_DAMAGED: 'Short or damaged supply',
  ROUNDING: 'Rounding for the customer',
  SCHEME: 'Scheme or promotion',
  OTHER: 'Other (note)',
};

const SOURCE_WORD: Record<PriceSource, string> = { CUSTOMER: 'customer', CUSTOMER_RULE: 'customer', LEVEL: 'list', NONE: '' };

export interface PriceRules {
  rateCutHoldPct: Decimal;
  minMarginPct: Decimal;
  discountLimitAmount: Decimal;
  discountLimitPct: Decimal;
}

export interface PricingDefaults extends PriceRules {
  discountLedger: string;
  freightLedger: string;
}

/** The rules a company has when it has no pricing_settings row. */
export function pricingDefaults(companyId: string): PricingDefaults {
  return {
    rateCutHoldPct: new D(5),
    minMarginPct: new D(3),
    discountLimitAmount: new D(500),
    discountLimitPct: new D(2),
    discountLedger: companyId === 'FS' ? 'DISCOUNT ALLOWED' : 'Trade Discount',
    freightLedger: companyId === 'FS' ? 'PACKING AND FORWARDING' : 'CARRIAGE OUTWARDS',
  };
}

export const PRICING_SETTING_FIELDS = ['rateCutHoldPct', 'minMarginPct', 'discountLimitAmount', 'discountLimitPct', 'discountLedger', 'freightLedger'] as const;
export type PricingSettingField = (typeof PRICING_SETTING_FIELDS)[number];
export type PricingSettingValues = Record<PricingSettingField, number | string>;
export interface PricingSettingChange {
  field: PricingSettingField;
  from: number | string;
  to: number | string;
}

/** The price rules as plain values, so a change compares 5 with 5.00 as the same. */
export function pricingSettingValues(s: PricingDefaults): PricingSettingValues {
  return {
    rateCutHoldPct: toNumber(s.rateCutHoldPct),
    minMarginPct: toNumber(s.minMarginPct),
    discountLimitAmount: toNumber(s.discountLimitAmount),
    discountLimitPct: toNumber(s.discountLimitPct),
    discountLedger: s.discountLedger,
    freightLedger: s.freightLedger,
  };
}

/** As the demo's SETTINGS_CHANGED: only what really changed, each with its old and new value. The rules hold no cost. */
export function pricingSettingChanges(before: PricingSettingValues, after: PricingSettingValues): PricingSettingChange[] {
  return PRICING_SETTING_FIELDS.filter((field) => before[field] !== after[field]).map((field) => ({ field, from: before[field], to: after[field] }));
}

/** The demo's audit line: "rateCutHoldPct: 5 → 4, discountLedger: Trade Discount → Discount Allowed". */
export const pricingSettingsDetail = (changes: PricingSettingChange[]) => changes.map((c) => `${c.field}: ${c.from} → ${c.to}`).join(', ');

/** What the screen says of a customer's typed price. */
export interface CustomerPriceNote {
  source: string | null;
  sampleCount: number | null;
  lastDate: string | null;
  levelLabel: string | null;
}

/** What the check needs to know about an item, read beforehand. */
export interface ItemFacts extends PriceFacts {
  itemId: string;
  name: string;
  gstRate: Decimal;
  /** Beside customerPrice, when it is a typed one */
  customerNote: CustomerPriceNote | null;
}

export interface PriceLineInput {
  lineId?: string | null;
  itemId: string;
  /** The godown the line is sold from; a preview may leave it out, and its cost then walks every godown of the book. */
  godownId?: string | null;
  quantity: Prisma.Decimal.Value;
  unitPrice: Prisma.Decimal.Value;
  rateReason?: RateReason | null;
  rateNote?: string | null;
  /** The batch chosen for the line, and the reason a short one needs (A7) */
  chosenBatchId?: string | null;
  shelfNote?: string | null;
}

/** A line's chosen batch as the check judges it, read beforehand (v_batch_costs, never its cost). */
export interface ChosenBatchFact {
  batchId: string;
  /** False: no batch of this item at this godown in this book has that id */
  found: boolean;
  label: string | null;
  expiryDate: string | null;
  daysLeft: number | null;
}

export interface PriceCheckInput {
  /** The code of the order's price level */
  priceLevel: string;
  isInterState: boolean;
  /** The customer's minimum shelf life in days; 0 or absent: none (A7) */
  minShelfLifeDays?: number;
  items: PriceLineInput[];
  extraCharges?: Prisma.Decimal.Value;
  discountAmount?: Prisma.Decimal.Value;
  discountReason?: DiscountReason | null;
  discountNote?: string | null;
}

export interface LineCheck {
  index: number;
  lineId: string | null;
  itemId: string;
  name: string;
  rate: Decimal;
  /** The price that applies, up to 4 decimals */
  listPrice: Decimal | null;
  source: PriceSource;
  /** Where listPrice comes from, in words, and the level it was read at; `fallback`: not the order's own level (P6e) */
  priceLabel: string | null;
  priceLevelCode: string | null;
  fallback: boolean;
  customer: CustomerPriceNote | null;
  /** The price saved for the customer was behind: receivables is told, and this price is used */
  stale: boolean;
  /** CURRENT; UPDATING: the saved price is behind, this one was worked out now; STOPPED: and its refresh is parked (P6e) */
  priceState: 'CURRENT' | 'UPDATING' | 'STOPPED';
  /** Rate against the price that applies, in % (negative = below); null when there is none. */
  deviationPct: Decimal | null;
  needsReason: boolean;
  reasonMissing: boolean;
  rateReason: RateReason | null;
  rateNote: string | null;
  /** More than the setting below the price that applies: held for the supervisor. */
  cutHold: boolean;
  above: boolean;
  belowCost: boolean;
  belowMinMargin: boolean;
  /** The batch chosen for the line (A7) and what billing may read of it: never a cost. chosenBatch is null when not found */
  chosenBatchId: string | null;
  chosenBatch: { batchId: string; label: string; expiryDate: string; daysLeft: number } | null;
  shelfNote: string | null;
  /** The chosen batch has fewer days left than the customer's minimum: it needs shelfNote and the supervisor's approval */
  shortShelf: boolean;
  /** Only for callers with pricing:cost_view (see stripCost). */
  cost?: Decimal;
  marginPct?: Decimal | null;
}

export interface DiscountCheck {
  amount: Decimal;
  reason: DiscountReason | null;
  note: string | null;
  /** Invoice value before the discount (taxable + GST + freight with its 18% GST, D2-52). */
  gross: Decimal;
  pct: Decimal | null;
  limitAmount: Decimal;
  limitPct: Decimal;
  /** The largest discount billing may give on this invoice without approval (null = no limit set). */
  allowed: Decimal | null;
  over: boolean;
  reasonMissing: boolean;
}

export interface PriceCheck {
  lines: LineCheck[];
  discount: DiscountCheck;
  needsApproval: boolean;
  /** Why the order needs the supervisor: wording billing may read (no cost). */
  holdReasons: string[];
  /** Below the minimum margin (warnings only). */
  warnings: string[];
  /** Reasons still to give before the order can be submitted. */
  missing: string[];
  /** The settings the check used (shown on screen). */
  rules: { rateCutHoldPct: Decimal; minMarginPct: Decimal };
}

function limitText(rules: Pick<PriceRules, 'discountLimitAmount' | 'discountLimitPct'>): string {
  const parts = [
    rules.discountLimitAmount.gt(0) ? inr(rules.discountLimitAmount) : null,
    rules.discountLimitPct.gt(0) ? `${rules.discountLimitPct}% of the invoice` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(' and ') : 'no limit';
}


/**
 * Runs the price rules on a set of lines and a discount (no writes). `items` must hold every line's item. `costs` is each line's
 * cost, by index: the weighted cost of the batches allocation would take (batch-cost.ts), else the item's last purchase cost.
 * `chosen` is each line's chosen batch as read, by index (null for a line that chose none).
 */
export function checkPrices(
  input: PriceCheckInput,
  items: ReadonlyMap<string, ItemFacts>,
  rules: PriceRules,
  costs: ReadonlyArray<Decimal>,
  chosen: ReadonlyArray<ChosenBatchFact | null>,
  book: PriceBook,
): PriceCheck {
  const minShelf = input.minShelfLifeDays ?? 0;
  const cutPct = rules.rateCutHoldPct;
  const minMargin = rules.minMarginPct;
  const factsOf = (itemId: string) => {
    const facts = items.get(itemId);
    if (!facts) throw new Error(`No price facts for item ${itemId}`);
    return facts;
  };

  const lines: LineCheck[] = input.items.map((l, index) => {
    const item = factsOf(l.itemId);
    const ap = applicablePrice(item, input.priceLevel, book);
    const rate = new D(l.unitPrice).toDecimalPlaces(PRICE_DECIMALS, D.ROUND_HALF_UP);
    const list = ap.price;
    const needsReason = list === null || rate.minus(list).abs().gt(RATE_EPS);
    const note = l.rateNote?.trim() ?? '';
    const reasonMissing = needsReason && (!l.rateReason || (l.rateReason === RateReason.OTHER && note.length < 3));
    const cost = costs[index] ?? ZERO;
    const marginPct = rate.gt(0) ? round2(rate.minus(cost).times(100).div(rate)) : null;
    const belowCost = cost.gt(0) && rate.lt(cost.minus(EPS));
    const chosenBatchId = l.chosenBatchId ?? null;
    const fact = chosenBatchId ? chosen[index] ?? null : null;
    const chosenBatch =
      chosenBatchId && fact?.found && fact.label && fact.expiryDate && fact.daysLeft !== null
        ? { batchId: chosenBatchId, label: fact.label, expiryDate: fact.expiryDate, daysLeft: fact.daysLeft }
        : null;
    return {
      index,
      lineId: l.lineId ?? null,
      itemId: item.itemId,
      name: item.name,
      rate,
      listPrice: list,
      source: ap.source,
      priceLabel: ap.label,
      priceLevelCode: ap.levelCode,
      fallback: ap.fallback,
      customer: ap.source === PriceSource.CUSTOMER ? item.customerNote : null,
      stale: ap.behind,
      priceState: ap.behind ? 'UPDATING' : 'CURRENT',
      deviationPct: list !== null && !list.isZero() ? round2(rate.minus(list).times(100).div(list)) : null,
      needsReason,
      reasonMissing,
      rateReason: l.rateReason ?? null,
      rateNote: note || null,
      cutHold: list !== null && rate.lt(list.times(new D(100).minus(cutPct)).div(100).minus(RATE_EPS)),
      above: list !== null && rate.gt(list.plus(RATE_EPS)),
      belowCost,
      belowMinMargin: !belowCost && cost.gt(0) && marginPct !== null && marginPct.lt(minMargin),
      chosenBatchId,
      chosenBatch,
      shelfNote: l.shelfNote?.trim() || null,
      shortShelf: !!chosenBatch && minShelf > 0 && chosenBatch.daysLeft > 0 && chosenBatch.daysLeft < minShelf,
      cost,
      marginPct,
    };
  });

  const totals = orderTotals(
    input.items.map((l) => lineAmounts(l.quantity, l.unitPrice, factsOf(l.itemId).gstRate, input.isInterState)),
    input.extraCharges ?? 0,
    0,
    input.isInterState,
  );
  const gross = grossBeforeDiscount(totals);
  const amount = round2(new D(input.discountAmount ?? 0));
  const limits = [
    rules.discountLimitAmount.gt(0) ? rules.discountLimitAmount : null,
    rules.discountLimitPct.gt(0) ? round2(gross.times(rules.discountLimitPct).div(100)) : null,
  ].filter((x): x is Decimal => x !== null);
  const allowed = limits.length ? D.min(...limits) : null;
  const dNote = input.discountNote?.trim() ?? '';
  const discount: DiscountCheck = {
    amount,
    reason: input.discountReason ?? null,
    note: dNote || null,
    gross,
    pct: gross.gt(0) ? round2(amount.times(100).div(gross)) : null,
    limitAmount: rules.discountLimitAmount,
    limitPct: rules.discountLimitPct,
    allowed,
    over: amount.gt(0) && allowed !== null && amount.gt(allowed.plus(EPS)),
    reasonMissing: amount.gt(0) && (!input.discountReason || (input.discountReason === DiscountReason.OTHER && dNote.length < 3)),
  };

  const holdReasons: string[] = [];
  const warnings: string[] = [];
  const missing: string[] = [];
  for (const l of lines) {
    if (l.cutHold) {
      holdReasons.push(`${l.name}: ${priceInr(l.rate)} is ${l.deviationPct!.abs()}% below the ${SOURCE_WORD[l.source]} price ${priceInr(l.listPrice!)} (more than ${cutPct}%)`);
    }
    if (l.belowCost) holdReasons.push(`${l.name}: ${priceInr(l.rate)} is below cost`);
    if (l.belowMinMargin) warnings.push(`${l.name}: below the minimum margin (${minMargin}%)`);
    if (l.chosenBatchId && !l.chosenBatch) {
      missing.push(`${l.name}: the chosen batch is not stock of this item at this godown — choose another batch`);
    } else if (l.chosenBatch && l.chosenBatch.daysLeft <= 0) {
      missing.push(`${l.name}: batch ${l.chosenBatch.label} expired on ${formatBusinessDate(l.chosenBatch.expiryDate)}; expired stock cannot be sold — choose another batch`);
    } else if (l.shortShelf) {
      const left = countOf(l.chosenBatch!.daysLeft, 'day');
      holdReasons.push(`${l.name}: short shelf life — batch ${l.chosenBatch!.label} has ${left} left, the customer takes at least ${countOf(minShelf, 'day')}`);
      if ((l.shelfNote ?? '').length < 3) {
        missing.push(`${l.name}: batch ${l.chosenBatch!.label} has ${left} left, under the customer's minimum of ${countOf(minShelf, 'day')} — give the reason for it (shelf note)`);
      }
    }
    if (l.reasonMissing) {
      missing.push(
        l.listPrice === null
          ? `${l.name}: no list price — choose a reason for the rate typed`
          : `${l.name}: ${priceInr(l.rate)} differs from the ${SOURCE_WORD[l.source]} price ${priceInr(l.listPrice)} — choose a reason`,
      );
    }
  }
  if (discount.over) {
    holdReasons.push(`Discount ${inr(amount)} (${discount.pct ?? ZERO}% of the invoice) is above billing's limit of ${limitText(rules)}`);
  }
  if (discount.reasonMissing) missing.push('Discount: choose a reason');
  if (amount.gt(0) && amount.gte(gross)) missing.push('Discount: it must be less than the invoice value');

  return {
    lines,
    discount,
    needsApproval: holdReasons.length > 0,
    holdReasons,
    warnings,
    missing,
    rules: { rateCutHoldPct: cutPct, minMarginPct: minMargin },
  };
}

/** The check with every cost and margin figure removed, for anyone without pricing:cost_view. */
export function stripCost(check: PriceCheck): PriceCheck {
  return {
    ...check,
    lines: check.lines.map(({ cost: _cost, marginPct: _margin, ...line }) => line),
  };
}

/** The check as this viewer may see it. */
export function forViewer(check: PriceCheck, canSeeCost: boolean): PriceCheck {
  return canSeeCost ? check : stripCost(check);
}

export interface PriceApproval {
  by: string;
  at: string;
  note: string;
  lines: Array<{ itemId: string; rate: number }>;
  discount: number;
  /** Short-shelf batches the supervisor approved, by order line (A7) */
  shortShelf: Array<{ orderItemId: string; batchId: string }>;
}

/** Did this approval accept this line's short batch? Only that line with that batch: another batch on the line is held again. */
export function shortShelfApproved(approval: Pick<PriceApproval, 'shortShelf'> | null | undefined, orderItemId: string | null, batchId: string | null): boolean {
  return !!orderItemId && !!batchId && (approval?.shortShelf ?? []).some((s) => s.orderItemId === orderItemId && s.batchId === batchId);
}

/**
 * True when the supervisor's approval covers every exception: the same or higher rates, the same or a lower discount, and each
 * short-shelf batch approved for its line.
 */
export function approvalCovers(approval: PriceApproval | null | undefined, check: PriceCheck): boolean {
  if (!check.needsApproval) return true;
  if (!approval) return false;
  const linesOk = check.lines
    .filter((l) => l.cutHold || l.belowCost)
    .every((l) => approval.lines.some((a) => a.itemId === l.itemId && l.rate.gte(new D(a.rate).minus(RATE_EPS))));
  const shelfOk = check.lines.filter((l) => l.shortShelf).every((l) => shortShelfApproved(approval, l.lineId, l.chosenBatchId));
  return linesOk && shelfOk && (!check.discount.over || check.discount.amount.lte(new D(approval.discount).plus(EPS)));
}

/** What the supervisor approves: the exceptions as they stand. Rates, the discount and short batches only, never a cost. */
export function approvalFor(check: PriceCheck, by: string, note: string, at: Date = new Date()): PriceApproval {
  return {
    by,
    at: at.toISOString(),
    note,
    lines: check.lines.filter((l) => l.cutHold || l.belowCost).map((l) => ({ itemId: l.itemId, rate: priceNumber(l.rate) })),
    discount: toNumber(check.discount.amount),
    shortShelf: check.lines.filter((l) => l.shortShelf && l.lineId && l.chosenBatchId).map((l) => ({ orderItemId: l.lineId!, batchId: l.chosenBatchId! })),
  };
}

/** One audit detail per line billed at another rate: rate, price that applied and reason, never a cost. */
export function rateOverrideDetails(check: PriceCheck, level: string): string[] {
  const details = check.lines
    .filter((l) => l.needsReason && l.rateReason)
    .map((l) => {
      const why = `${RATE_REASON_LABEL[l.rateReason!]}${l.rateNote ? `: ${l.rateNote}` : ''}`;
      if (l.listPrice === null) return `${l.name}: ${priceInr(l.rate)} typed (no list price) — ${why}`;
      const dev = l.deviationPct;
      const devText = dev === null ? '' : ` (${dev.gt(0) ? '+' : ''}${dev}%)`;
      const of = l.source === PriceSource.CUSTOMER ? 'customer' : l.source === PriceSource.CUSTOMER_RULE ? `customer (${l.priceLabel})` : (l.priceLabel ?? level);
      return `${l.name}: ${priceInr(l.rate)} instead of the ${of} price ${priceInr(l.listPrice)}${devText} — ${why}`;
    });
  return [...new Set(details)];
}

export interface DiscountState {
  amount: Decimal;
  reason: DiscountReason | null;
  note: string | null;
}

/** The discount a request asks for, and the words for the audit trail when that is a change (else null). */
export function resolveDiscount(
  before: DiscountState,
  body: { discountAmount?: Prisma.Decimal.Value; discountReason?: DiscountReason | null; discountNote?: string | null },
): DiscountState & { change: string | null } {
  const amount = round2(new D(body.discountAmount ?? 0));
  const reason = amount.gt(0) ? body.discountReason ?? null : null;
  const note = amount.gt(0) ? body.discountNote?.trim() || null : null;
  if (before.amount.equals(amount) && before.reason === reason && before.note === note) {
    return { amount, reason, note, change: null };
  }
  const change = amount.gt(0)
    ? `discount ${inr(before.amount)} → ${inr(amount)} after tax (${reason ? DISCOUNT_REASON_LABEL[reason] : 'no reason'}${note ? `: ${note}` : ''})`
    : `discount ${inr(before.amount)} removed`;
  return { amount, reason, note, change };
}

export const NO_DISCOUNT: DiscountState = { amount: ZERO, reason: null, note: null };

/**
 * Where a held order goes once the hold is over and credit is clear: still unpicked lines go to the godown, a recheck
 * still open goes back to it, and a fully picked order returns to its truck or to staging.
 */
export function statusAfterHold(order: {
  recheckReason: string | null;
  deliveryTripId: string | null;
  items: Array<{ verifiedQty: Decimal | null; isDiscrepancy: boolean }>;
}): OrderStatus {
  if (order.items.some((l) => l.verifiedQty === null || l.isDiscrepancy)) return OrderStatus.PENDING_INVENTORY;
  if (order.recheckReason) return OrderStatus.RECHECK;
  return order.deliveryTripId ? OrderStatus.LOADING : OrderStatus.VERIFIED;
}

const money = (v: Decimal | null | undefined) => (v === null || v === undefined ? null : toNumber(v));

/** The check as JSON. `cost` and `marginPct` appear only when the check still carries them. */
export function priceCheckView(check: PriceCheck) {
  return {
    lines: check.lines.map((l) => ({
      index: l.index,
      lineId: l.lineId,
      itemId: l.itemId,
      name: l.name,
      rate: priceNumber(l.rate),
      listPrice: l.listPrice === null ? null : priceNumber(l.listPrice),
      source: l.source,
      priceLabel: l.priceLabel,
      priceLevelCode: l.priceLevelCode,
      fallback: l.fallback,
      priceState: l.priceState,
      customer: l.customer,
      deviationPct: money(l.deviationPct),
      needsReason: l.needsReason,
      reasonMissing: l.reasonMissing,
      rateReason: l.rateReason,
      rateNote: l.rateNote,
      cutHold: l.cutHold,
      above: l.above,
      belowCost: l.belowCost,
      belowMinMargin: l.belowMinMargin,
      chosenBatchId: l.chosenBatchId,
      chosenBatch: l.chosenBatch,
      shelfNote: l.shelfNote,
      shortShelf: l.shortShelf,
      ...(l.cost !== undefined ? { cost: toNumber(l.cost) } : {}),
      ...(l.marginPct !== undefined ? { marginPct: money(l.marginPct) } : {}),
    })),
    discount: {
      amount: toNumber(check.discount.amount),
      reason: check.discount.reason,
      note: check.discount.note,
      gross: toNumber(check.discount.gross),
      pct: money(check.discount.pct),
      limitAmount: toNumber(check.discount.limitAmount),
      limitPct: toNumber(check.discount.limitPct),
      allowed: money(check.discount.allowed),
      over: check.discount.over,
      reasonMissing: check.discount.reasonMissing,
    },
    needsApproval: check.needsApproval,
    holdReasons: check.holdReasons,
    warnings: check.warnings,
    missing: check.missing,
    rules: { rateCutHoldPct: toNumber(check.rules.rateCutHoldPct), minMarginPct: toNumber(check.rules.minMarginPct) },
  };
}

/** One line of choice.order.invoice_rate_overridden (release 0.1.0 A9). Rates are selling rates; no cost. */
export interface InvoiceRateLine {
  itemId: string;
  itemName: string;
  /** The price that applied (the customer's own, else the order's level); null when the item had none */
  listRate: number | null;
  billedRate: number;
  /** Billing's reason, as the audit says it ("Bulk order: 40 cases"), or null when none was given */
  reason: string | null;
  /** The supervisor whose price approval covered this line's rate, else null */
  approvedBy: string | null;
}

/**
 * The lines an invoice bills off their price-list or customer rate (A9), read from the order's own lines at invoicing: the rate
 * differs from the price that applied, or there was no price to apply (the "typed, no list price" line, which
 * the price check also asks a reason for; its listRate is null). approvedBy names the supervisor when the order's price approval
 * covers the line's rate, as approvalCovers decides it. Empty when every line is at its rate.
 */
export function invoiceRateLines(
  items: Array<{ itemId: string; itemName: string; unitPrice: Decimal; listPrice: Decimal | null; rateReason: RateReason | null; rateNote: string | null }>,
  approval: Pick<PriceApproval, 'by' | 'lines'> | null | undefined,
): InvoiceRateLine[] {
  return items
    .filter((i) => i.listPrice === null || i.unitPrice.minus(i.listPrice).abs().gt(RATE_EPS))
    .map((i) => {
      const note = i.rateNote?.trim() || null;
      const reason = i.rateReason ? `${RATE_REASON_LABEL[i.rateReason]}${note ? `: ${note}` : ''}` : note;
      const approved = (approval?.lines ?? []).some((a) => a.itemId === i.itemId && i.unitPrice.gte(new D(a.rate).minus(RATE_EPS)));
      return {
        itemId: i.itemId,
        itemName: i.itemName,
        listRate: i.listPrice === null ? null : priceNumber(i.listPrice),
        billedRate: priceNumber(i.unitPrice),
        reason,
        approvedBy: approved ? approval!.by : null,
      };
    });
}

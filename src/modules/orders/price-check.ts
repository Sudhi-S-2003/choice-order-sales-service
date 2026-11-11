import { DiscountReason, OrderStatus, PriceSource, Prisma, RateReason, PriceLevel } from '@prisma/client';
import { grossBeforeDiscount, lineAmounts, orderTotals, round2 } from '../../common/utils/gst-calc.util';
import { formatInr as inr, toNumber, ZERO } from '../../common/utils/money.util';

/**
 * The price rules (port of the blueprint's services/pricing.ts) on exact decimals. Pure: prices, cost and settings
 * are passed in, so nothing here touches a database.
 *
 * A line's rate is checked against the price that applies, which is the customer's own price, else the order's level:
 *  - a different rate needs a reason, audited per line;
 *  - more than `rateCutHoldPct` below it holds the order for the supervisor; above it needs a reason only;
 *  - below cost holds the order; below `minMarginPct` warns.
 * The invoice discount is one amount after tax. Above billing's limit it holds the order too.
 * Cost and margin are only for callers with pricing:cost_view: everything billing can read says "below cost" or
 * "below minimum margin", never the figure. `holdReasons`, `warnings` and `missing` must never carry a cost.
 */

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

export const EPS = new D('0.004');

export const LEVEL_LABEL: Record<string, string> = {
  INSTITUTIONAL: 'Institutional',
  CASH_AND_CARRY: 'Cash & Carry',
  RETAIL: 'Retail',
  LULU: 'Lulu (S)',
  MRP: 'MRP',
};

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

const SOURCE_WORD: Record<PriceSource, string> = { CUSTOMER: 'customer', LEVEL: 'list', NONE: '' };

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

export interface CustomerPriceFact {
  unitPrice: Decimal;
  source: string | null;
  sampleCount: number | null;
  lastDate: string | null;
  levelLabel: string | null;
}

/** What the check needs to know about an item, read beforehand. */
export interface ItemFacts {
  itemId: string;
  name: string;
  gstRate: Decimal;
  mrp: Decimal;
  /** The price in force per list level (MRP is the item's MRP, not a list). */
  levelPrices: Record<string, Decimal>;
  customerPrice: CustomerPriceFact | null;
  /** v_item_last_cost, else v_item_cost, else 0. */
  cost: Decimal;
}

export interface Applicable {
  source: PriceSource;
  price: Decimal | null;
  customer: Omit<CustomerPriceFact, 'unitPrice'> | null;
}

/** The price a line's rate is checked against: the customer's own price, else the order's level, else none. */
export function applicablePrice(item: ItemFacts, level: string): Applicable {
  if (item.customerPrice) {
    const { unitPrice, ...customer } = item.customerPrice;
    return { source: PriceSource.CUSTOMER, price: unitPrice, customer };
  }
  const price = level === 'MRP' ? (item.mrp.gt(0) ? item.mrp : null) : item.levelPrices[level] ?? null;
  return price !== null ? { source: PriceSource.LEVEL, price, customer: null } : { source: PriceSource.NONE, price: null, customer: null };
}

export interface PriceLineInput {
  lineId?: string | null;
  itemId: string;
  quantity: Prisma.Decimal.Value;
  unitPrice: Prisma.Decimal.Value;
  rateReason?: RateReason | null;
  rateNote?: string | null;
}

export interface PriceCheckInput {
  priceLevel: PriceLevel;
  isInterState: boolean;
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
  listPrice: Decimal | null;
  source: PriceSource;
  customer: Applicable['customer'];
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
  /** Only for callers with pricing:cost_view (see stripCost). */
  cost?: Decimal;
  marginPct?: Decimal | null;
}

export interface DiscountCheck {
  amount: Decimal;
  reason: DiscountReason | null;
  note: string | null;
  /** Invoice value before the discount (taxable + GST + freight). */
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

/** Runs the price rules on a set of lines and a discount (no writes). `items` must hold every line's item. */
export function checkPrices(input: PriceCheckInput, items: ReadonlyMap<string, ItemFacts>, rules: PriceRules): PriceCheck {
  const cutPct = rules.rateCutHoldPct;
  const minMargin = rules.minMarginPct;
  const factsOf = (itemId: string) => {
    const facts = items.get(itemId);
    if (!facts) throw new Error(`No price facts for item ${itemId}`);
    return facts;
  };

  const lines: LineCheck[] = input.items.map((l, index) => {
    const item = factsOf(l.itemId);
    const ap = applicablePrice(item, input.priceLevel);
    const rate = round2(new D(l.unitPrice));
    const list = ap.price;
    const needsReason = list === null || rate.minus(list).abs().gt(EPS);
    const note = l.rateNote?.trim() ?? '';
    const reasonMissing = needsReason && (!l.rateReason || (l.rateReason === RateReason.OTHER && note.length < 3));
    const cost = item.cost;
    const marginPct = rate.gt(0) ? round2(rate.minus(cost).times(100).div(rate)) : null;
    const belowCost = cost.gt(0) && rate.lt(cost.minus(EPS));
    return {
      index,
      lineId: l.lineId ?? null,
      itemId: item.itemId,
      name: item.name,
      rate,
      listPrice: list,
      source: ap.source,
      customer: ap.customer,
      deviationPct: list !== null && !list.isZero() ? round2(rate.minus(list).times(100).div(list)) : null,
      needsReason,
      reasonMissing,
      rateReason: l.rateReason ?? null,
      rateNote: note || null,
      cutHold: list !== null && rate.lt(list.times(new D(100).minus(cutPct)).div(100).minus(EPS)),
      above: list !== null && rate.gt(list.plus(EPS)),
      belowCost,
      belowMinMargin: !belowCost && cost.gt(0) && marginPct !== null && marginPct.lt(minMargin),
      cost,
      marginPct,
    };
  });

  const totals = orderTotals(
    input.items.map((l) => lineAmounts(l.quantity, l.unitPrice, factsOf(l.itemId).gstRate, input.isInterState)),
    input.extraCharges ?? 0,
    0,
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
      holdReasons.push(`${l.name}: ${inr(l.rate)} is ${l.deviationPct!.abs()}% below the ${SOURCE_WORD[l.source]} price ${inr(l.listPrice!)} (more than ${cutPct}%)`);
    }
    if (l.belowCost) holdReasons.push(`${l.name}: ${inr(l.rate)} is below cost`);
    if (l.belowMinMargin) warnings.push(`${l.name}: below the minimum margin (${minMargin}%)`);
    if (l.reasonMissing) {
      missing.push(
        l.listPrice === null
          ? `${l.name}: no list price — choose a reason for the rate typed`
          : `${l.name}: ${inr(l.rate)} differs from the ${SOURCE_WORD[l.source]} price ${inr(l.listPrice)} — choose a reason`,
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
}

/** True when the supervisor's approval covers every exception: the same or higher rates, the same or a lower discount. */
export function approvalCovers(approval: PriceApproval | null | undefined, check: PriceCheck): boolean {
  if (!check.needsApproval) return true;
  if (!approval) return false;
  const linesOk = check.lines
    .filter((l) => l.cutHold || l.belowCost)
    .every((l) => approval.lines.some((a) => a.itemId === l.itemId && l.rate.gte(new D(a.rate).minus(EPS))));
  return linesOk && (!check.discount.over || check.discount.amount.lte(new D(approval.discount).plus(EPS)));
}

/** What the supervisor approves: the exceptions as they stand. Rates and the discount only, never a cost. */
export function approvalFor(check: PriceCheck, by: string, note: string, at: Date = new Date()): PriceApproval {
  return {
    by,
    at: at.toISOString(),
    note,
    lines: check.lines.filter((l) => l.cutHold || l.belowCost).map((l) => ({ itemId: l.itemId, rate: toNumber(l.rate) })),
    discount: toNumber(check.discount.amount),
  };
}

/** One audit detail per line billed at another rate: rate, price that applied and reason, never a cost. */
export function rateOverrideDetails(check: PriceCheck, level: string): string[] {
  const details = check.lines
    .filter((l) => l.needsReason && l.rateReason)
    .map((l) => {
      const why = `${RATE_REASON_LABEL[l.rateReason!]}${l.rateNote ? `: ${l.rateNote}` : ''}`;
      if (l.listPrice === null) return `${l.name}: ${inr(l.rate)} typed (no list price) — ${why}`;
      const dev = l.deviationPct;
      const devText = dev === null ? '' : ` (${dev.gt(0) ? '+' : ''}${dev}%)`;
      return `${l.name}: ${inr(l.rate)} instead of the ${l.source === PriceSource.CUSTOMER ? 'customer' : LEVEL_LABEL[level] ?? level} price ${inr(l.listPrice)}${devText} — ${why}`;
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
      rate: toNumber(l.rate),
      listPrice: money(l.listPrice),
      source: l.source,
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

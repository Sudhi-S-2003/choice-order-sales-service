import { Prisma } from '@prisma/client';
import { CustomerCreditSnapshot } from '../../infrastructure/readers/customer-reader.service';
import { CreditRules } from '../../infrastructure/readers/compliance-settings-reader.service';
import { formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { BusinessDate, businessToday, daysBetween } from '../../common/utils/date.util';
import { round2 } from '../../common/utils/gst-calc.util';

/** Whole business days past a due date (YYYY-MM-DD), 0 while it is not yet past. */
export function daysPastDue(dueDate: BusinessDate, today: BusinessDate = businessToday()): number {
  return Math.max(0, daysBetween(dueDate, today));
}

/**
 * Dual-stage credit control, port of the blueprint's services/credit.ts. Keep it in step with
 * customer-receivables-service's CreditStandingService.
 *   Warn:  overdue bills inside the grace window, or utilisation at or above the warn %.
 *   Block: projected outstanding above the limit, no credit facility, or a bill overdue past the grace window.
 * A cash or UPI order never adds to the ledger, so it never blocks: an old bill only warns.
 */

export type StandingStage = 'GOOD' | 'WARN' | 'BLOCK';

/** Why a credit order is blocked, one entry per reason in `reasons` that blocks. */
export type CreditBlock = 'NO_CREDIT_FACILITY' | 'OVER_LIMIT' | 'OVERDUE';

export interface CreditAssessment {
  stage: StandingStage;
  reasons: string[];
  blocks: CreditBlock[];
  applies: boolean;
  limit: number;
  outstanding: number;
  overdueAmount: number;
  oldestOverdueDays: number;
  available: number;
  orderAmount: number;
  projected: number;
  availableAfter: number;
  /** null when there is outstanding money and no limit at all (the demo's Infinity, which JSON cannot carry). */
  utilisationPct: number | null;
}

export interface CreditCheck extends CreditAssessment {
  previousOutstanding: number;
  newProjectedOutstanding: number;
  creditLimitExceeded: boolean;
  overrideRequired: boolean;
}

/**
 * What already covers an order's credit: the supervisor's override (up to creditApprovedAmount) and the supervisor's allowance
 * (up to creditAllowanceAmount, release 0.1.0 S2). Each order row carries all three.
 */
export interface CreditCoverage {
  creditOverrideApproved: boolean;
  creditApprovedAmount: Prisma.Decimal | null;
  creditAllowanceAmount?: Prisma.Decimal | null;
}

export const NO_COVERAGE: CreditCoverage = { creditOverrideApproved: false, creditApprovedAmount: null, creditAllowanceAmount: ZERO };

/** The credit already approved on the order, by the override or under the allowance, whichever reaches further. */
export function coveredAmount(c: CreditCoverage): Prisma.Decimal {
  const approved = c.creditOverrideApproved && c.creditApprovedAmount ? c.creditApprovedAmount : ZERO;
  const allowed = c.creditAllowanceAmount ?? ZERO;
  return approved.gt(allowed) ? approved : allowed;
}

/** The amount is within what is already approved (nothing approved covers nothing). */
export function isCovered(c: CreditCoverage, amount: Prisma.Decimal): boolean {
  const covered = coveredAmount(c);
  return covered.gt(0) && amount.lte(covered);
}

/**
 * The supervisor's allowance passes an over-limit block and a bill overdue past the grace days, and nothing else: never a
 * customer without a credit facility (S2-CREDIT.md 3.7, NO_CREDIT_FACILITY).
 */
export function allowanceMayPass(a: Pick<CreditAssessment, 'blocks' | 'limit'>): boolean {
  return a.limit > 0 && a.blocks.length > 0 && a.blocks.every((b) => b === 'OVER_LIMIT' || b === 'OVERDUE');
}

export function assessCredit(
  s: CustomerCreditSnapshot,
  rules: CreditRules,
  orderAmount: Prisma.Decimal,
  paymentMode: string | null,
): CreditAssessment {
  const applies = paymentMode === 'CREDIT';
  const limit = s.creditLimit;
  const projected = s.currentOutstanding.plus(applies ? orderAmount : ZERO);
  const pct = limit.gt(0) ? round2(projected.times(100).div(limit)) : null;
  const oldestOverdueDays = s.oldestOverdueDueDate ? daysPastDue(s.oldestOverdueDueDate) : 0;

  const block: string[] = [];
  const blocks: CreditBlock[] = [];
  const warn: string[] = [];
  if (applies && limit.lte(0)) {
    block.push('No credit facility on this account');
    blocks.push('NO_CREDIT_FACILITY');
  }
  if (applies && limit.gt(0) && projected.gt(limit)) {
    block.push(`Exceeds credit limit by ${formatInr(projected.minus(limit))}`);
    blocks.push('OVER_LIMIT');
  }
  if (s.overdueAmount.gt(0) && oldestOverdueDays > rules.overdueGraceDays) {
    const reason = `Bill ${s.oldestOverdueRef ?? ''} overdue ${oldestOverdueDays} days (grace ${rules.overdueGraceDays})`;
    if (applies) {
      block.push(reason);
      blocks.push('OVERDUE');
    } else {
      warn.push(reason);
    }
  } else if (s.overdueAmount.gt(0)) {
    warn.push(`${formatInr(s.overdueAmount)} overdue, oldest ${oldestOverdueDays} day${oldestOverdueDays === 1 ? '' : 's'} past due`);
  }
  if (limit.gt(0) && pct !== null && pct.gte(rules.warnPct) && projected.lte(limit)) {
    warn.push(`${pct.toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toString()}% of credit limit used`);
  }

  return {
    stage: block.length ? 'BLOCK' : warn.length ? 'WARN' : 'GOOD',
    reasons: [...block, ...warn],
    blocks,
    applies,
    limit: toNumber(limit),
    outstanding: toNumber(s.currentOutstanding),
    overdueAmount: toNumber(s.overdueAmount),
    oldestOverdueDays,
    available: toNumber(limit.minus(s.currentOutstanding)),
    orderAmount: toNumber(orderAmount),
    projected: toNumber(projected),
    availableAfter: toNumber(limit.minus(projected)),
    utilisationPct: pct !== null ? toNumber(pct) : projected.gt(0) ? null : 0,
  };
}

/** The check on an order: what the override or the allowance already approved still covers up to its amount. */
export function creditCheckFor(
  s: CustomerCreditSnapshot,
  rules: CreditRules,
  amount: Prisma.Decimal,
  paymentMode: string | null,
  coverage: CreditCoverage,
): CreditCheck {
  const a = assessCredit(s, rules, amount, paymentMode);
  return {
    ...a,
    previousOutstanding: a.outstanding,
    newProjectedOutstanding: a.projected,
    creditLimitExceeded: a.applies && a.projected > a.limit,
    overrideRequired: a.applies && a.stage === 'BLOCK' && !isCovered(coverage, amount),
  };
}

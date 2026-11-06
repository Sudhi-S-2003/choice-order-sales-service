import { Prisma } from '@prisma/client';
import { CustomerCreditSnapshot } from '../../infrastructure/readers/customer-reader.service';
import { CreditRules } from '../../infrastructure/readers/compliance-settings-reader.service';
import { formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { daysPastDue } from '../../common/utils/date.util';
import { round2 } from '../../common/utils/gst-calc.util';

/**
 * Dual-stage credit control, port of the blueprint's services/credit.ts. Keep it in step with
 * customer-receivables-service's CreditStandingService.
 *   Warn:  overdue bills inside the grace window, or utilisation at or above the warn %.
 *   Block: projected outstanding above the limit, no credit facility, or a bill overdue past the grace window.
 * A cash or UPI order never adds to the ledger, so it never blocks: an old bill only warns.
 */

export type StandingStage = 'GOOD' | 'WARN' | 'BLOCK';

export interface CreditAssessment {
  stage: StandingStage;
  reasons: string[];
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
  const warn: string[] = [];
  if (applies && limit.lte(0)) block.push('No credit facility on this account');
  if (applies && limit.gt(0) && projected.gt(limit)) block.push(`Exceeds credit limit by ${formatInr(projected.minus(limit))}`);
  if (s.overdueAmount.gt(0) && oldestOverdueDays > rules.overdueGraceDays) {
    (applies ? block : warn).push(`Bill ${s.oldestOverdueRef ?? ''} overdue ${oldestOverdueDays} days (grace ${rules.overdueGraceDays})`);
  } else if (s.overdueAmount.gt(0)) {
    warn.push(`${formatInr(s.overdueAmount)} overdue, oldest ${oldestOverdueDays} day${oldestOverdueDays === 1 ? '' : 's'} past due`);
  }
  if (limit.gt(0) && pct !== null && pct.gte(rules.warnPct) && projected.lte(limit)) {
    warn.push(`${pct.toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toString()}% of credit limit used`);
  }

  return {
    stage: block.length ? 'BLOCK' : warn.length ? 'WARN' : 'GOOD',
    reasons: [...block, ...warn],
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

/** The check on an order: an approved override still covers up to the amount approved. */
export function creditCheckFor(
  s: CustomerCreditSnapshot,
  rules: CreditRules,
  amount: Prisma.Decimal,
  paymentMode: string | null,
  override: { creditOverrideApproved: boolean; creditApprovedAmount: Prisma.Decimal | null },
): CreditCheck {
  const a = assessCredit(s, rules, amount, paymentMode);
  const covered = override.creditOverrideApproved && override.creditApprovedAmount !== null && amount.lte(override.creditApprovedAmount);
  return {
    ...a,
    previousOutstanding: a.outstanding,
    newProjectedOutstanding: a.projected,
    creditLimitExceeded: a.applies && a.projected > a.limit,
    overrideRequired: a.applies && a.stage === 'BLOCK' && !covered,
  };
}

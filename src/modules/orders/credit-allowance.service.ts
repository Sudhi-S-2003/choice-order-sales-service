import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { CreditAllowance, CreditAllowanceKind, CreditAllowanceStatus, CreditAllowanceUseKind, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { assertCustomerActive } from './channel-policy';
import { act, Actor, OrderLifecycleService } from './order-lifecycle.service';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { businessDateOf, formatBusinessDate, fromDbDate, toDbDate } from '../../common/utils/date.util';
import { uuidv7 } from '../../common/utils/uuidv7.util';
import { boundedList } from '../../common/dto/bounded-list';
import { dateRange } from '../../common/dto/list-query';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import {
  CREDIT_ALLOWANCE_STATUSES,
  ListCreditAllowancesQueryDto,
  RevokeCreditAllowanceDto,
  UpdateCreditAllowanceDto,
} from './dto/order.dto';

/**
 * The supervisor's credit allowance (release 0.1.0, S2; choice-doc plans/0.1.0/S2-CREDIT.md 3.7, S2-BUILD-CONTRACT.md section 7).
 *
 * Given while approving a credit hold, it lets that customer's over-limit and overdue-past-grace blocks pass, up to an amount a
 * day, with no new approval: for today only (TODAY) or a day at a time until an end date or until revoked (STANDING). One
 * live allowance per customer: a new one ends the old, whose uses stay (D-C5). The day is the Indian business date.
 *
 * A use happens inside the transaction that changes the order's status (claim, then record): the allowance row is read FOR
 * SHARE, then the day's row takes the conditional update used = used + x WHERE used + x <= amountPerDay. When no row is updated
 * there is not enough left and the bill goes to the credit hold as before, so two bills at once cannot overspend. A bill
 * cancelled, credit-rejected or price-rejected the same business day gives back what it counted that day (a RETURN row);
 * a later day gives back nothing.
 */

type Tx = Prisma.TransactionClient;

export type AllowanceStatus = (typeof CREDIT_ALLOWANCE_STATUSES)[number];

type AllowanceTerms = Pick<CreditAllowance, 'kind' | 'amountPerDay' | 'startDate' | 'endDate' | 'status'>;

/** A use the day's row has taken: recorded on the order once its status is set (record). */
export interface AllowanceClaim {
  allowanceId: string;
  businessDate: string;
  amount: Prisma.Decimal;
  amountPerDay: Prisma.Decimal;
  leftAfter: Prisma.Decimal;
}

/** The live allowance as the use reads it, FOR SHARE. */
interface LiveAllowanceRow {
  id: string;
  kind: CreditAllowanceKind;
  amountPerDay: Prisma.Decimal | string | number;
  startDate: Date | string;
  endDate: Date | string | null;
  status: CreditAllowanceStatus;
}

/** "22 Nov 2026", from YYYY-MM-DD: the date module's format (a single-digit day is padded, "01 Dec 2026"). */
export const dateLabel = formatBusinessDate;

/** Runs on `day` (YYYY-MM-DD): stored ACTIVE, started, and not past its last day. A TODAY allowance's last day is its first. */
export function runsOn(a: AllowanceTerms, day: string): boolean {
  const start = fromDbDate(a.startDate)!;
  const end = fromDbDate(a.endDate);
  return a.status === CreditAllowanceStatus.ACTIVE && start <= day && (end === null || day <= end);
}

export function allowanceStatusOn(a: AllowanceTerms, day: string): AllowanceStatus {
  if (a.status === CreditAllowanceStatus.REVOKED) return 'REVOKED';
  return runsOn(a, day) ? 'ACTIVE' : 'ENDED';
}

/** "up to ₹5,000.00 for 22 Nov 2026", "₹3,000.00 a day until 30 Nov 2026", "₹3,000.00 a day until revoked". */
export function describeAllowance(a: Pick<CreditAllowance, 'kind' | 'amountPerDay' | 'startDate' | 'endDate'>): string {
  if (a.kind === CreditAllowanceKind.TODAY) return `up to ${formatInr(a.amountPerDay)} for ${dateLabel(fromDbDate(a.startDate)!)}`;
  const end = fromDbDate(a.endDate);
  return `${formatInr(a.amountPerDay)} a day ${end ? `until ${dateLabel(end)}` : 'until revoked'}`;
}

/** What is left on `day` of an allowance that used `used` that day: nothing once it no longer runs. */
export function leftOn(a: AllowanceTerms, day: string, used: Prisma.Decimal): Prisma.Decimal {
  if (!runsOn(a, day)) return ZERO;
  const left = dec(a.amountPerDay).minus(used);
  return left.gt(0) ? left : ZERO;
}

/**
 * The list's status filter as database conditions on `day`: ACTIVE runs today; ENDED was replaced or is past its last day;
 * REVOKED was revoked. The (companyId, status, createdAt, id) index serves the stored part.
 */
export function allowanceStatusWhere(statuses: readonly AllowanceStatus[], day: string): Prisma.CreditAllowanceWhereInput[] {
  const today = toDbDate(day);
  const clauses: Record<AllowanceStatus, Prisma.CreditAllowanceWhereInput[]> = {
    ACTIVE: [{ status: CreditAllowanceStatus.ACTIVE, startDate: { lte: today }, OR: [{ endDate: null }, { endDate: { gte: today } }] }],
    ENDED: [{ status: CreditAllowanceStatus.ENDED }, { status: CreditAllowanceStatus.ACTIVE, endDate: { lt: today } }],
    REVOKED: [{ status: CreditAllowanceStatus.REVOKED }],
  };
  return [...new Set(statuses)].flatMap((s) => clauses[s]);
}

/** The names of who gave, changed and revoked an allowance; null where the staff directory has none. */
export function namesOn(a: Pick<CreditAllowance, 'grantedBy' | 'changedBy' | 'revokedBy'>, names: Map<string, string>) {
  const nameOf = (id: string | null) => (id ? names.get(id) ?? null : null);
  return { grantedByName: nameOf(a.grantedBy), changedByName: nameOf(a.changedBy), revokedByName: nameOf(a.revokedBy) };
}

const requireReason = (reason: string | undefined, what: string): string => {
  const text = reason?.trim();
  if (!text) {
    throw new UnprocessableEntityException({ error: ERROR_CODES.REASON_REQUIRED, message: `Give a reason to ${what} the allowance.` });
  }
  return text;
};

@Injectable()
export class CreditAllowanceService {
  private readonly logger = new Logger(CreditAllowanceService.name);

  /** The clock the business day is read from. */
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly customerReader: CustomerReaderService,
    private readonly staffReader: StaffReaderService,
  ) {}

  // ---------------------------------------------------------------------------
  // Inside an order's status transaction
  // ---------------------------------------------------------------------------

  /**
   * Takes `amount` from what the customer's live allowance has left today, or nothing (null): no allowance running today, or
   * not enough left. Call it in the transaction that sets the order's status, after locking the order (lifecycle.lock), and
   * record the claim on the order in the same transaction (record).
   */
  async claim(tx: Tx, companyId: string, customerId: string, amount: Prisma.Decimal): Promise<AllowanceClaim | null> {
    if (amount.lte(0)) return null;
    const day = businessDateOf(this.now());
    // FOR SHARE: a change, a revoke or a new grant waits for this transaction; this one waits for theirs, then reads what they wrote
    const [live] = await tx.$queryRaw<LiveAllowanceRow[]>`
      SELECT "id", "kind", "amountPerDay", "startDate", "endDate", "status"
        FROM "credit_allowances"
       WHERE "companyId" = ${companyId} AND "customerId" = ${customerId}::uuid AND "status" = 'ACTIVE'
         FOR SHARE`;
    if (!live) return null;
    const amountPerDay = dec(live.amountPerDay);
    const terms = { ...live, amountPerDay, startDate: new Date(live.startDate), endDate: live.endDate === null ? null : new Date(live.endDate) };
    if (!runsOn(terms, day)) return null;
    const date = toDbDate(day);
    // The day's row, made by the day's first use (INSERT ... ON CONFLICT DO NOTHING)
    await tx.creditAllowanceDay.createMany({ data: [{ allowanceId: live.id, businessDate: date }], skipDuplicates: true });
    // The use: used = used + amount WHERE used + amount <= amountPerDay. PostgreSQL re-checks the condition on the latest row
    // after waiting for another use of the same day, so the second of two bills at once finds what the first left
    const taken = await tx.creditAllowanceDay.updateMany({
      where: { allowanceId: live.id, businessDate: date, used: { lte: amountPerDay.minus(amount) } },
      data: { used: { increment: amount } },
    });
    if (taken.count !== 1) return null;
    const { used } = await tx.creditAllowanceDay.findUniqueOrThrow({
      where: { allowanceId_businessDate: { allowanceId: live.id, businessDate: date } },
      select: { used: true },
    });
    const left = amountPerDay.minus(used);
    return { allowanceId: live.id, businessDate: day, amount, amountPerDay, leftAfter: left.gt(0) ? left : ZERO };
  }

  /** The use row (one per allowance, order, day and kind: a second use the same day adds to it) and CREDIT_ALLOWANCE_USED. */
  async record(tx: Tx, claim: AllowanceClaim, order: { id: string; customerName: string }, status: OrderStatus, actor: Actor) {
    await this.addUse(tx, claim.allowanceId, order.id, claim.businessDate, CreditAllowanceUseKind.USE, claim.amount, actor);
    await this.lifecycle.audit(
      tx,
      order.id,
      status,
      status,
      actor,
      act('CREDIT_ALLOWANCE_USED', `${order.customerName}: ${formatInr(claim.amount)} of credit passed under the supervisor's allowance; ${formatInr(claim.leftAfter)} left today`),
    );
  }

  /**
   * The order is cancelled, credit-rejected or price-rejected: what it counted today on any allowance comes back (a RETURN row,
   * used - x) with CREDIT_ALLOWANCE_RETURNED. What it counted on an earlier day stays counted. Call it after the order's status
   * change, in the same transaction. Returns what came back.
   */
  async giveBack(tx: Tx, order: { id: string; customerName: string }, status: OrderStatus, actor: Actor): Promise<Prisma.Decimal> {
    const day = businessDateOf(this.now());
    const date = toDbDate(day);
    const rows = await tx.creditAllowanceUse.findMany({ where: { orderId: order.id, businessDate: date } });
    const net = new Map<string, Prisma.Decimal>();
    for (const r of rows) {
      const so = net.get(r.allowanceId) ?? ZERO;
      net.set(r.allowanceId, r.kind === CreditAllowanceUseKind.USE ? so.plus(r.amount) : so.minus(r.amount));
    }
    let total = ZERO;
    for (const [allowanceId, amount] of net) {
      if (amount.lte(0)) continue;
      const back = await tx.creditAllowanceDay.updateMany({
        where: { allowanceId, businessDate: date, used: { gte: amount } },
        data: { used: { decrement: amount } },
      });
      if (back.count !== 1) {
        this.logger.error(`Allowance ${allowanceId}: ${formatInr(amount)} of order ${order.id} could not be given back on ${day}`);
        continue;
      }
      await this.addUse(tx, allowanceId, order.id, day, CreditAllowanceUseKind.RETURN, amount, actor);
      const allowance = await tx.creditAllowance.findUniqueOrThrow({ where: { id: allowanceId } });
      const { used } = await tx.creditAllowanceDay.findUniqueOrThrow({
        where: { allowanceId_businessDate: { allowanceId, businessDate: date } },
        select: { used: true },
      });
      await this.lifecycle.audit(
        tx,
        order.id,
        status,
        status,
        actor,
        act('CREDIT_ALLOWANCE_RETURNED', `${order.customerName}: ${formatInr(amount)} back to the supervisor's allowance; ${formatInr(leftOn(allowance, day, used))} left today`),
      );
      total = total.plus(amount);
    }
    return total;
  }

  /**
   * giveBack for an order that stays covered by what an earlier day counted (a cancel, a price reject): the credit the allowance
   * covers on the order falls by what came back, and the order leaves the allowance when nothing is left.
   */
  async returnFor(
    tx: Tx,
    order: { id: string; customerName: string; creditAllowanceAmount: Prisma.Decimal },
    status: OrderStatus,
    actor: Actor,
  ): Promise<Prisma.Decimal> {
    const back = await this.giveBack(tx, order, status, actor);
    if (back.lte(0)) return back;
    const left = order.creditAllowanceAmount.minus(back);
    await tx.salesOrder.update({
      where: { id: order.id },
      data: left.gt(0) ? { creditAllowanceAmount: left } : { creditAllowanceAmount: ZERO, creditAllowanceId: null },
    });
    return back;
  }

  /**
   * Gives a new allowance while the supervisor approves `order`, ending the customer's live one (D-C5: its uses stay), with
   * CREDIT_ALLOWANCE_GIVEN. The caller then claims the bill's first use on it. Checks on the amount and the customer are the
   * caller's (OrderWorkflowService.approveCredit), made before the transaction.
   */
  async grant(
    tx: Tx,
    input: {
      companyId: string;
      customerId: string;
      customerName: string;
      order: { id: string; orderNo: string; status: OrderStatus };
      kind: CreditAllowanceKind;
      amountPerDay: Prisma.Decimal;
      endDate: string | null;
      reason: string;
      actor: Actor;
    },
  ): Promise<CreditAllowance> {
    const now = this.now();
    const day = businessDateOf(now);
    const id = uuidv7();
    const old = await tx.creditAllowance.findFirst({ where: { companyId: input.companyId, customerId: input.customerId, status: CreditAllowanceStatus.ACTIVE } });
    if (old) {
      await tx.creditAllowance.updateMany({
        where: { id: old.id, status: CreditAllowanceStatus.ACTIVE },
        data: { status: CreditAllowanceStatus.ENDED, endedAt: now, replacedById: id },
      });
    }
    let created: CreditAllowance;
    try {
      created = await tx.creditAllowance.create({
        data: {
          id,
          companyId: input.companyId,
          customerId: input.customerId,
          customerName: input.customerName,
          kind: input.kind,
          amountPerDay: input.amountPerDay,
          startDate: toDbDate(day),
          endDate: input.kind === CreditAllowanceKind.TODAY ? toDbDate(day) : input.endDate ? toDbDate(input.endDate) : null,
          sourceOrderId: input.order.id,
          sourceOrderNo: input.order.orderNo,
          grantedBy: input.actor.id,
          reason: input.reason,
        },
      });
    } catch (err) {
      // The partial unique index: another allowance for this customer was given at the same moment
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          error: ERROR_CODES.ALLOWANCE_CHANGED,
          message: `Another allowance for ${input.customerName} was just given. Reload and try again.`,
        });
      }
      throw err;
    }
    const ends = old && runsOn(old, day) ? `; it replaces ${describeAllowance(old)}` : '';
    await this.lifecycle.audit(
      tx,
      input.order.id,
      input.order.status,
      input.order.status,
      input.actor,
      act('CREDIT_ALLOWANCE_GIVEN', `${input.customerName}: ${describeAllowance(created)}, given approving ${input.order.orderNo}: ${input.reason}${ends}`),
    );
    return created;
  }

  // ---------------------------------------------------------------------------
  // Routes
  // ---------------------------------------------------------------------------

  /**
   * GET /orders/credit-allowances: page or cursor on (createdAt, id), filters in the database, today's figures and the staff
   * names in one read each. The date range is on createdAt, so the (companyId, createdAt, id) index serves it with the
   * keyset. A kind, a customer and each stored status have their own.
   */
  async list(companyId: string, query: ListCreditAllowancesQueryDto) {
    const day = businessDateOf(this.now());
    const where: Prisma.CreditAllowanceWhereInput = { companyId };
    if (query.customerId) where.customerId = query.customerId;
    // Both kinds is no filter
    const kinds = [...new Set(query.kind ?? [])] as CreditAllowanceKind[];
    if (kinds.length === 1) where.kind = kinds[0];
    const given = dateRange(query.from, query.to);
    if (given) where.createdAt = given;
    // Each stored status its own range of (companyId, status, createdAt, id)
    const each = query.status?.length ? allowanceStatusWhere(query.status, day) : [];
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: query.sortBy, sortOrder: query.sortOrder, date: true },
      where,
      (args) => this.prisma.creditAllowance.findMany(args),
      (args) => this.prisma.creditAllowance.count(args),
      each.length === 0 ? undefined : { each, keys: (args) => this.prisma.creditAllowance.findMany({ ...args, select: { id: true, createdAt: true } }) },
    );
    const [used, names] = await Promise.all([
      this.usedOn(this.prisma, rows.map((r) => r.id), day),
      this.staffNames(rows.flatMap((r) => [r.grantedBy, r.changedBy, r.revokedBy]).filter((id): id is string => !!id)),
    ]);
    return { items: rows.map((a) => ({ ...this.toView(a, day, used.get(a.id) ?? ZERO), ...namesOn(a, names) })), pagination, nextCursor };
  }

  /**
   * Who gave, changed and revoked, by name, as the order list does. The list never fails for them: when the staff directory
   * cannot be read, the rows keep their ids and the names are null.
   */
  private async staffNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    try {
      return await this.staffReader.namesOf(unique);
    } catch {
      this.logger.warn('Staff names could not be read for the allowance list; the rows carry the ids only');
      return new Map();
    }
  }

  /** GET /orders/credit-allowances/left: order entry's preview of what the customer's allowance has left today. */
  async left(companyId: string, customerId: string) {
    const customer = await this.customerReader.getCreditSnapshot(customerId);
    if (customer.companyId !== companyId) {
      throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${customerId} does not exist in ${companyId}` });
    }
    const creditFacility = customer.creditLimit.gt(0);
    const day = businessDateOf(this.now());
    const live = creditFacility ? await this.liveAllowance(companyId, customerId, day) : null;
    if (!live) return { customerId, creditFacility, leftToday: 0, allowance: null };
    const view = this.toView(live.allowance, day, live.used);
    return { customerId, creditFacility, leftToday: view.leftToday, allowance: view };
  }

  /** What the customer's allowance has left today (0 with none running): the counter's check before it takes any money. */
  async leftToday(companyId: string, customerId: string): Promise<Prisma.Decimal> {
    const day = businessDateOf(this.now());
    const live = await this.liveAllowance(companyId, customerId, day);
    return live ? leftOn(live.allowance, day, live.used) : ZERO;
  }

  /** PUT /orders/credit-allowances/:id: the amount a day, or a standing allowance's last day, with a reason. */
  async change(actor: Actor, companyId: string, id: string, dto: UpdateCreditAllowanceDto) {
    const reason = requireReason(dto.reason, 'change');
    const amount = dto.amount === undefined || dto.amount === null ? null : dec(dto.amount);
    if (amount === null && dto.endDate === undefined) {
      throw new BadRequestException({ error: ERROR_CODES.NO_CHANGES, message: 'Change the amount a day or the last day.' });
    }
    // A deactivated customer's allowance is not changed (M3), only revoked. The customer is read before the transaction (another
    // database); an allowance that is not there is refused by findRunning
    const target = await this.prisma.creditAllowance.findFirst({ where: { id, companyId }, select: { customerId: true } });
    if (target) assertCustomerActive(await this.customerReader.getCreditSnapshot(target.customerId), 'changing their credit allowance');
    return this.prisma.$transaction(async (tx) => {
      const day = businessDateOf(this.now());
      const a = await this.findRunning(tx, companyId, id, day, 'changed');
      const data: Prisma.CreditAllowanceUpdateManyMutationInput = {};
      if (amount !== null && !amount.equals(a.amountPerDay)) data.amountPerDay = amount;
      if (dto.endDate !== undefined && (dto.endDate ?? null) !== fromDbDate(a.endDate)) {
        if (a.kind === CreditAllowanceKind.TODAY) {
          throw new BadRequestException({ error: ERROR_CODES.INVALID_END_DATE, message: 'An allowance for today ends today. Give a standing allowance for longer.' });
        }
        if (dto.endDate && dto.endDate < day) {
          throw new BadRequestException({ error: ERROR_CODES.END_IN_PAST, message: `The last day cannot be before today (${dateLabel(day)}).` });
        }
        data.endDate = dto.endDate ? toDbDate(dto.endDate) : null;
      }
      if (Object.keys(data).length === 0) {
        throw new BadRequestException({ error: ERROR_CODES.NO_CHANGES, message: `The allowance is already ${describeAllowance(a)}.` });
      }
      const changed = await tx.creditAllowance.updateMany({
        where: { id, status: CreditAllowanceStatus.ACTIVE },
        data: { ...data, changedBy: actor.id, changedAt: this.now(), changeReason: reason },
      });
      if (changed.count !== 1) throw this.endedMeanwhile(a);
      const after = await tx.creditAllowance.findUniqueOrThrow({ where: { id } });
      await this.auditOnSource(tx, a, actor, act('CREDIT_ALLOWANCE_CHANGED', `${a.customerName}: ${describeAllowance(a)} → ${describeAllowance(after)}: ${reason}`));
      const used = await this.usedOn(tx, [id], day);
      return this.toView(after, day, used.get(id) ?? ZERO);
    });
  }

  /** POST /orders/credit-allowances/:id/revoke: ends it now, with a reason. Bills already passed keep it. */
  async revoke(actor: Actor, companyId: string, id: string, dto: RevokeCreditAllowanceDto) {
    const reason = requireReason(dto.reason, 'revoke');
    return this.prisma.$transaction(async (tx) => {
      const day = businessDateOf(this.now());
      const a = await this.findRunning(tx, companyId, id, day, 'revoked');
      const revoked = await tx.creditAllowance.updateMany({
        where: { id, status: CreditAllowanceStatus.ACTIVE },
        data: { status: CreditAllowanceStatus.REVOKED, revokedBy: actor.id, revokedAt: this.now(), revokeReason: reason },
      });
      if (revoked.count !== 1) throw this.endedMeanwhile(a);
      const after = await tx.creditAllowance.findUniqueOrThrow({ where: { id } });
      await this.auditOnSource(tx, a, actor, act('CREDIT_ALLOWANCE_REVOKED', `${a.customerName}: ${describeAllowance(a)} revoked: ${reason}`));
      const used = await this.usedOn(tx, [id], day);
      return this.toView(after, day, used.get(id) ?? ZERO);
    });
  }

  /** For the order detail: the allowance the order passed under, what it counted there (net of give-backs), and what is left today. */
  async orderAllowance(order: { id: string; creditAllowanceId: string | null; creditAllowanceAmount: Prisma.Decimal }) {
    if (!order.creditAllowanceId) return null;
    const day = businessDateOf(this.now());
    const allowance = await this.prisma.creditAllowance.findUnique({ where: { id: order.creditAllowanceId } });
    if (!allowance) return null;
    const uses = await this.prisma.creditAllowanceUse.findMany({ where: { orderId: order.id, allowanceId: allowance.id }, select: { kind: true, amount: true } });
    const counted = uses.reduce((acc, u) => (u.kind === CreditAllowanceUseKind.USE ? acc.plus(u.amount) : acc.minus(u.amount)), ZERO);
    const used = await this.usedOn(this.prisma, [allowance.id], day);
    const view = this.toView(allowance, day, used.get(allowance.id) ?? ZERO);
    return {
      id: view.id,
      kind: view.kind,
      label: view.label,
      status: view.status,
      counted: toNumber(counted),
      coveredUpTo: toNumber(order.creditAllowanceAmount),
      leftToday: view.leftToday,
    };
  }

  toView(a: CreditAllowance, day: string, usedToday: Prisma.Decimal) {
    return {
      id: a.id,
      companyId: a.companyId,
      customerId: a.customerId,
      customerName: a.customerName,
      kind: a.kind,
      label: describeAllowance(a),
      amountPerDay: toNumber(a.amountPerDay),
      startDate: fromDbDate(a.startDate),
      endDate: fromDbDate(a.endDate),
      status: allowanceStatusOn(a, day),
      usedToday: toNumber(usedToday),
      leftToday: toNumber(leftOn(a, day, usedToday)),
      sourceOrderId: a.sourceOrderId,
      sourceOrderNo: a.sourceOrderNo,
      grantedBy: a.grantedBy,
      reason: a.reason,
      changedBy: a.changedBy,
      changedAt: a.changedAt?.toISOString() ?? null,
      changeReason: a.changeReason,
      revokedBy: a.revokedBy,
      revokedAt: a.revokedAt?.toISOString() ?? null,
      revokeReason: a.revokeReason,
      endedAt: a.endedAt?.toISOString() ?? null,
      replacedById: a.replacedById,
      createdAt: a.createdAt.toISOString(),
    };
  }

  // ---------------------------------------------------------------------------

  private async addUse(tx: Tx, allowanceId: string, orderId: string, day: string, kind: CreditAllowanceUseKind, amount: Prisma.Decimal, actor: Actor) {
    const businessDate = toDbDate(day);
    await tx.creditAllowanceUse.upsert({
      where: { allowanceId_orderId_businessDate_kind: { allowanceId, orderId, businessDate, kind } },
      create: { allowanceId, orderId, businessDate, kind, amount, actorId: actor.id },
      update: { amount: { increment: amount }, actorId: actor.id, at: this.now() },
    });
  }

  private async liveAllowance(companyId: string, customerId: string, day: string) {
    const allowance = await this.prisma.creditAllowance.findFirst({ where: { companyId, customerId, status: CreditAllowanceStatus.ACTIVE } });
    if (!allowance || !runsOn(allowance, day)) return null;
    const used = await this.usedOn(this.prisma, [allowance.id], day);
    return { allowance, used: used.get(allowance.id) ?? ZERO };
  }

  private async usedOn(client: Tx | PrismaService, ids: string[], day: string): Promise<Map<string, Prisma.Decimal>> {
    if (ids.length === 0) return new Map();
    const days = await client.creditAllowanceDay.findMany({ where: { allowanceId: { in: ids }, businessDate: toDbDate(day) }, select: { allowanceId: true, used: true } });
    return new Map(days.map((d) => [d.allowanceId, d.used]));
  }

  /** Another company's allowance does not exist here. One that has ended or was revoked cannot change. */
  private async findRunning(tx: Tx, companyId: string, id: string, day: string, action: string) {
    const a = await tx.creditAllowance.findFirst({ where: { id, companyId } });
    if (!a) throw new NotFoundException({ error: ERROR_CODES.ALLOWANCE_NOT_FOUND, message: `Allowance ${id} does not exist` });
    if (!runsOn(a, day)) {
      const why = a.status === CreditAllowanceStatus.REVOKED ? 'was revoked' : a.status === CreditAllowanceStatus.ENDED ? 'was replaced by a newer one' : 'has ended';
      throw new ConflictException({
        error: ERROR_CODES.ALLOWANCE_ENDED,
        message: `The allowance for ${a.customerName} (${describeAllowance(a)}) ${why}; it can no longer be ${action}.`,
        details: { allowanceId: a.id, status: allowanceStatusOn(a, day) },
      });
    }
    return a;
  }

  private endedMeanwhile(a: CreditAllowance) {
    return new ConflictException({
      error: ERROR_CODES.ALLOWANCE_ENDED,
      message: `The allowance for ${a.customerName} was revoked or replaced meanwhile. Reload to see it.`,
      details: { allowanceId: a.id },
    });
  }

  /** A change or revoke has no order of its own: it is audited on the bill the allowance was given with, in its current status. */
  private async auditOnSource(tx: Tx, a: CreditAllowance, actor: Actor, note: string) {
    const source = await tx.salesOrder.findUnique({ where: { id: a.sourceOrderId }, select: { status: true } });
    if (!source) {
      this.logger.error(`Allowance ${a.id}: its order ${a.sourceOrderId} is gone; not audited: ${note}`);
      return;
    }
    await this.lifecycle.audit(tx, a.sourceOrderId, source.status, source.status, actor, note);
  }
}

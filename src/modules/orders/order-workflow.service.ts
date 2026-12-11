import { BadRequestException, Injectable, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException, UnprocessableEntityException, Logger } from '@nestjs/common';
import { CreditAllowance, CreditAllowanceKind, CreditStatus, DiscrepancyReason, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { LogisticsReaderService } from '../../infrastructure/readers/logistics-reader.service';
import { assertCustomerActive } from './channel-policy';
import { act, OrderLifecycleService, Actor } from './order-lifecycle.service';
import { OrdersService } from './orders.service';
import { AllowanceClaim, CreditAllowanceService, dateLabel } from './credit-allowance.service';
import { coveredAmount } from './credit-policy';
import { businessDateOf, fromDbDate, parseBusinessDate, parseInstant, toDbDate } from '../../common/utils/date.util';
import {
  CreditAllowanceGrantDto,
  CreditApprovalDto,
  CreditDecisionDto,
  MoveBillingOwnerDto,
  RecheckOrderDto,
  CancelOrderDto,
  RevokeOrderDto,
  ListCreditOverridesQueryDto,
} from './dto/order.dto';
import { boundedList, inChunks } from '../../common/dto/bounded-list';
import { dateRange } from '../../common/dto/list-query';
import {
  CANCELLABLE_STATUSES,
  DISCREPANCY_LABELS,
  ERROR_CODES,
  KAFKA_EVENTS,
  RECHECK_FROM_STATUSES,
  RESERVATION_FAILURE_WORDS,
} from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { freightWithGst } from '../../common/utils/gst-calc.util';
import { CreditTerms, invoiceDueDate } from '../../common/utils/due-date.util';
import { CLEAR_DISCREPANCY, deliveredLateOf, eventItems, isEditable, isInvoicedUnreleased, isReloading, OrderWithItems, toOrderView } from './order-view.mapper';
import { statusAfterHold } from './price-check';
import { countOf } from '../../common/utils/plural.util';
import { invoiceText } from '../../common/utils/invoice-number.util';
import { batchLabel } from './batch-cost';

export interface InventoryVerifiedEvent {
  orderId: string;
  verifiedBy: string;
  itemCount?: number;
}

export interface InventoryDiscrepancyEvent {
  orderId: string;
  flaggedBy: string;
  // One entry per flagged pick line: an order line picked from several batches may have several
  discrepancies: Array<{
    orderItemId: string;
    requestedQty?: number;
    verifiedQty: number;
    // What the pick line fell short by (all of a wrong batch): inventory released as much of its reservation
    shortageQty?: number;
    reason?: string;
    notes?: string;
    // On WRONG_BATCH (release 0.1.0 A7): the batch the godown picked, always recorded (D-B6)
    pickedBatchId?: string | null;
    pickedBatchNumber?: string | null;
    pickedLot?: number | null;
  }>;
}

/** choice.inventory.reservation_failed: the godown's message, and since A7 its reasonCode. */
export interface ReservationFailedEvent {
  orderId: string;
  reason: string;
  reasonCode?: string | null;
}

/**
 * What billing reads on the draft a refused reservation returns (A7): for a batch or shelf-life code, what happened and what to
 * do, around the godown's own message (the item, how much is short); for any other code the godown's message, as before.
 */
export function reservationFailureNote(event: Pick<ReservationFailedEvent, 'reason' | 'reasonCode'>): string {
  const reason = (event.reason ?? '').trim();
  const words = event.reasonCode ? RESERVATION_FAILURE_WORDS[event.reasonCode] : undefined;
  if (!words) return reason || 'The godown could not reserve the stock.';
  return [words.lead, reason && (/[.!?]$/.test(reason) ? reason : `${reason}.`), words.next].filter(Boolean).join(' ');
}

export interface TripReleasedEvent {
  tripId: string;
  tripNumber?: string;
  vehicleReg?: string;
  releasedBy?: string;
  releasedAt?: string;
  // The trip's driver; older producers leave it out
  driverId?: string | null;
  orders: Array<{
    orderId: string;
    // Null while Tally has not given the number (0.2.0 step 4-2): it arrives as choice.compliance.document_minted
    invoiceNo: string | null;
    // Invoice value with the freight added at staging
    grandTotal?: number;
    extraCharges?: number;
    stopPriority?: number;
    einvoice?: Prisma.InputJsonValue | null;
    ewayBill?: Prisma.InputJsonValue | null;
  }>;
}

// compliance-statutory-events use the standard envelope: the fields sit under `payload`
export interface ComplianceEnvelope<T> {
  eventType: string;
  actorId?: string;
  payload: T;
}

export interface DocumentMintedPayload {
  orderId: string;
  docType: string;
  docNo: string;
  // The document's moment (RFC 3339, Z) and its business date (YYYY-MM-DD), since P9
  invoicedAt: string | null;
  invoiceDate: string | null;
  irn: string | null;
  ackNo: string | null;
  ewbNo: string | null;
  einvoiceStatus: string;
  ewayBillStatus: string;
  isSandbox: boolean;
}

export interface EInvoiceCancelledPayload {
  orderId: string;
  docType: string;
  docNo: string;
  irn: string | null;
  reasonCode: string | null;
  cancelledAt: string | null;
}

export interface EwayBillCancelledPayload {
  orderId: string;
  docType: string;
  docNo: string;
  ewbNo: string | null;
  reasonCode: string | null;
  cancelledAt: string | null;
}

export interface DeliveredEvent {
  tripId: string;
  orderId: string;
  deliveredByDriverId: string;
  receiverName?: string;
  podPhotoUrl?: string;
  notes?: string;
  geo?: string;
  deliveredAt?: string;
  collection?: Array<{ mode: string; amount: number; reference?: string | null }>;
}

const SYSTEM_ROLE = (service: string) => `SYSTEM:${service}`;

// Godown results only apply while the order is waiting on the godown
const AWAITING_GODOWN: OrderStatus[] = [OrderStatus.PENDING_INVENTORY, OrderStatus.RECHECK];

const shortName = (name: string | undefined, fallback: string) => name?.split(' (')[0] ?? fallback;

// Off its truck: the snapshots of the trip go with it, the trip's driver too
const OFF_TRUCK = { deliveryTripId: null, tripNumber: null, vehicleReg: null, tripStopPriority: null, tripDriverId: null };

/** The trip's driver as a dispatch event gives it: a driver's id, null for none, undefined when the event has no field. */
type EventDriver = string | null | undefined;

/** logistics' top-level driverId, read leniently: anything but a non-empty string or null counts as not sent. */
const eventDriver = (event: { driverId?: unknown }): EventDriver =>
  typeof event.driverId === 'string' && event.driverId ? event.driverId : event.driverId === null ? null : undefined;

/**
 * The tripDriverId an order gets from a dispatch event that puts it on `tripId` (or keeps it there). The event's driverId
 * when it carries the field, null included. An older producer sends none: the order keeps the driver it already had on
 * that same trip, and has none on a trip it is just joining.
 */
export function tripDriverFor(tripId: string, driver: EventDriver, order: { deliveryTripId: string | null; tripDriverId: string | null }): string | null {
  if (driver !== undefined) return driver;
  return order.deliveryTripId === tripId ? order.tripDriverId : null;
}

/**
 * Supervisor credit overrides, rechecks, cancellations, trip revocations and the
 * asynchronous status updates driven by inventory and logistics events.
 */
// Where an order is with billing, so its billing duty can move
const BILLING_STAGES: OrderStatus[] = ['DRAFT', 'CREDIT_HOLD', 'PRICE_HOLD', 'DISCREPANCY_FLAGGED', 'VERIFIED'];

@Injectable()
export class OrderWorkflowService {
  private readonly logger = new Logger(OrderWorkflowService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly orders: OrdersService,
    private readonly customers: CustomerReaderService,
    private readonly staff: StaffReaderService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly allowances: CreditAllowanceService,
    private readonly logistics: LogisticsReaderService,
  ) {}

  // ---------------------------------------------------------------------------
  // Billing duty
  // ---------------------------------------------------------------------------

  /**
   * Moves the billing duty when auth-staff-service closes a handover. Idempotent on the order and the receiver, and
   * only from the person named, so a late retry cannot take the duty from someone else. It moves only on behalf of an
   * open request for this order: holding staff:handover is not enough to name yourself here and skip the request.
   */
  async moveBillingOwner(actor: Actor, companyId: string, orderId: string, dto: MoveBillingOwnerDto, canForce: boolean) {
    const order = await this.prisma.salesOrder.findFirst({
      where: { id: orderId, companyId },
      select: { id: true, orderNo: true, status: true, billingOwnerId: true, billingAgentId: true },
    });
    if (!order) throw new NotFoundException({ error: ERROR_CODES.ORDER_NOT_FOUND, message: `Order ${orderId} does not exist` });
    const holder = order.billingOwnerId ?? order.billingAgentId;
    if (holder === dto.toUserId) return { orderId, orderNo: order.orderNo, billingOwnerId: holder };

    const open = await this.staff.openHandover(dto.handoverId);
    const matches =
      !!open &&
      open.kind === 'ORDER_BILLING' &&
      open.companyId === companyId &&
      open.orderId === orderId &&
      open.fromUserId === dto.fromUserId &&
      open.toUserId === dto.toUserId;
    if (!matches || (open.toUserId !== actor.id && !canForce)) {
      throw new ForbiddenException({
        error: ERROR_CODES.DUTY_MOVE_REFUSED,
        message: 'A duty moves only on an open handover request: only its receiver accepts, only the supervisor forces.',
      });
    }

    if (!BILLING_STAGES.includes(order.status)) {
      throw new ConflictException({ error: ERROR_CODES.ORDER_INVALID_STATE, message: `${order.orderNo} is not with billing (it is ${order.status}).` });
    }
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.salesOrder.updateMany({
        where: {
          id: orderId,
          status: { in: BILLING_STAGES },
          OR: [{ billingOwnerId: dto.fromUserId }, { billingOwnerId: null, billingAgentId: dto.fromUserId }],
        },
        data: { billingOwnerId: dto.toUserId },
      });
      if (moved.count !== 1) {
        throw new ConflictException({ error: ERROR_CODES.DUTY_HOLDER_CHANGED, message: `${order.orderNo} is no longer with the person handing it over.` });
      }
      await this.lifecycle.audit(tx, orderId, order.status, order.status, actor, `Billing handed over from ${dto.fromUserId} to ${dto.toUserId}`);
    });
    return { orderId, orderNo: order.orderNo, billingOwnerId: dto.toUserId };
  }

  // ---------------------------------------------------------------------------
  // Supervisor credit override queue
  // ---------------------------------------------------------------------------

  async listCreditOverrides(companyId: string, query: ListCreditOverridesQueryDto) {
    const statuses = [...new Set(query.status)];
    const where: Prisma.CreditOverrideWhereInput = { companyId, status: statuses.length === 1 ? statuses[0] : { in: statuses } };
    if (query.customerId) where.customerId = query.customerId;
    if (query.orderId) where.orderId = query.orderId;
    const createdAt = dateRange(query.from, query.to);
    if (createdAt) where.createdAt = createdAt;
    // page or cursor on (createdAt, id) (AGENT.md §3.3)
    const { rows, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: query.sortBy, sortOrder: query.sortOrder, date: true },
      where,
      (args) =>
        this.prisma.creditOverride.findMany({
          ...args,
          include: {
            order: {
              select: { orderNo: true, customerName: true, grandTotal: true, priority: true, status: true, billingAgentId: true },
            },
          },
        }),
      (args) => this.prisma.creditOverride.count(args),
      { each: statuses.map((status) => ({ status })), keys: (args) => this.prisma.creditOverride.findMany({ ...args, select: { id: true, createdAt: true } }) },
    );

    const items = rows.map((r) => ({
      id: r.id,
      orderId: r.orderId,
      orderNo: r.order.orderNo,
      orderStatus: r.order.status,
      customerId: r.customerId,
      customerName: r.order.customerName,
      priority: r.order.priority,
      orderAmount: toNumber(r.orderAmount),
      reasons: r.reasons,
      requestNote: r.requestNote,
      requestedBy: r.requestedBy,
      status: r.status,
      decidedBy: r.decidedBy,
      decisionNote: r.decisionNote,
      decidedAt: r.decidedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
    return { items, pagination, nextCursor };
  }

  /**
   * Approves the held bill. With `allowance` the supervisor also gives the customer an allowance (release 0.1.0, S2): never for
   * a customer without a credit facility (NO_CREDIT_FACILITY), at least the part of this bill not yet approved
   * (ALLOWANCE_TOO_SMALL: on a bill approved before and held again by an edit, only the increase), and that part is its first
   * use. It ends the customer's live allowance (D-C5).
   */
  async approveCredit(actor: Actor, companyId: string, orderId: string, dto: CreditApprovalDto) {
    const note = this.requireNote(dto);
    const order = await this.orders.findOrThrow(companyId, orderId);
    this.assertStatus(order, [OrderStatus.CREDIT_HOLD]);
    // Read before the transaction: the customer's credit facility, only when an allowance is given
    const grant = dto.allowance ? await this.allowanceGrant(order, dto.allowance) : null;

    const { updated, allowance } = await this.prisma.$transaction(async (tx) => {
      let claim: AllowanceClaim | null = null;
      let allowance: CreditAllowance | null = null;
      if (grant) {
        await this.lifecycle.lock(tx, order);
        allowance = await this.allowances.grant(tx, {
          companyId: order.companyId,
          customerId: order.customerId,
          customerName: order.customerName,
          order,
          kind: grant.kind,
          amountPerDay: grant.amount,
          endDate: grant.endDate,
          reason: note,
          actor,
        });
        claim = await this.allowances.claim(tx, order.companyId, order.customerId, grant.uncovered);
        if (grant.uncovered.gt(0) && !claim) {
          // Cannot happen on an allowance given a moment ago in this transaction for at least this amount; never pass silently
          throw new ConflictException({ error: ERROR_CODES.ALLOWANCE_CHANGED, message: `The new allowance for ${order.customerName} could not take this bill. Reload and try again.` });
        }
      }
      // A first hold goes to the godown; a hold raised by an edit after picking returns to its truck or to staging
      const next = statusAfterHold(order);
      await this.lifecycle.transition(tx, order, next, actor, act('CREDIT_OVERRIDE_APPROVED', note), {
        creditStatus: CreditStatus.OVERRIDDEN,
        creditOverrideApproved: true,
        creditOverrideBy: actor.id,
        creditOverrideNote: note,
        creditApprovedAmount: order.grandTotal,
        ...this.orders.allowanceData(claim, order),
      });
      if (claim) await this.allowances.record(tx, claim, order, next, actor);
      await this.decidePendingOverride(tx, order.id, 'APPROVED', actor, note);
      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CREDIT_APPROVED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        customerId: row.customerId,
        approvedAmount: toNumber(row.grandTotal),
        approvedBy: actor.id,
        status: row.status,
        note,
      });
      await this.orders.publishRouting(tx, row, []);
      return { updated: row, allowance };
    });

    return {
      ...toOrderView(updated),
      creditApprovedAmount: toNumber(updated.creditApprovedAmount),
      // The allowance given with this approval, if any
      creditAllowance: allowance ? this.allowances.toView(allowance, businessDateOf(this.allowances.now()), grant!.uncovered) : null,
    };
  }

  /**
   * The checks on an allowance given with an approval, before the transaction: the customer has a credit facility, the amount
   * covers the part of the bill not yet approved, and the dates fit the kind.
   */
  private async allowanceGrant(order: OrderWithItems, input: CreditAllowanceGrantDto) {
    const customer = await this.customers.getCreditSnapshot(order.customerId);
    // A deactivated customer (M3) is given no allowance; approving this bill only stays possible
    assertCustomerActive(customer, 'giving them a credit allowance');
    if (customer.creditLimit.lte(0)) {
      throw new BadRequestException({
        error: ERROR_CODES.NO_CREDIT_FACILITY,
        message: `${order.customerName} has no credit facility: approve this bill only.`,
        details: { customerId: order.customerId },
      });
    }
    const amount = dec(input.amount);
    // Only what is not yet approved counts: on a bill approved before and held again by an edit, the increase
    const uncovered = Prisma.Decimal.max(order.grandTotal.minus(coveredAmount(order)), ZERO);
    if (amount.lt(uncovered)) {
      throw new BadRequestException({
        error: ERROR_CODES.ALLOWANCE_TOO_SMALL,
        message: `The allowance must cover at least ${uncovered.equals(order.grandTotal) ? 'this bill' : 'the part of this bill not yet approved'} (${formatInr(uncovered)}).`,
        details: { needed: toNumber(uncovered) },
      });
    }
    const today = businessDateOf(this.allowances.now());
    const endDate = input.endDate ?? null;
    if (input.kind === CreditAllowanceKind.TODAY && endDate !== null && endDate !== today) {
      throw new BadRequestException({ error: ERROR_CODES.INVALID_END_DATE, message: 'An allowance for today ends today. Give a standing allowance for longer.' });
    }
    if (endDate !== null && endDate < today) {
      throw new BadRequestException({ error: ERROR_CODES.END_IN_PAST, message: `The last day cannot be before today (${dateLabel(today)}).` });
    }
    return { kind: input.kind as CreditAllowanceKind, amount, endDate, uncovered };
  }

  /** Back to billing as a draft, for example to collect an advance: the stock is released and it comes off its truck. */
  async rejectCredit(actor: Actor, companyId: string, orderId: string, dto: CreditDecisionDto) {
    const note = this.requireNote(dto);
    const order = await this.orders.findOrThrow(companyId, orderId);
    this.assertStatus(order, [OrderStatus.CREDIT_HOLD]);

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lifecycle.transition(tx, order, OrderStatus.DRAFT, actor, act('CREDIT_OVERRIDE_REJECTED', order.deliveryTripId ? `${note} (taken off its truck)` : note), {
        ...OFF_TRUCK,
        creditOverrideApproved: false,
        creditOverrideBy: actor.id,
        creditOverrideNote: `Rejected: ${note}`,
        creditApprovedAmount: null,
        // Nothing approved stands, the allowance's part neither: a later submit is checked afresh
        ...(order.creditAllowanceId ? { creditAllowanceId: null, creditAllowanceAmount: ZERO } : {}),
      });
      // What it counted on the allowance today comes back; an earlier day's stays counted
      if (order.creditAllowanceId) await this.allowances.giveBack(tx, order, OrderStatus.DRAFT, actor);
      // Back to draft: inventory releases the stock and closes the card on credit_rejected, so a later submit is picked afresh
      await tx.orderItem.updateMany({
        where: { orderId: order.id },
        data: { reservedQty: ZERO, loaded: false, verifiedQty: null, batchId: null, ...CLEAR_DISCREPANCY },
      });
      await this.decidePendingOverride(tx, order.id, 'REJECTED', actor, note);
      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CREDIT_REJECTED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        customerId: row.customerId,
        tripId: order.deliveryTripId,
        rejectedBy: actor.id,
        note,
        items: eventItems(order.items),
      });
      return row;
    });

    return { ...toOrderView(updated), message: 'Order override rejected. Returned to draft.' };
  }

  // ---------------------------------------------------------------------------
  // Recheck, cancel, revoke
  // ---------------------------------------------------------------------------

  /** Godown, billing or security, from VERIFIED until release: the godown re-verifies every line. */
  async requestRecheck(actor: Actor, companyId: string, orderId: string, dto: RecheckOrderDto) {
    const order = await this.orders.findOrThrow(companyId, orderId);
    this.orders.assertBeforeRelease(order, 'sent for a recheck');
    this.assertRecheckable(order);
    const names = await this.staff.namesOf([actor.id]);
    const by = names.get(actor.id);
    const detail = `Recheck requested${by ? ` by ${shortName(by, '')}` : ''}${order.deliveryTripId ? ` on ${order.tripNumber ?? order.deliveryTripId}` : ''}: ${dto.reason}`;
    return this.startRecheck(actor, order, dto.reason, act('RECHECK_REQUESTED', detail));
  }

  private assertRecheckable(order: OrderWithItems) {
    if (!RECHECK_FROM_STATUSES.includes(order.status)) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `${order.orderNo} is ${order.status}; cannot request a recheck.`,
        details: { orderId: order.id, status: order.status },
      });
    }
  }

  private async startRecheck(actor: Actor, order: OrderWithItems, reason: string, note: string) {
    const now = new Date();
    const row = await this.prisma.$transaction(async (tx) => {
      await this.lifecycle.transition(tx, order, OrderStatus.RECHECK, actor, note, {
        recheckReason: reason,
        recheckRequestedBy: actor.id,
        recheckRequestedAt: now,
      });
      await tx.orderItem.updateMany({ where: { orderId: order.id }, data: { verifiedQty: null, loaded: false } });

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_RECHECK_REQUESTED, order.id, {
        orderId: order.id,
        orderNo: order.orderNo,
        reason,
        requestedBy: actor.id,
        items: eventItems(order.items),
      });
      return tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
    });
    return toOrderView(row);
  }

  async cancelOrder(actor: Actor, companyId: string, orderId: string, dto: CancelOrderDto) {
    const order = await this.orders.findOrThrow(companyId, orderId);
    if (!CANCELLABLE_STATUSES.includes(order.status)) {
      throw new ConflictException({
        error: order.invoicedAt ? ERROR_CODES.ORDER_ALREADY_INVOICED : ERROR_CODES.ORDER_INVALID_STATE,
        message: `${order.orderNo} is ${order.status}; cannot cancel.`,
        details: { orderId: order.id, status: order.status, invoiceNo: order.invoiceNo },
      });
    }
    // A counter sale in flight has its receipt on the way or taken (0.2.0 F21): cancelling would orphan it. It is finished
    // through counter-complete, never cancelled
    this.orders.assertNotBeingSold(order);
    // Asked of compliance, which owns the documents: the order's own invoiceNo can lag behind a number already issued
    const liveDocuments = await this.settings.liveDocuments(companyId, order.id);
    if (liveDocuments.length > 0) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_HAS_LIVE_DOCUMENTS,
        message: `${order.orderNo} has invoice ${liveDocuments.map(invoiceText).join(', ')}. Cancel the documents first, or raise a credit note.`,
        details: { orderId: order.id, documents: liveDocuments },
      });
    }
    // Money already taken at the counter for it (0.2.0 test review, bug 9): cancelled, that receipt would settle nothing, could not be
    // undone and would hold the book's later receipts out of Tally until a person closes its voucher in the Tally console. The sale is
    // finished at the counter instead
    const counterReceipt = await this.customers.activeCounterReceipt(companyId, order.id);
    if (counterReceipt) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_HAS_COUNTER_RECEIPT,
        message: `${order.orderNo} has counter receipt ${counterReceipt.receiptNo ?? '(not numbered yet)'} for ${formatInr(counterReceipt.total)}: the money is taken. Finish the sale at the counter instead of cancelling it.`,
        details: { orderId: order.id, receiptId: counterReceipt.id, receiptNo: counterReceipt.receiptNo },
      });
    }

    const now = new Date();
    const reason = dto.reason?.trim() || null;
    const row = await this.prisma.$transaction(async (tx) => {
      // A draft: under its lock, still with no sale in flight (one that started since the check above refuses the cancel)
      if (order.status === OrderStatus.DRAFT) await this.orders.lockFreeDraft(tx, order);
      await this.lifecycle.transition(tx, order, OrderStatus.CANCELLED, actor, act('CANCELLED', reason ?? 'Cancelled'), {
        ...OFF_TRUCK,
        cancelReason: reason,
        cancelledAt: now,
      });
      await tx.orderItem.updateMany({ where: { orderId: order.id }, data: { reservedQty: ZERO, loaded: false } });
      await tx.creditOverride.updateMany({
        where: { orderId: order.id, status: 'PENDING' },
        data: { status: 'WITHDRAWN', decidedAt: now },
      });
      // What it counted on the supervisor's allowance today comes back; an earlier day's stays counted
      if (order.creditAllowanceId) await this.allowances.returnFor(tx, order, OrderStatus.CANCELLED, actor);

      // Inventory releases the batch reservations on this event; logistics takes the stop off its truck
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CANCELLED, order.id, {
        orderId: order.id,
        orderNo: order.orderNo,
        previousStatus: order.status,
        tripId: order.deliveryTripId,
        reason,
        cancelledBy: actor.id,
        items: eventItems(order.items),
      });
      return tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
    });

    return toOrderView(row);
  }

  /**
   * Billing takes an order off its truck before release. It returns to staging, or stays where it is if the godown or a
   * hold has it. An invoiced order back on a loading truck goes back to the depot, keeping its invoice and freight; so does one
   * invoiced by a release of its trip that did not finish (0.2.0 step 5-11b, D2-60): its number is never deleted or reused, and
   * it is settled from the depot (sent again, or a credit note). Neither is taken while the trip is releasing.
   */
  async revokeFromTrip(actor: Actor, companyId: string, orderId: string, dto: RevokeOrderDto) {
    const order = await this.orders.findOrThrow(companyId, orderId);
    const reloading = isReloading(order);
    const unfinished = isInvoicedUnreleased(order);
    if (!reloading && !unfinished) this.orders.assertBeforeRelease(order, 'revoked from its truck');
    if (!order.deliveryTripId) {
      throw new ConflictException({ error: ERROR_CODES.NOT_ON_TRUCK, message: `${order.orderNo} is not on a truck.`, details: { orderId: order.id } });
    }
    // Its trip being released: logistics is issuing the invoices (0.2.0 F10). A revoke now could leave an invoice for an order
    // off the truck, so it waits; once released, the supervisor takes the order off instead
    if (!reloading && (await this.logistics.isReleasing(order.deliveryTripId))) {
      throw new ConflictException({
        error: ERROR_CODES.TRIP_RELEASING,
        message: `${order.tripNumber ?? 'Its trip'} is being released: its invoices are being issued. Try again in a moment; once it is released, ask the supervisor to take ${order.orderNo} off the truck.`,
        details: { orderId: order.id, tripId: order.deliveryTripId },
      });
    }

    const now = new Date();
    const tripId = order.deliveryTripId;
    const trip = order.tripNumber ?? tripId;
    const reason = dto.reason?.trim() || null;
    const onTruck = order.status === OrderStatus.LOADING || order.status === OrderStatus.LOAD_CHECKED;
    const next = reloading || unfinished ? OrderStatus.RETURNED_TO_DEPOT : onTruck ? OrderStatus.VERIFIED : order.status;
    const after =
      next === OrderStatus.VERIFIED
        ? 'back in dispatch staging'
        : next === OrderStatus.RETURNED_TO_DEPOT
          ? `back at the depot, still invoiced as ${invoiceText(order.invoiceNo)}${unfinished ? ' (invoiced by a release that did not finish)' : ''}`
          : `stays ${next}`;
    const row = await this.prisma.$transaction(async (tx) => {
      // Invoiced since it was read (compliance's document_minted of a release that did not finish, 0.2.0 step 5-11b): it never goes
      // back to staging with an invoice standing; read again, it is revoked to the depot
      if (next !== OrderStatus.RETURNED_TO_DEPOT && (await this.lockedInvoice(tx, order.id)).invoicedAt) {
        throw new ConflictException({
          error: ERROR_CODES.ORDER_INVALID_STATE,
          message: `${order.orderNo} was invoiced while this was being done; reload it and revoke again: it goes back to the depot with its invoice.`,
          details: { orderId: order.id },
        });
      }
      await this.lifecycle.transition(
        tx,
        order,
        next,
        actor,
        act('REVOKED_FROM_TRIP', `Revoked from ${trip}${order.vehicleReg ? ` on ${order.vehicleReg}` : ''}${reason ? `: ${reason}` : ''}; ${after}`),
        { ...OFF_TRUCK, revokedAt: now },
      );
      await tx.orderItem.updateMany({ where: { orderId: order.id }, data: { loaded: false } });

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_REVOKED, order.id, {
        orderId: order.id,
        orderNo: order.orderNo,
        tripId,
        // The trip's number and the invoice it keeps (0.2.0 step 5-11b): inventory bills the card of an order back at the depot
        tripNumber: order.tripNumber ?? null,
        invoiceNo: order.invoiceNo ?? null,
        status: next,
        reason,
        revokedBy: actor.id,
      });
      return tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
    });

    return toOrderView(row);
  }

  // ---------------------------------------------------------------------------
  // Event-driven transitions (idempotent: stale or duplicate events are ignored)
  // ---------------------------------------------------------------------------

  async handleInventoryVerified(event: InventoryVerifiedEvent) {
    const order = await this.findForEvent(event.orderId);
    if (order?.status === OrderStatus.PRICE_HOLD) return this.recordPickDuringPriceHold(order, event);
    if (!order || !AWAITING_GODOWN.includes(order.status)) return;

    const actor = { id: event.verifiedBy, role: SYSTEM_ROLE('inventory-godown-service') };
    const trip = order.tripNumber ?? order.deliveryTripId;
    const next = order.deliveryTripId ? OrderStatus.LOADING : OrderStatus.VERIFIED;
    const recheck = order.status === OrderStatus.RECHECK ? `Recheck (${order.recheckReason}): ` : '';
    const where = order.deliveryTripId ? `back on ${trip} for the security check` : 'staged at dispatch bay';
    await this.prisma.$transaction(async (tx) => {
      await this.lifecycle.transition(tx, order, next, actor, act('VERIFIED', `${recheck}All lines picked and verified; ${where}`), {
        inventoryCheckerId: event.verifiedBy,
        recheckReason: null,
        recheckRequestedBy: null,
        recheckRequestedAt: null,
      });
      await this.recordCheck(tx, order, event.verifiedBy);
      for (const item of order.items) {
        if (item.verifiedQty === null || item.isDiscrepancy) {
          await tx.orderItem.update({
            where: { id: item.id },
            data: { verifiedQty: item.requestedQty, ...CLEAR_DISCREPANCY },
          });
        }
      }

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_VERIFIED, order.id, {
        orderId: order.id,
        orderNo: order.orderNo,
        customerId: order.customerId,
        deliveryRequired: order.deliveryRequired,
        priority: order.priority,
        grandTotal: toNumber(order.grandTotal),
        verifiedBy: event.verifiedBy,
      });
    });
  }

  /**
   * A held card refuses verify, so this arrives in two ways. The godown's verify crossed the hold on the topics: it was
   * published before inventory took the hold. The order stays in hold, but the pick is kept: the godown will not verify it
   * twice, so the approval could not otherwise tell. Or the hold left nothing to pick, and inventory announces the card
   * verified: every line is already verified here, so nothing changes.
   */
  private async recordPickDuringPriceHold(order: OrderWithItems, event: InventoryVerifiedEvent) {
    const unpicked = order.items.filter((i) => i.verifiedQty === null || i.isDiscrepancy);
    if (unpicked.length === 0 && !order.recheckReason) return;

    const actor = { id: event.verifiedBy, role: SYSTEM_ROLE('inventory-godown-service') };
    await this.prisma.$transaction(async (tx) => {
      await this.lifecycle.transition(tx, order, OrderStatus.PRICE_HOLD, actor, 'Godown verified all lines; the order stays on price hold', {
        inventoryCheckerId: event.verifiedBy,
        recheckReason: null,
        recheckRequestedBy: null,
        recheckRequestedAt: null,
      });
      await this.recordCheck(tx, order, event.verifiedBy);
      for (const item of unpicked) {
        await tx.orderItem.update({
          where: { id: item.id },
          data: { verifiedQty: item.requestedQty, ...CLEAR_DISCREPANCY },
        });
      }
    });
  }

  async handleInventoryDiscrepancy(event: InventoryDiscrepancyEvent) {
    const order = await this.findForEvent(event.orderId);
    if (!order || !AWAITING_GODOWN.includes(order.status)) return;

    const validReasons = Object.values(DiscrepancyReason) as string[];
    const lineIds = new Set(order.items.map((i) => i.id));
    const flagged = (event.discrepancies ?? [])
      .filter((d) => lineIds.has(d.orderItemId))
      .map((d) => ({ ...d, reason: d.reason && validReasons.includes(d.reason) ? (d.reason as DiscrepancyReason) : DiscrepancyReason.SHORTAGE }));
    const picked = (d: (typeof flagged)[number]) =>
      d.reason === DiscrepancyReason.WRONG_BATCH && d.pickedBatchId && d.pickedBatchNumber ? ` (picked ${batchLabel(d.pickedBatchNumber, d.pickedLot ?? 1)})` : '';
    const summary = flagged
      .map((d) => {
        const item = order.items.find((i) => i.id === d.orderItemId)!;
        return `${item.itemName}: requested ${Number(d.requestedQty ?? item.requestedQty)}, found ${d.verifiedQty} sound — ${DISCREPANCY_LABELS[d.reason]}${picked(d)}${d.notes ? `. ${d.notes}` : ''}`;
      })
      .join('\n');
    const recheck = order.status === OrderStatus.RECHECK ? `Recheck (${order.recheckReason}): ` : '';

    const actor = { id: event.flaggedBy, role: SYSTEM_ROLE('inventory-godown-service') };
    await this.prisma.$transaction(async (tx) => {
      for (const item of order.items) {
        const lines = flagged.filter((d) => d.orderItemId === item.id);
        if (lines.length === 0) continue;
        const short = lines.reduce((sum, d) => sum.plus(d.shortageQty ?? dec(d.requestedQty ?? item.requestedQty).minus(d.verifiedQty)), ZERO);
        const left = (qty: Prisma.Decimal) => Prisma.Decimal.max(qty.minus(short), ZERO);
        // Billing settles one issue a line: a wrong batch first, since only it can be used as picked
        const wrong = lines.find((d) => d.reason === DiscrepancyReason.WRONG_BATCH);
        const d = wrong ?? lines[lines.length - 1];
        await tx.orderItem.update({
          where: { id: item.id },
          data: {
            verifiedQty: left(dec(item.requestedQty)),
            reservedQty: left(dec(item.reservedQty)),
            isDiscrepancy: true,
            discrepancyReason: d.reason,
            discrepancyNotes: [...new Set(lines.map((l) => l.notes?.trim()).filter(Boolean))].join('; ') || null,
            // What the godown picked, for "Use batch X": only a wrong batch names one
            pickedBatchId: wrong?.pickedBatchId ?? null,
            pickedBatchNumber: wrong?.pickedBatchNumber ?? null,
            pickedLot: wrong?.pickedLot ?? null,
          },
        });
      }
      // The godown checks every line before it can flag any: the others were found as requested
      for (const item of order.items) {
        if (!flagged.some((d) => d.orderItemId === item.id) && item.verifiedQty === null) {
          await tx.orderItem.update({ where: { id: item.id }, data: { verifiedQty: item.requestedQty, ...CLEAR_DISCREPANCY } });
        }
      }
      await this.lifecycle.transition(tx, order, OrderStatus.DISCREPANCY_FLAGGED, actor, act('DISCREPANCY_FLAGGED', `${recheck}${summary || 'Discrepancy flagged'}`), {
        inventoryCheckerId: event.flaggedBy,
        discrepancyNote: summary || null,
        discrepancyFlaggedAt: new Date(),
        discrepancyReasons: [...new Set([...order.discrepancyReasons, ...flagged.map((d) => d.reason)])],
        recheckReason: null,
        recheckRequestedBy: null,
        recheckRequestedAt: null,
      });
      await this.recordCheck(tx, order, event.flaggedBy);
      await this.recordIssues(tx, order, flagged.map((d) => d.reason));
    });
  }

  /** GET /orders?issue=: each reason flagged on the order, kept once, as discrepancyReasons gathers them (never taken away). */
  private async recordIssues(tx: Prisma.TransactionClient, order: OrderWithItems, reasons: DiscrepancyReason[]) {
    const each = [...new Set(reasons)];
    if (each.length === 0) return;
    // One already kept stays as it was (the primary key (id, reason))
    await tx.orderIssue.createMany({ data: each.map((reason) => ({ id: order.id, reason, companyId: order.companyId, createdAt: order.createdAt })), skipDuplicates: true });
  }

  /** GET /orders?checkedBy=: the person checked the order, kept once however often they did. */
  private async recordCheck(tx: Prisma.TransactionClient, order: OrderWithItems, userId: string) {
    const check = { id: order.id, userId };
    await tx.orderCheck.upsert({ where: { id_userId: check }, create: { ...check, companyId: order.companyId, createdAt: order.createdAt }, update: {} });
  }

  /**
   * Invoices are minted in logistics at release; the first release also charges a credit order to the customer's
   * account, due by the customer's credit terms from the invoice date (invoiceDueDate). An order released before (returned
   * to the depot) keeps its invoice, freight and due date.
   */
  async handleTripReleased(event: TripReleasedEvent) {
    const releasedAt = event.releasedAt ? new Date(event.releasedAt) : new Date();
    const actor = { id: event.releasedBy ?? 'system', role: SYSTEM_ROLE('logistics-dispatch-service') };
    const trip = event.tripNumber ?? event.tripId;
    const driver = eventDriver(event);

    // One read for every stop's order and one for the credit terms of the stops charged now, not one per stop
    const stops = event.orders ?? [];
    const orders = await this.findManyForEvent(stops.map((s) => s.orderId));
    const charged = [...orders.values()].filter(
      (o) =>
        !o.releasedAt &&
        o.paymentMode === 'CREDIT' &&
        o.status !== OrderStatus.ASSIGNED_TO_VEHICLE &&
        this.lifecycle.canTransition(o.status, OrderStatus.ASSIGNED_TO_VEHICLE),
    );
    const termsOf = charged.length ? await this.customers.creditTermsOf(charged.map((o) => o.customerId)) : new Map<string, CreditTerms>();

    for (const stop of stops) {
      const order = orders.get(stop.orderId);
      if (!order || order.status === OrderStatus.ASSIGNED_TO_VEHICLE) continue;
      if (!this.lifecycle.canTransition(order.status, OrderStatus.ASSIGNED_TO_VEHICLE)) {
        this.logger.warn(`trip_released ${event.tripId}: order ${order.orderNo} is ${order.status}, skipping`);
        continue;
      }

      // An order minted through POST /orders/:id/mint-invoice keeps that number and date. The number may still be pending from Tally
      // on both (0.2.0 step 4-2): the order is invoiced all the same (invoicedAt) and document_minted brings the number, maybe before
      // this event (another topic), so the transaction below reads the order again under its lock
      if (order.invoiceNo && stop.invoiceNo && order.invoiceNo !== stop.invoiceNo) {
        this.logger.error(`trip_released ${event.tripId}: order ${order.orderNo} is ${order.invoiceNo}, event says ${stop.invoiceNo}; keeping ${order.invoiceNo}`);
      }

      const first = !order.releasedAt;
      const priority = stop.stopPriority ?? order.tripStopPriority;
      const onTruck = `${trip} stop ${priority}${event.vehicleReg ? ` on ${event.vehicleReg}` : ''}`;
      const grandTotal = first && stop.grandTotal !== undefined ? dec(stop.grandTotal) : order.grandTotal;
      // The invoice's value is compliance's, its freight inside the rounding: the order's parts keep adding up to it. Freight comes
      // with its GST at 18% (0.2.0 D2-52), so what moves is the freight and its tax
      const extraCharges = first ? dec(stop.extraCharges ?? order.extraCharges) : dec(order.extraCharges);
      const freightMoved = freightWithGst(extraCharges, order.isInterState).minus(freightWithGst(dec(order.extraCharges), order.isInterState));
      const roundOff = dec(order.roundOff).plus(grandTotal.minus(order.grandTotal)).minus(freightMoved);
      const rounded = roundOff.abs().lt(1);
      if (!rounded) this.logger.error(`trip_released ${event.tripId}: ${order.orderNo} comes to another total than its invoice ${invoiceText(order.invoiceNo ?? stop.invoiceNo)} (${grandTotal.toFixed(2)}); its round-off is kept`);
      const onCredit = first && order.paymentMode === 'CREDIT';

      await this.prisma.$transaction(async (tx) => {
        // The invoice as it stands now, under the order's lock: what document_minted stamped first (number, date, IRN, e-Way Bill) wins
        const held = await this.lockedInvoice(tx, order.id);
        const invoiceNo = held.invoiceNo ?? stop.invoiceNo ?? null;
        // Terms read before the loop (another database): every charged customer is in termsOf, or creditTermsOf threw. The due
        // date runs from the invoice date: one minted earlier (POST /orders/:id/mint-invoice) keeps its own, else the release (D-C1)
        const due = onCredit ? invoiceDueDate(termsOf.get(order.customerId)!, held.invoicedAt, releasedAt) : null;
        // The invoice's moment and business date, stored once (P9): an invoice minted or numbered earlier keeps both
        const invoicedAt = held.invoicedAt ?? releasedAt;
        const invoiceDate = held.invoiceDate ? fromDbDate(held.invoiceDate) : businessDateOf(invoicedAt);
        // The stop's papers as the release got them; never over an IRN or e-Way Bill number the order already holds
        const keepIrn = !!this.jsonObject(held.einvoice).irn;
        const keepEwb = !!this.jsonObject(held.ewayBill).ewbNo;
        await this.lifecycle.transition(
          tx,
          order,
          OrderStatus.ASSIGNED_TO_VEHICLE,
          actor,
          first
            ? act('ASSIGNED_TO_VEHICLE', `Invoice ${invoiceText(invoiceNo)}; released on ${onTruck}`)
            : act('RERELEASED', `Already invoiced as ${invoiceText(invoiceNo)}; out again on ${onTruck}, no new invoice`),
          {
            // A number pending from Tally is never written as null
            ...(invoiceNo ? { invoiceNo } : {}),
            invoicedAt,
            invoiceDate: toDbDate(invoiceDate),
            deliveryTripId: event.tripId,
            tripNumber: event.tripNumber ?? order.tripNumber,
            vehicleReg: event.vehicleReg ?? order.vehicleReg,
            tripStopPriority: priority,
            tripDriverId: tripDriverFor(event.tripId, driver, order),
            // Null while the IRP has not answered: never a write, so a later IRN is not overwritten
            ...(stop.einvoice && !keepIrn ? { einvoice: stop.einvoice } : {}),
            ...(stop.ewayBill && !keepEwb ? { ewayBill: stop.ewayBill } : {}),
            ...(first
              ? {
                  releasedAt,
                  grandTotal,
                  extraCharges,
                  ...(rounded ? { roundOff } : {}),
                }
              : {}),
            ...(due ? { creditAmount: grandTotal, dueDate: due.dbDate } : {}),
          },
        );
        // The first release invoices the order: the lines billed off their list or customer rate (A9). A re-release is not an invoice
        if (first) await this.lifecycle.publishInvoiceRates(tx, order, { invoiceNo, invoiceDate }, actor.id);
        if (due) {
          await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CHARGED_TO_ACCOUNT, order.id, {
            orderId: order.id,
            orderNo: order.orderNo,
            companyId: order.companyId,
            customerId: order.customerId,
            invoiceNo,
            amount: toNumber(grandTotal),
            // The bill's moment and date are the invoice's, the day the due date counts from (D-C1); an invoice minted early keeps them
            billedAt: invoicedAt.toISOString(),
            invoiceDate,
            dueDate: due.dueDate,
            tripId: event.tripId,
          });
        }
      });
    }
  }

  /** A credit stop collects nothing; on any other the tender used becomes the order's payment mode. */
  async handleDelivered(event: DeliveredEvent) {
    const order = await this.findForEvent(event.orderId);
    if (!order || !this.lifecycle.canTransition(order.status, OrderStatus.DELIVERED)) return;

    const collection = event.collection ?? [];
    const collected = collection.reduce((acc, c) => acc.plus(dec(c.amount)), ZERO);
    const references = collection.map((c) => c.reference?.trim()).filter(Boolean).join(', ');
    const actor = { id: event.deliveredByDriverId, role: SYSTEM_ROLE('logistics-dispatch-service') };
    const receiver = event.receiverName ?? 'customer';
    const deliveredAt = event.deliveredAt ? new Date(event.deliveredAt) : new Date();
    await this.prisma.$transaction((tx) =>
      this.lifecycle.transition(tx, order, OrderStatus.DELIVERED, actor, act('DELIVERED', `Received by ${receiver}; POD photo captured${collected.gt(0) ? `; ${formatInr(collected)} collected` : ''}`), {
        deliveredByDriverId: event.deliveredByDriverId,
        deliveredAt,
        // Late or on time, stored for GET /orders?late= (0.2.0 step 5-15, Q17): wantedBy changes only while the order is a draft, never after delivery
        deliveredLate: deliveredLateOf(deliveredAt, order.wantedBy),
        podPhotoUrl: event.podPhotoUrl ?? null,
        podReceiverName: event.receiverName ?? null,
        podNotes: event.notes ?? null,
        podGeo: event.geo ?? null,
        amountReceived: { increment: collected },
        ...(collection.length > 1 ? { paymentMode: 'SPLIT' } : collection.length === 1 ? { paymentMode: collection[0].mode } : {}),
        ...(references ? { paymentReference: references } : {}),
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // Dispatch events from logistics-dispatch-service (the trip is theirs, the order status is ours)
  // ---------------------------------------------------------------------------

  async handleTripAssigned(event: { tripId: string; tripNumber?: string; vehicleReg?: string; assignedBy?: string; driverId?: string | null; stops: Array<{ orderId: string; priority: number }> }) {
    const trip = event.tripNumber ?? event.tripId;
    const driver = eventDriver(event);
    const orders = await this.findManyForEvent((event.stops ?? []).map((s) => s.orderId));
    for (const s of event.stops ?? []) {
      const order = orders.get(s.orderId);
      const returned = order?.status === OrderStatus.RETURNED_TO_DEPOT ? ` (already invoiced as ${invoiceText(order.invoiceNo)}; the e-Way Bill Part B is updated at release)` : '';
      // A price hold is not left here, but the trip is recorded so the approval returns the order to its truck
      const moved = await this.applyDispatchMove(
        s.orderId,
        { VERIFIED: OrderStatus.LOADING, RETURNED_TO_DEPOT: OrderStatus.LOADING, PRICE_HOLD: OrderStatus.PRICE_HOLD },
        act('ASSIGNED_FOR_LOADING', `${trip} stop ${s.priority}${event.vehicleReg ? ` on ${event.vehicleReg}` : ''}; waiting for the security load check${returned}`),
        (current) => ({
          deliveryTripId: event.tripId,
          tripNumber: event.tripNumber ?? null,
          vehicleReg: event.vehicleReg ?? null,
          tripStopPriority: s.priority,
          tripDriverId: tripDriverFor(event.tripId, driver, current),
        }),
        event.assignedBy,
      );
      if (moved) await this.prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: { loaded: false } });
    }
  }

  async handleTripLoadChecked(event: { tripId: string; tripNumber?: string; loadCheckedBy?: string; orders: Array<{ orderId: string; lineIds: string[] }> }) {
    const orders = await this.findManyForEvent((event.orders ?? []).map((o) => o.orderId));
    for (const o of event.orders ?? []) {
      const order = orders.get(o.orderId);
      const where = `${order?.vehicleReg ? `on ${order.vehicleReg} ` : ''}(${event.tripNumber ?? event.tripId} stop ${order?.tripStopPriority})`;
      const moved = await this.applyDispatchMove(o.orderId, { LOADING: OrderStatus.LOAD_CHECKED }, act('LOAD_CHECKED', `${countOf(o.lineIds?.length ?? 0, 'line')} checked ${where}`), {}, event.loadCheckedBy);
      if (moved && o.lineIds?.length) {
        await this.prisma.orderItem.updateMany({ where: { orderId: o.orderId, id: { in: o.lineIds } }, data: { loaded: true } });
      }
    }
  }

  // choice.inventory.recheck_requested (the godown's own recheck route) was removed in 0.2.0 step 5-14 (API-CLEANUP section 2):
  // a recheck is POST /orders/:id/recheck alone, and security's flag (handleLoadFlagged) sends the order back the same way

  /**
   * The godown could not reserve the stock. The blueprint refuses the submit with this message and the order stays with
   * billing, so it comes back as a draft showing why: billing splits it across godowns or cuts the quantity, and submits
   * again. It leaves any truck and any waiting credit request. A redelivery finds it already a draft. A7: a batch or shelf-life
   * reasonCode reads in plain words (reservationFailureNote) on the draft and in its trail.
   */
  async handleReservationFailed(event: ReservationFailedEvent) {
    const order = await this.findForEvent(event.orderId);
    const awaiting: OrderStatus[] = [OrderStatus.PENDING_INVENTORY, OrderStatus.RECHECK, OrderStatus.PRICE_HOLD, OrderStatus.CREDIT_HOLD];
    if (!order || !awaiting.includes(order.status)) return;
    const actor = { id: 'inventory-godown-service', role: SYSTEM_ROLE('inventory-godown-service') };
    const tripId = order.deliveryTripId;
    const note = reservationFailureNote(event);
    await this.prisma.$transaction(async (tx) => {
      await this.lifecycle.transition(tx, order, OrderStatus.DRAFT, actor, act('RESERVATION_FAILED', note), {
        ...OFF_TRUCK,
        discrepancyNote: note,
        creditStatus: null,
        creditReasons: [],
        priceHoldReasons: [],
        recheckReason: null,
        recheckRequestedBy: null,
        recheckRequestedAt: null,
      });
      // A draft holds no stock and no pick: a later submit reserves and picks afresh
      await tx.orderItem.updateMany({
        where: { orderId: order.id },
        data: { reservedQty: ZERO, loaded: false, verifiedQty: null, batchId: null, ...CLEAR_DISCREPANCY },
      });
      await tx.creditOverride.updateMany({ where: { orderId: order.id, status: 'PENDING' }, data: { status: 'WITHDRAWN', decidedAt: new Date() } });
      // What it counted on the supervisor's allowance today comes back (0.2.0 F14), as on a price rejection: the draft sells
      // nothing until it is submitted again, and that submit counts it afresh. An earlier day's count stays counted
      if (order.creditAllowanceId) await this.allowances.returnFor(tx, order, OrderStatus.DRAFT, actor);
      if (tripId) {
        await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_REVOKED, order.id, {
          orderId: order.id,
          orderNo: order.orderNo,
          tripId,
          status: OrderStatus.DRAFT,
          reason: note,
          revokedBy: actor.id,
        });
      }
    });
  }

  // Security gate found a shortage or damage: back to the godown. Stale flags are ignored.
  async handleLoadFlagged(event: { orderId: string; lineId?: string; issue?: string; reason: string; by: string }) {
    const order = await this.findForEvent(event.orderId);
    if (!order || !RECHECK_FROM_STATUSES.includes(order.status) || !isEditable(order)) return;
    const line = order.items.find((i) => i.id === event.lineId);
    const what = line ? `${line.itemName} ${(event.issue ?? 'flagged').toLowerCase()}` : 'A line flagged';
    const trip = order.tripNumber ?? order.deliveryTripId;
    await this.startRecheck(
      { id: event.by, role: SYSTEM_ROLE('logistics-dispatch-service') },
      order,
      `Security: ${what}. ${event.reason}`,
      act('LOAD_LINE_FLAGGED', `${trip}: ${what}. ${event.reason}`),
    );
  }

  async handleTripStarted(event: { tripId: string; tripNumber?: string; driverId?: string | null; startOdometer?: number; orderIds: string[] }) {
    const odometer = event.startOdometer !== undefined ? ` at ${event.startOdometer} km` : '';
    const driver = eventDriver(event);
    for (const orderId of event.orderIds ?? []) {
      await this.applyDispatchMove(
        orderId,
        { ASSIGNED_TO_VEHICLE: OrderStatus.OUT_FOR_DELIVERY, RETURNED_TO_DEPOT: OrderStatus.OUT_FOR_DELIVERY },
        act('OUT_FOR_DELIVERY', `${event.tripNumber ?? event.tripId} departed${odometer}`),
        (current) => ({
          deliveryTripId: event.tripId,
          ...(event.tripNumber ? { tripNumber: event.tripNumber } : {}),
          tripDriverId: tripDriverFor(event.tripId, driver, current),
        }),
        driver ?? undefined,
      );
    }
  }

  /**
   * The trip's driver changed after assignment (logistics' only path for it): the orders still riding on that trip take the
   * new driver. A delivered order keeps the driver who had it, and an order no longer on the trip is left alone. Only a
   * snapshot changes, as with the trip number: no status move, no audit entry. Repeating the event changes nothing.
   */
  async handleTripDriverChanged(event: { tripId: string; driverId?: string | null; orderIds?: string[] }) {
    const driver = eventDriver(event);
    const orderIds = [...new Set(event.orderIds ?? [])];
    if (!event.tripId || driver === undefined || orderIds.length === 0) return;
    await this.prisma.salesOrder.updateMany({
      where: { id: { in: orderIds }, deliveryTripId: event.tripId, status: { not: OrderStatus.DELIVERED } },
      data: { tripDriverId: driver },
    });
  }

  /** The supervisor takes an undelivered stop off a trip: it comes back to the depot and keeps its documents. */
  async handleStopRemoved(event: { orderId: string; tripId: string; tripNumber?: string; reason?: string; by?: string }) {
    const order = await this.findForEvent(event.orderId);
    if (!order) return;
    const name = event.by ? (await this.staff.namesOf([event.by])).get(event.by) : undefined;
    const where = `${event.tripNumber ?? event.tripId} (stop ${order.tripStopPriority}${order.vehicleReg ? ` on ${order.vehicleReg}` : ''})`;
    const moved = await this.applyDispatchMove(
      event.orderId,
      { ASSIGNED_TO_VEHICLE: OrderStatus.RETURNED_TO_DEPOT, OUT_FOR_DELIVERY: OrderStatus.RETURNED_TO_DEPOT },
      act(
        'STOP_REMOVED',
        `Taken off ${where} and returned to the depot by ${shortName(name, event.by ?? 'the supervisor')}: ${event.reason ?? ''}. Keeps invoice ${invoiceText(order.invoiceNo)}${order.einvoice ? ', its IRN' : ''}${order.ewayBill ? ' and its e-Way Bill' : ''}; stock stays billed`,
      ),
      OFF_TRUCK,
      event.by,
    );
    if (moved) await this.prisma.orderItem.updateMany({ where: { orderId: event.orderId }, data: { loaded: false } });
  }

  /** Off a trip not yet released. An order invoiced before goes back to the depot, not to staging. */
  async handleStopUnassigned(event: { orderId: string; tripId: string; tripNumber?: string; reason?: string; by?: string }) {
    const order = await this.findForEvent(event.orderId);
    if (!order) return;
    const staging = order.releasedAt ? OrderStatus.RETURNED_TO_DEPOT : OrderStatus.VERIFIED;
    const moves: Partial<Record<OrderStatus, OrderStatus>> = { LOADING: staging, LOAD_CHECKED: staging, VERIFIED: OrderStatus.VERIFIED, PRICE_HOLD: OrderStatus.PRICE_HOLD };
    await this.applyDispatchMove(
      event.orderId,
      moves,
      act('REVOKED_FROM_TRIP', `Taken off ${event.tripNumber ?? event.tripId}: ${event.reason ?? ''}`.trim()),
      OFF_TRUCK,
      event.by,
    );
    await this.prisma.orderItem.updateMany({ where: { orderId: event.orderId }, data: { loaded: false } });
  }

  /** The stop goes to another open trip: one still loading checks it at the gate, a released one takes it as it stands. */
  async handleStopMoved(event: { orderId: string; fromTripId?: string; toTripId: string; toTripNumber?: string; toTripStatus: string; priority: number; reason?: string; by?: string; driverId?: string | null }) {
    const order = await this.findForEvent(event.orderId);
    if (!order) return;
    const toLoading = event.toTripStatus === 'LOADING';
    const moves: Partial<Record<OrderStatus, OrderStatus>> = toLoading
      ? { OUT_FOR_DELIVERY: OrderStatus.LOADING, ASSIGNED_TO_VEHICLE: OrderStatus.LOADING, LOAD_CHECKED: OrderStatus.LOADING, LOADING: OrderStatus.LOADING, PRICE_HOLD: OrderStatus.PRICE_HOLD }
      : event.toTripStatus === 'STAGED'
        ? { OUT_FOR_DELIVERY: OrderStatus.ASSIGNED_TO_VEHICLE, ASSIGNED_TO_VEHICLE: OrderStatus.ASSIGNED_TO_VEHICLE }
        : { ASSIGNED_TO_VEHICLE: OrderStatus.ASSIGNED_TO_VEHICLE, OUT_FOR_DELIVERY: OrderStatus.OUT_FOR_DELIVERY };
    const name = event.by ? (await this.staff.namesOf([event.by])).get(event.by) : undefined;
    const from = `${order.tripNumber ?? event.fromTripId ?? order.deliveryTripId} (stop ${order.tripStopPriority}${order.vehicleReg ? ` on ${order.vehicleReg}` : ''})`;
    const moved = await this.applyDispatchMove(
      event.orderId,
      moves,
      act(
        'STOP_MOVED',
        `Moved from ${from} to ${event.toTripNumber ?? event.toTripId} stop ${event.priority} by ${shortName(name, event.by ?? 'the supervisor')}: ${event.reason ?? ''}${toLoading ? '; waiting for the security load check' : ''}`,
      ),
      // The driver of the trip it moved to
      (current) => ({
        deliveryTripId: event.toTripId,
        tripNumber: event.toTripNumber ?? null,
        vehicleReg: null,
        tripStopPriority: event.priority,
        tripDriverId: tripDriverFor(event.toTripId, eventDriver(event), current),
      }),
      event.by,
    );
    if (moved && toLoading) await this.prisma.orderItem.updateMany({ where: { orderId: event.orderId }, data: { loaded: false } });
  }

  async handleStopAdded(event: { orderId: string; tripId: string; tripNumber?: string; tripStatus: string; priority: number; reason?: string; by?: string; driverId?: string | null }) {
    const trip = event.tripNumber ?? event.tripId;
    const map: Partial<Record<OrderStatus, OrderStatus>> =
      event.tripStatus === 'LOADING'
        ? { VERIFIED: OrderStatus.LOADING, RETURNED_TO_DEPOT: OrderStatus.LOADING, PRICE_HOLD: OrderStatus.PRICE_HOLD }
        : event.tripStatus === 'OUT_FOR_DELIVERY'
          ? { RETURNED_TO_DEPOT: OrderStatus.OUT_FOR_DELIVERY, ASSIGNED_TO_VEHICLE: OrderStatus.OUT_FOR_DELIVERY }
          : { RETURNED_TO_DEPOT: OrderStatus.ASSIGNED_TO_VEHICLE, ASSIGNED_TO_VEHICLE: OrderStatus.ASSIGNED_TO_VEHICLE };
    const note =
      event.tripStatus === 'LOADING'
        ? act('ASSIGNED_FOR_LOADING', `${trip} stop ${event.priority}; waiting for the security load check`)
        : event.tripStatus === 'OUT_FOR_DELIVERY'
          ? act('OUT_FOR_DELIVERY', `${trip} is on the road; stop ${event.priority} added by the supervisor${event.reason ? `: ${event.reason}` : ''}`)
          : act('STOP_ADDED', `Added to ${trip} stop ${event.priority}${event.reason ? `: ${event.reason}` : ''}`);
    await this.applyDispatchMove(event.orderId, map, note, (current) => ({
      deliveryTripId: event.tripId,
      ...(event.tripNumber ? { tripNumber: event.tripNumber } : {}),
      tripStopPriority: event.priority,
      tripDriverId: tripDriverFor(event.tripId, eventDriver(event), current),
    }), event.by);
  }

  // ---------------------------------------------------------------------------
  // Statutory events from compliance-einvoice-service, the owner of the invoice documents
  // ---------------------------------------------------------------------------

  /**
   * Stamps the document on the order: its number, including one Tally gave after the order was invoiced (0.2.0 step 4-2: compliance
   * sends document_minted only once the number is there, after it applied tally-sync's voucher.numbered), and an IRN or e-Way Bill
   * the retry worker obtained later. invoicedAt becomes the document date so GSTR months stay right. Raised more than once per
   * document, each time with a new eventId: it is applied by what it changes, under the order's lock, so a redelivery, a copy, or an
   * older event arriving after a newer one writes nothing and adds no audit entry. A number replaces another only when the sale's voucher
   * was deleted in Tally and sent again (tallyGone). The status is never touched.
   */
  async handleDocumentMinted(event: ComplianceEnvelope<DocumentMintedPayload>) {
    const doc = event.payload;
    // A credit note is not the order's invoice; nor is an event without the number (the number comes first, then the IRN)
    if (!doc?.orderId || !doc.docNo || doc.docType !== 'INV') return;

    const found = await this.findForEvent(doc.orderId);
    if (!found) return;
    const actor = { id: event.actorId ?? 'system', role: SYSTEM_ROLE('compliance-einvoice-service') };

    try {
      await this.prisma.$transaction(async (tx) => {
        // The order as it stands under its lock: a trip release and copies of this event wait their turn here
        const order = { ...found, ...(await this.lockedInvoice(tx, found.id)) };
        if (order.invoiceNo && order.invoiceNo !== doc.docNo && order.tallyGone !== 'REMOVED') {
          this.logger.error(`document_minted: order ${order.orderNo} is ${order.invoiceNo}, event says ${doc.docNo}; keeping ${order.invoiceNo}`);
          return;
        }
        const previousEinvoice = this.jsonObject(order.einvoice);
        const previousEway = this.jsonObject(order.ewayBill);
        // The document's moment (RFC 3339) and its business date (YYYY-MM-DD), as compliance issued it (P9). Never null with the
        // number: invoicedAt is the invoiced state (0.2.0 piece 13)
        const documentAt = doc.invoicedAt ? parseInstant(doc.invoicedAt) : (order.invoicedAt ?? new Date());
        const documentDate = doc.invoiceDate ? parseBusinessDate(doc.invoiceDate) : order.invoiceDate ? fromDbDate(order.invoiceDate) : businessDateOf(documentAt);
        const irnIsNew = !!doc.irn && previousEinvoice.irn !== doc.irn;
        const ewbIsNew = !!doc.ewbNo && previousEway.ewbNo !== doc.ewbNo;
        const dateIsNew = documentAt.getTime() !== order.invoicedAt?.getTime() || documentDate !== fromDbDate(order.invoiceDate);
        if (order.invoiceNo === doc.docNo && !irnIsNew && !ewbIsNew && !dateIsNew) return;

        await tx.salesOrder.updateMany({
          where: { id: order.id },
          data: {
            invoiceNo: doc.docNo,
            ...(order.invoiceNo !== doc.docNo ? { tallyGone: null } : {}),
            invoicedAt: documentAt,
            invoiceDate: toDbDate(documentDate),
            // The event has no QR or validity: what the generate-documents response stored is kept
            ...(irnIsNew ? { einvoice: { ...previousEinvoice, irn: doc.irn, ackNo: doc.ackNo, isSandbox: doc.isSandbox } } : {}),
            ...(ewbIsNew ? { ewayBill: { ...previousEway, ewbNo: doc.ewbNo, status: doc.ewayBillStatus, isSandbox: doc.isSandbox } } : {}),
          },
        });
        await this.lifecycle.audit(tx, order.id, order.status, order.status, actor, `Document ${doc.docNo}: e-Invoice ${doc.einvoiceStatus}, e-Way Bill ${doc.ewayBillStatus}`);
      });
    } catch (err) {
      // Another order still has the number: its voucher was deleted in Tally, and the message that says so (handleSaleNumbered, another
      // topic) is on its way. Waited out, then parked for a person: compliance never gives two invoices one number
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ServiceUnavailableException({ error: ERROR_CODES.NUMBER_ON_ANOTHER_ORDER, message: `Invoice ${doc.docNo} is still on another order, not stamped on ${found.orderNo} yet` });
      }
      throw err;
    }
  }

  /**
   * Locks the order's row for this transaction and reads its invoice as it stands now (0.2.0 step 4-2): document_minted and a trip
   * release take this lock, so neither writes over what the other stamped, whichever topic is read first.
   */
  private async lockedInvoice(tx: Prisma.TransactionClient, orderId: string) {
    await tx.$queryRaw`SELECT 1 FROM sales_orders WHERE id = ${orderId}::uuid FOR UPDATE`;
    return tx.salesOrder.findUniqueOrThrow({
      where: { id: orderId },
      select: { invoiceNo: true, tallyGone: true, invoicedAt: true, invoiceDate: true, einvoice: true, ewayBill: true, status: true },
    });
  }

  /** A person deleted or cancelled the sale's voucher in Tally, or it is there again: marked, for the list's filter and the number. */
  async handleSaleStanding({ companyId, docId, standing }: { companyId: string; docId: string; standing: string }): Promise<boolean> {
    if (!['IN_TALLY', 'CANCELLED', 'REMOVED'].includes(standing)) return false;
    const { count } = await this.prisma.salesOrder.updateMany({ where: { id: docId, companyId }, data: { tallyGone: standing === 'IN_TALLY' ? null : standing } });
    return count === 1;
  }

  /**
   * Tally's number of a sale: the sales that had it before were deleted there, so they are marked, and document_minted can give it to
   * this one. A sale sent again that got its own number back is in Tally again.
   */
  async handleSaleNumbered(event: { companyId: string; docId: string; number: string; removedDocIds: string[] }): Promise<boolean> {
    const invoiceNo = event.number.trim();
    const freed = await this.prisma.salesOrder.updateMany({ where: { id: { in: event.removedDocIds }, companyId: event.companyId, invoiceNo }, data: { tallyGone: 'REMOVED' } });
    const back = await this.prisma.salesOrder.updateMany({ where: { id: event.docId, companyId: event.companyId, invoiceNo, tallyGone: { not: null } }, data: { tallyGone: null } });
    return freed.count + back.count > 0;
  }

  /**
   * 0.2.0 step 4-3: the number Tally gave a counter receipt (tally-sync's voucher.numbered, kind RECEIPT, docId the receipt's id).
   * Receivables saves a receipt of a series Tally numbers without a number and answers the counter with receiptNo null; the order
   * keeps the receipt's id (receiptId, its ERP reference) and stores the number here, so the order and its views show it.
   * Compare-and-set where the order has no number yet (sales_orders_receipt_pending_idx), so a redelivery, a copy, or eight at
   * once write once and audit once; a number already held is replaced only by that of a receipt sent again (previousNumber). A receipt that is no order's (a collection, a delivery
   * receipt, or one whose order is not saved yet) changes nothing: receivables holds that receipt's number.
   * Receivables takes the same number from the same event for its own receipt (it owns the receipt and its clash guards).
   * Answers whether an order took it.
   */
  async handleReceiptNumbered(event: { eventId: string; companyId: string; docId: string; number: string; previousNumber?: string }): Promise<boolean> {
    const number = event.number.trim();
    if (!number) return false;
    const held = event.previousNumber && event.previousNumber !== number ? { OR: [{ receiptNo: null }, { receiptNo: event.previousNumber }] } : { receiptNo: null };
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.salesOrder.findFirst({
        where: { companyId: event.companyId, receiptId: event.docId, ...held },
        select: { id: true, orderNo: true, status: true },
      });
      if (!order) return false;
      const { count } = await tx.salesOrder.updateMany({ where: { id: order.id, receiptId: event.docId, ...held }, data: { receiptNo: number } });
      if (count !== 1) return false;
      const actor = { id: 'tally-sync-service', role: SYSTEM_ROLE('tally-sync-service') };
      await this.lifecycle.audit(tx, order.id, order.status, order.status, actor, `Receipt ${number}: numbered by Tally`);
      this.logger.log(`Order ${order.orderNo}: receipt ${number} from Tally (${event.eventId})`);
      return true;
    });
  }

  /**
   * The audit trail, and `cancelledAt` on the order's copy: a trip does not start, nor a stop deliver, on a cancelled document
   * (logistics reads it). What a cancelled IRN means for the order and the bill otherwise is not decided.
   */
  async handleEInvoiceCancelled(event: ComplianceEnvelope<EInvoiceCancelledPayload>) {
    const doc = event.payload;
    if (!doc?.orderId) return;

    const order = await this.findForEvent(doc.orderId);
    if (!order) return;

    const note = `EINVOICE_CANCELLED: ${doc.docType} ${doc.docNo}, IRN ${doc.irn ?? 'none'}, reason code ${doc.reasonCode ?? 'none'}, at ${doc.cancelledAt ?? 'unknown'}`;
    const held = this.jsonObject(order.einvoice);
    const mine = doc.docType === 'INV' && order.invoiceNo === doc.docNo && !!doc.irn && held.irn === doc.irn;
    await this.recordCancelled(event, order, note, mine ? { einvoice: { ...held, cancelledAt: doc.cancelledAt ?? new Date().toISOString() } } : {});
  }

  /** An e-Way Bill cancelled on the portal: as a cancelled IRN. */
  async handleEwayBillCancelled(event: ComplianceEnvelope<EwayBillCancelledPayload>) {
    const doc = event.payload;
    if (!doc?.orderId || doc.docType !== 'INV') return;

    const order = await this.findForEvent(doc.orderId);
    if (!order) return;

    const note = `EWAY_BILL_CANCELLED: ${doc.docNo}, EWB ${doc.ewbNo ?? 'none'}, reason code ${doc.reasonCode ?? 'none'}, at ${doc.cancelledAt ?? 'unknown'}`;
    const held = this.jsonObject(order.ewayBill);
    const mine = order.invoiceNo === doc.docNo && !!doc.ewbNo && held.ewbNo === doc.ewbNo;
    await this.recordCancelled(event, order, note, mine ? { ewayBill: { ...held, status: 'CANCELLED', cancelledAt: doc.cancelledAt ?? new Date().toISOString() } } : {});
  }

  /** A redelivery finds its audit entry and changes nothing. The order's status is never touched. */
  private async recordCancelled(event: ComplianceEnvelope<unknown>, order: OrderWithItems, note: string, data: Prisma.SalesOrderUpdateManyMutationInput) {
    const recorded = await this.prisma.orderAuditLog.findFirst({ where: { orderId: order.id, note }, select: { id: true } });
    if (recorded) return;

    const actor = { id: event.actorId ?? 'system', role: SYSTEM_ROLE('compliance-einvoice-service') };
    await this.prisma.$transaction(async (tx) => {
      if (Object.keys(data).length > 0) await tx.salesOrder.updateMany({ where: { id: order.id }, data });
      await this.lifecycle.audit(tx, order.id, order.status, order.status, actor, note);
    });
  }

  private jsonObject(value: Prisma.JsonValue): Record<string, Prisma.InputJsonValue> {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, Prisma.InputJsonValue>) : {};
  }

  /**
   * Applies a status move only when the order is in one of the expected source statuses
   * (stale / duplicate events are ignored). Returns whether anything changed. `data` may be worked out from the order as
   * read here, as the trip's driver is.
   */
  private async applyDispatchMove(
    orderId: string,
    moves: Partial<Record<OrderStatus, OrderStatus>>,
    note: string,
    data: Prisma.SalesOrderUpdateManyMutationInput | ((order: OrderWithItems) => Prisma.SalesOrderUpdateManyMutationInput),
    actorId?: string,
  ): Promise<boolean> {
    const order = await this.findForEvent(orderId);
    const to = order ? moves[order.status] : undefined;
    if (!order || !to) return false;

    const actor = { id: actorId ?? 'system', role: SYSTEM_ROLE('logistics-dispatch-service') };
    const changes = typeof data === 'function' ? data(order) : data;
    await this.prisma.$transaction((tx) => this.lifecycle.transition(tx, order, to, actor, note, changes));
    return true;
  }

  // ---------------------------------------------------------------------------

  private requireNote(dto: CreditDecisionDto): string {
    const note = dto.note?.trim();
    if (!note) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.OVERRIDE_NOTE_REQUIRED,
        message: 'A supervisor note is required to approve or reject a credit hold',
      });
    }
    return note;
  }

  private assertStatus(order: { orderNo: string; id: string; status: OrderStatus }, allowed: OrderStatus[]) {
    if (!allowed.includes(order.status)) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `Order ${order.orderNo} is ${order.status}; expected ${allowed.join(' or ')}`,
        details: { orderId: order.id, status: order.status },
      });
    }
  }

  private decidePendingOverride(
    tx: Prisma.TransactionClient,
    orderId: string,
    status: 'APPROVED' | 'REJECTED',
    actor: Actor,
    note: string,
  ) {
    return tx.creditOverride.updateMany({
      where: { orderId, status: 'PENDING' },
      data: { status, decidedBy: actor.id, decisionNote: note, decidedAt: new Date() },
    });
  }

  /** Every order an event names, in one read (`id IN (...)`); unknown ids are logged and left out of the map. */
  private async findManyForEvent(orderIds: string[]): Promise<Map<string, OrderWithItems>> {
    const ids = [...new Set(orderIds)];
    if (!ids.length) return new Map();
    const rows = await inChunks(ids, (some) => this.prisma.salesOrder.findMany({ where: { id: { in: some } }, include: { items: true } }));
    const byId = new Map(rows.map((o) => [o.id, o]));
    for (const id of ids) if (!byId.has(id)) this.logger.warn(`Event references unknown order ${id}`);
    return byId;
  }

  private async findForEvent(orderId: string) {
    const order = await this.prisma.salesOrder.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order) this.logger.warn(`Event references unknown order ${orderId}`);
    return order;
  }
}

import { Injectable, ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException, Logger } from '@nestjs/common';
import { CreditStatus, DiscrepancyReason, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { act, OrderLifecycleService, Actor } from './order-lifecycle.service';
import { OrdersService } from './orders.service';
import {
  CreditDecisionDto,
  MoveBillingOwnerDto,
  RecheckOrderDto,
  CancelOrderDto,
  RevokeOrderDto,
  ListCreditOverridesQueryDto,
} from './dto/order.dto';
import { pageOrCursor } from '../../common/dto/keyset-list';
import { dateRange } from '../../common/dto/list-query';
import {
  CANCELLABLE_STATUSES,
  DISCREPANCY_LABELS,
  ERROR_CODES,
  KAFKA_EVENTS,
  RECHECK_FROM_STATUSES,
} from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { businessDate, toDbDate } from '../../common/utils/date.util';
import { eventItems, isEditable, isReloading, OrderWithItems, toOrderView } from './order-view.mapper';
import { statusAfterHold } from './price-check';
import { countOf } from '../../common/utils/plural.util';

export interface InventoryVerifiedEvent {
  orderId: string;
  verifiedBy: string;
  itemCount?: number;
}

export interface InventoryDiscrepancyEvent {
  orderId: string;
  flaggedBy: string;
  discrepancies: Array<{
    orderItemId: string;
    requestedQty?: number;
    verifiedQty: number;
    shortageQty?: number;
    reason?: string;
    notes?: string;
  }>;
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
    invoiceNo: string;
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
  invoiceDate: string;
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
    const where: Prisma.CreditOverrideWhereInput = { companyId, status: { in: query.status } };
    if (query.customerId) where.customerId = query.customerId;
    if (query.orderId) where.orderId = query.orderId;
    const createdAt = dateRange(query.from, query.to);
    if (createdAt) where.createdAt = createdAt;
    // page or cursor on (createdAt, id) (AGENT.md §3.3)
    const { rows, pagination, nextCursor } = await pageOrCursor(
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
      (w) => this.prisma.creditOverride.count({ where: w }),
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

  async approveCredit(actor: Actor, companyId: string, orderId: string, dto: CreditDecisionDto) {
    const note = this.requireNote(dto);
    const order = await this.orders.findOrThrow(companyId, orderId);
    this.assertStatus(order, [OrderStatus.CREDIT_HOLD]);

    const updated = await this.prisma.$transaction(async (tx) => {
      // A first hold goes to the godown; a hold raised by an edit after picking returns to its truck or to staging
      await this.lifecycle.transition(tx, order, statusAfterHold(order), actor, act('CREDIT_OVERRIDE_APPROVED', note), {
        creditStatus: CreditStatus.OVERRIDDEN,
        creditOverrideApproved: true,
        creditOverrideBy: actor.id,
        creditOverrideNote: note,
        creditApprovedAmount: order.grandTotal,
      });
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
      return row;
    });

    return {
      ...toOrderView(updated),
      creditApprovedAmount: toNumber(updated.creditApprovedAmount),
    };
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
      });
      // Back to draft: inventory releases the stock and closes the card on credit_rejected, so a later submit is picked afresh
      await tx.orderItem.updateMany({
        where: { orderId: order.id },
        data: { reservedQty: ZERO, loaded: false, verifiedQty: null, batchId: null, isDiscrepancy: false, discrepancyReason: null, discrepancyNotes: null },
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
        error: order.invoiceNo ? ERROR_CODES.ORDER_ALREADY_INVOICED : ERROR_CODES.ORDER_INVALID_STATE,
        message: `${order.orderNo} is ${order.status}; cannot cancel.`,
        details: { orderId: order.id, status: order.status, invoiceNo: order.invoiceNo },
      });
    }
    // Asked of compliance, which owns the documents: the order's own invoiceNo can lag behind a number already issued
    const liveDocuments = await this.settings.liveDocuments(companyId, order.id);
    if (liveDocuments.length > 0) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_HAS_LIVE_DOCUMENTS,
        message: `${order.orderNo} has invoice ${liveDocuments.join(', ')}. Cancel the documents first, or raise a credit note.`,
        details: { orderId: order.id, documents: liveDocuments },
      });
    }

    const now = new Date();
    const reason = dto.reason?.trim() || null;
    const row = await this.prisma.$transaction(async (tx) => {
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
   * hold has it. An invoiced order back on a loading truck goes back to the depot, keeping its invoice and freight.
   */
  async revokeFromTrip(actor: Actor, companyId: string, orderId: string, dto: RevokeOrderDto) {
    const order = await this.orders.findOrThrow(companyId, orderId);
    const reloading = isReloading(order);
    if (!reloading) this.orders.assertBeforeRelease(order, 'revoked from its truck');
    if (!order.deliveryTripId) {
      throw new ConflictException({ error: ERROR_CODES.NOT_ON_TRUCK, message: `${order.orderNo} is not on a truck.`, details: { orderId: order.id } });
    }

    const now = new Date();
    const tripId = order.deliveryTripId;
    const trip = order.tripNumber ?? tripId;
    const reason = dto.reason?.trim() || null;
    const onTruck = order.status === OrderStatus.LOADING || order.status === OrderStatus.LOAD_CHECKED;
    const next = reloading ? OrderStatus.RETURNED_TO_DEPOT : onTruck ? OrderStatus.VERIFIED : order.status;
    const after =
      next === OrderStatus.VERIFIED
        ? 'back in dispatch staging'
        : next === OrderStatus.RETURNED_TO_DEPOT
          ? `back at the depot, still invoiced as ${order.invoiceNo}`
          : `stays ${next}`;
    const row = await this.prisma.$transaction(async (tx) => {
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
      for (const item of order.items) {
        if (item.verifiedQty === null || item.isDiscrepancy) {
          await tx.orderItem.update({
            where: { id: item.id },
            data: { verifiedQty: item.requestedQty, isDiscrepancy: false, discrepancyReason: null, discrepancyNotes: null },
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
      for (const item of unpicked) {
        await tx.orderItem.update({
          where: { id: item.id },
          data: { verifiedQty: item.requestedQty, isDiscrepancy: false, discrepancyReason: null, discrepancyNotes: null },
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
    const summary = flagged
      .map((d) => {
        const item = order.items.find((i) => i.id === d.orderItemId)!;
        return `${item.itemName}: requested ${Number(item.requestedQty)}, found ${d.verifiedQty} sound — ${DISCREPANCY_LABELS[d.reason]}${d.notes ? `. ${d.notes}` : ''}`;
      })
      .join('\n');
    const recheck = order.status === OrderStatus.RECHECK ? `Recheck (${order.recheckReason}): ` : '';

    const actor = { id: event.flaggedBy, role: SYSTEM_ROLE('inventory-godown-service') };
    await this.prisma.$transaction(async (tx) => {
      for (const d of flagged) {
        await tx.orderItem.update({
          where: { id: d.orderItemId },
          data: {
            verifiedQty: dec(d.verifiedQty),
            isDiscrepancy: true,
            discrepancyReason: d.reason,
            discrepancyNotes: d.notes?.trim() || null,
          },
        });
      }
      // The godown checks every line before it can flag any: the others were found as requested
      for (const item of order.items) {
        if (!flagged.some((d) => d.orderItemId === item.id) && item.verifiedQty === null) {
          await tx.orderItem.update({ where: { id: item.id }, data: { verifiedQty: item.requestedQty, isDiscrepancy: false, discrepancyReason: null, discrepancyNotes: null } });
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
    });
  }

  /**
   * Invoices are minted in logistics at release; the first release also charges a credit order to the customer's
   * account, due after the credit days. An order released before (returned to the depot) keeps its invoice and freight.
   */
  async handleTripReleased(event: TripReleasedEvent) {
    const releasedAt = event.releasedAt ? new Date(event.releasedAt) : new Date();
    const actor = { id: event.releasedBy ?? 'system', role: SYSTEM_ROLE('logistics-dispatch-service') };
    const trip = event.tripNumber ?? event.tripId;
    const driver = eventDriver(event);

    // One read for every stop's order and one for the credit days of the stops charged now, not one per stop
    const stops = event.orders ?? [];
    const orders = await this.findManyForEvent(stops.map((s) => s.orderId));
    const charged = [...orders.values()].filter(
      (o) =>
        !o.releasedAt &&
        o.paymentMode === 'CREDIT' &&
        o.status !== OrderStatus.ASSIGNED_TO_VEHICLE &&
        this.lifecycle.canTransition(o.status, OrderStatus.ASSIGNED_TO_VEHICLE),
    );
    const creditDaysOf = charged.length ? await this.customers.creditDaysOf(charged.map((o) => o.customerId)) : new Map<string, number>();

    for (const stop of stops) {
      const order = orders.get(stop.orderId);
      if (!order || order.status === OrderStatus.ASSIGNED_TO_VEHICLE) continue;
      if (!this.lifecycle.canTransition(order.status, OrderStatus.ASSIGNED_TO_VEHICLE)) {
        this.logger.warn(`trip_released ${event.tripId}: order ${order.orderNo} is ${order.status}, skipping`);
        continue;
      }

      // An order minted through POST /orders/:id/mint-invoice keeps that number and date
      const invoiceNo = order.invoiceNo ?? stop.invoiceNo;
      if (order.invoiceNo && order.invoiceNo !== stop.invoiceNo) {
        this.logger.error(`trip_released ${event.tripId}: order ${order.orderNo} is ${order.invoiceNo}, event says ${stop.invoiceNo}; keeping ${order.invoiceNo}`);
      }

      const first = !order.releasedAt;
      const priority = stop.stopPriority ?? order.tripStopPriority;
      const onTruck = `${trip} stop ${priority}${event.vehicleReg ? ` on ${event.vehicleReg}` : ''}`;
      const grandTotal = first && stop.grandTotal !== undefined ? dec(stop.grandTotal) : order.grandTotal;
      const onCredit = first && order.paymentMode === 'CREDIT';
      // Read before the loop: it reaches another database
      const creditDays = onCredit ? creditDaysOf.get(order.customerId) ?? 0 : 0;
      const dueDate = onCredit ? new Date(toDbDate(businessDate(releasedAt)).getTime() + creditDays * 86_400_000) : null;

      await this.prisma.$transaction(async (tx) => {
        await this.lifecycle.transition(
          tx,
          order,
          OrderStatus.ASSIGNED_TO_VEHICLE,
          actor,
          first
            ? act('ASSIGNED_TO_VEHICLE', `Invoice ${invoiceNo}; released on ${onTruck}`)
            : act('RERELEASED', `Already invoiced as ${invoiceNo}; out again on ${onTruck}, no new invoice`),
          {
            invoiceNo,
            invoicedAt: order.invoicedAt ?? releasedAt,
            deliveryTripId: event.tripId,
            tripNumber: event.tripNumber ?? order.tripNumber,
            vehicleReg: event.vehicleReg ?? order.vehicleReg,
            tripStopPriority: priority,
            tripDriverId: tripDriverFor(event.tripId, driver, order),
            // Null while the IRP has not answered: never a write, so a later IRN is not overwritten
            ...(stop.einvoice ? { einvoice: stop.einvoice } : {}),
            ...(stop.ewayBill ? { ewayBill: stop.ewayBill } : {}),
            ...(first
              ? {
                  releasedAt,
                  grandTotal,
                  extraCharges: dec(stop.extraCharges ?? 0),
                }
              : {}),
            ...(onCredit ? { creditAmount: grandTotal, dueDate } : {}),
          },
        );
        if (onCredit) {
          await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CHARGED_TO_ACCOUNT, order.id, {
            orderId: order.id,
            orderNo: order.orderNo,
            companyId: order.companyId,
            customerId: order.customerId,
            invoiceNo,
            amount: toNumber(grandTotal),
            billedAt: releasedAt.toISOString(),
            dueDate: dueDate!.toISOString().slice(0, 10),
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
    await this.prisma.$transaction((tx) =>
      this.lifecycle.transition(tx, order, OrderStatus.DELIVERED, actor, act('DELIVERED', `Received by ${receiver}; POD photo captured${collected.gt(0) ? `; ${formatInr(collected)} collected` : ''}`), {
        deliveredByDriverId: event.deliveredByDriverId,
        deliveredAt: event.deliveredAt ? new Date(event.deliveredAt) : new Date(),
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
      const returned = order?.status === OrderStatus.RETURNED_TO_DEPOT ? ` (already invoiced as ${order.invoiceNo}; the e-Way Bill Part B is updated at release)` : '';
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

  // Security gate found a shortage or damage: back to the godown. Stale flags are ignored.
  /** The godown asked for a recheck on its own route: the same recheck as POST /orders/:id/recheck. A redelivery finds it done. */
  async handleInventoryRecheck(event: { orderId: string; reason: string; requestedBy: string }) {
    const order = await this.findForEvent(event.orderId);
    if (!order || !RECHECK_FROM_STATUSES.includes(order.status) || !isEditable(order)) return;
    const names = await this.staff.namesOf([event.requestedBy]);
    const by = names.get(event.requestedBy);
    const detail = `Recheck requested${by ? ` by ${shortName(by, '')}` : ''}${order.deliveryTripId ? ` on ${order.tripNumber ?? order.deliveryTripId}` : ''}: ${event.reason}`;
    await this.startRecheck({ id: event.requestedBy, role: SYSTEM_ROLE('inventory-godown-service') }, order, event.reason, act('RECHECK_REQUESTED', detail));
  }

  /**
   * The godown could not reserve the stock. The blueprint refuses the submit with this message and the order stays with
   * billing, so it comes back as a draft showing why: billing splits it across godowns or cuts the quantity, and submits
   * again. It leaves any truck and any waiting credit request. A redelivery finds it already a draft.
   */
  async handleReservationFailed(event: { orderId: string; reason: string }) {
    const order = await this.findForEvent(event.orderId);
    const awaiting: OrderStatus[] = [OrderStatus.PENDING_INVENTORY, OrderStatus.RECHECK, OrderStatus.PRICE_HOLD, OrderStatus.CREDIT_HOLD];
    if (!order || !awaiting.includes(order.status)) return;
    const actor = { id: 'inventory-godown-service', role: SYSTEM_ROLE('inventory-godown-service') };
    const tripId = order.deliveryTripId;
    await this.prisma.$transaction(async (tx) => {
      await this.lifecycle.transition(tx, order, OrderStatus.DRAFT, actor, act('RESERVATION_FAILED', event.reason), {
        ...OFF_TRUCK,
        discrepancyNote: event.reason,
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
        data: { reservedQty: ZERO, loaded: false, verifiedQty: null, batchId: null, isDiscrepancy: false, discrepancyReason: null, discrepancyNotes: null },
      });
      await tx.creditOverride.updateMany({ where: { orderId: order.id, status: 'PENDING' }, data: { status: 'WITHDRAWN', decidedAt: new Date() } });
      if (tripId) {
        await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_REVOKED, order.id, {
          orderId: order.id,
          orderNo: order.orderNo,
          tripId,
          status: OrderStatus.DRAFT,
          reason: event.reason,
          revokedBy: actor.id,
        });
      }
    });
  }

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
        `Taken off ${where} and returned to the depot by ${shortName(name, event.by ?? 'the supervisor')}: ${event.reason ?? ''}. Keeps invoice ${order.invoiceNo}${order.einvoice ? ', its IRN' : ''}${order.ewayBill ? ' and its e-Way Bill' : ''}; stock stays billed`,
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
  // Statutory events from compliance-einvoice-service, the only minter of invoice numbers
  // ---------------------------------------------------------------------------

  /**
   * Stamps the document on the order, including an IRN the retry worker obtained after the release.
   * invoicedAt becomes the document date so GSTR months stay right. Raised more than once per document:
   * only a change writes, so a redelivery adds no audit entry. The status is never touched.
   */
  async handleDocumentMinted(event: ComplianceEnvelope<DocumentMintedPayload>) {
    const doc = event.payload;
    // A credit note is not the order's invoice
    if (!doc?.orderId || !doc.docNo || doc.docType !== 'INV') return;

    const order = await this.findForEvent(doc.orderId);
    if (!order) return;
    if (order.invoiceNo && order.invoiceNo !== doc.docNo) {
      this.logger.error(`document_minted: order ${order.orderNo} is ${order.invoiceNo}, event says ${doc.docNo}; keeping ${order.invoiceNo}`);
      return;
    }

    const previousEinvoice = this.jsonObject(order.einvoice);
    const previousEway = this.jsonObject(order.ewayBill);
    const documentDate = doc.invoiceDate ? new Date(doc.invoiceDate) : order.invoicedAt;
    const irnIsNew = !!doc.irn && previousEinvoice.irn !== doc.irn;
    const ewbIsNew = !!doc.ewbNo && previousEway.ewbNo !== doc.ewbNo;
    const dateIsNew = documentDate?.getTime() !== order.invoicedAt?.getTime();
    if (order.invoiceNo === doc.docNo && !irnIsNew && !ewbIsNew && !dateIsNew) return;

    const data: Prisma.SalesOrderUpdateManyMutationInput = {
      invoiceNo: doc.docNo,
      invoicedAt: documentDate,
      // The event has no QR or validity: what the generate-documents response stored is kept
      ...(irnIsNew ? { einvoice: { ...previousEinvoice, irn: doc.irn, ackNo: doc.ackNo, isSandbox: doc.isSandbox } } : {}),
      ...(ewbIsNew ? { ewayBill: { ...previousEway, ewbNo: doc.ewbNo, status: doc.ewayBillStatus, isSandbox: doc.isSandbox } } : {}),
    };
    const actor = { id: event.actorId ?? 'system', role: SYSTEM_ROLE('compliance-einvoice-service') };

    try {
      await this.prisma.$transaction(async (tx) => {
        const res = await tx.salesOrder.updateMany({
          where: { id: order.id, OR: [{ invoiceNo: null }, { invoiceNo: doc.docNo }] },
          data,
        });
        if (res.count === 1) {
          await this.lifecycle.audit(
            tx,
            order.id,
            order.status,
            order.status,
            actor,
            `Document ${doc.docNo}: e-Invoice ${doc.einvoiceStatus}, e-Way Bill ${doc.ewayBillStatus}`,
          );
        }
      });
    } catch (err) {
      // The number is on another order: retrying can never succeed, so do not block the partition
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.error(`document_minted: invoice ${doc.docNo} is already on another order, not stamped on ${order.orderNo}`);
        return;
      }
      throw err;
    }
  }

  /**
   * Audit trail only for now: what a cancelled IRN means for the order and the bill is not decided.
   */
  async handleEInvoiceCancelled(event: ComplianceEnvelope<EInvoiceCancelledPayload>) {
    const doc = event.payload;
    if (!doc?.orderId) return;

    const order = await this.findForEvent(doc.orderId);
    if (!order) return;

    const note = `EINVOICE_CANCELLED: ${doc.docType} ${doc.docNo}, IRN ${doc.irn ?? 'none'}, reason code ${doc.reasonCode ?? 'none'}, at ${doc.cancelledAt ?? 'unknown'}`;
    const recorded = await this.prisma.orderAuditLog.findFirst({ where: { orderId: order.id, note }, select: { id: true } });
    if (recorded) return;

    const actor = { id: event.actorId ?? 'system', role: SYSTEM_ROLE('compliance-einvoice-service') };
    await this.lifecycle.audit(this.prisma, order.id, order.status, order.status, actor, note);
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
    const rows = await this.prisma.salesOrder.findMany({ where: { id: { in: ids } }, include: { items: true } });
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

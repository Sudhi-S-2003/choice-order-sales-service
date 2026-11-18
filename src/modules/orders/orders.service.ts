import { BadRequestException, Injectable, Logger, NotFoundException, ConflictException } from '@nestjs/common';
import { CreditStatus, OrderItem, OrderStatus, Prisma, SalesChannel } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService, CustomerCreditSnapshot } from '../../infrastructure/readers/customer-reader.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { LogisticsReaderService } from '../../infrastructure/readers/logistics-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { CreditCheck, creditCheckFor } from './credit-policy';
import { assertCustomerInBook, channelAuditNote, channelPriceLevel, OrderChannel, resolveOrderChannel } from './channel-policy';
import { act, OrderLifecycleService, Actor } from './order-lifecycle.service';
import { OrderPricingService, PricedLine } from './order-pricing.service';
import { CreateOrderDto, AdjustOrderDto, ListOrderAuditQueryDto, ListOrdersQueryDto } from './dto/order.dto';
import { buildPaginatedResponse } from '../../common/dto/pagination.dto';
import { pageOrCursor } from '../../common/dto/keyset-list';
import { dateRange, orderByStable, searchAcross } from '../../common/dto/list-query';
import { ERROR_CODES, KAFKA_EVENTS, seriesPrefixFor } from '../../common/constants/business.constants';
import { formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { businessDate, businessDayRange, toDbDate } from '../../common/utils/date.util';
import { auditAction, isEditable, isReloading, OrderWithItems, reservationFields, staffRef, toOrderSummary, toOrderView, toRecentActivity } from './order-view.mapper';
import { checkedByWhere, deliveredLateWhere, driverWhere } from './order-list-filters';
import { approvalCovers, NO_DISCOUNT, PriceApproval, PriceCheck, rateOverrideDetails, resolveDiscount } from './price-check';
import { DUPLICATE_SCAN_LIMIT, DUPLICATE_WINDOW_MS, duplicateWarnings, OrderWarning } from './duplicate-check';
import { countOf } from '../../common/utils/plural.util';

const RATE_OVERRIDE_NOTE = 'RATE_OVERRIDE: ';
const OVERVIEW_RECENT_ENTRIES = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CreditDecision {
  check: CreditCheck | null;
  creditStatus: CreditStatus | null;
  reasons: string[];
  hold: boolean;
}

const NO_CREDIT_DECISION: CreditDecision = { check: null, creditStatus: null, reasons: [], hold: false };

/** What an edit does to one line: kept with its pick, reset for a new pick, or new. */
interface LinePlan {
  line: PricedLine;
  old: OrderItem | null;
  reset: boolean;
}

const creditBlockedDetail = (reasons: string[]) => `Credit blocked (${reasons.join('; ')}); held for supervisor approval`;

const creditWarning = (credit: CreditDecision) =>
  credit.creditStatus === CreditStatus.WARNED ? ` — credit warning: ${credit.reasons.join('; ')}` : '';

const qtyText = (n: Prisma.Decimal, uom: string) => `${Number(n)} ${uom}`;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly customerReader: CustomerReaderService,
    private readonly logisticsReader: LogisticsReaderService,
    private readonly staffReader: StaffReaderService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly pricing: OrderPricingService,
    private readonly settings: ComplianceSettingsReaderService,
  ) {}

  // ---------------------------------------------------------------------------
  // Intake
  // ---------------------------------------------------------------------------

  /** Every save answers with `warnings` (the demo's possible-duplicate warning), which never stop the order. */
  async createOrder(actor: Actor, token: string, companyId: string, dto: CreateOrderDto) {
    const saved = await this.intake(actor, companyId, dto);
    // The form's customer and items are the saved order's: a re-save takes the whole form
    return { ...saved, warnings: await this.duplicateWarnings(companyId, { id: saved.id, customerId: dto.customerId, items: dto.items }) };
  }

  /**
   * Another order for the customer in the last 24 hours with the same items. Bounded: the customer's newest orders that hold
   * at least the first item, on the (companyId, customerId, createdAt) index. Read after the save, and a failed read only
   * costs the warning.
   */
  async duplicateWarnings(companyId: string, order: { id: string; customerId: string; items: { itemId: string }[] }): Promise<OrderWarning[]> {
    const itemIds = [...new Set(order.items.map((i) => i.itemId))].sort();
    if (!itemIds.length) return [];
    try {
      const now = new Date();
      const candidates = await this.prisma.salesOrder.findMany({
        where: {
          companyId,
          customerId: order.customerId,
          createdAt: { gt: new Date(now.getTime() - DUPLICATE_WINDOW_MS) },
          status: { not: OrderStatus.CANCELLED },
          id: { not: order.id },
          items: { some: { itemId: itemIds[0] } },
        },
        orderBy: { createdAt: 'desc' },
        take: DUPLICATE_SCAN_LIMIT,
        select: { id: true, orderNo: true, status: true, createdAt: true, items: { select: { itemId: true } } },
      });
      return duplicateWarnings({ id: order.id, itemIds }, candidates, now);
    } catch (err: any) {
      this.logger.warn(`Duplicate check for order ${order.id} skipped: ${err?.message}`);
      return [];
    }
  }

  private async intake(actor: Actor, companyId: string, dto: CreateOrderDto) {
    if (dto.orderId) return this.resaveDraft(actor, companyId, dto.orderId, dto);

    if (!dto.sourceDocumentId) return this.placeOrder(actor, companyId, dto);

    const existing = await this.findBySourceDocument(companyId, dto.sourceDocumentId);
    if (existing) return existing;
    try {
      return await this.placeOrder(actor, companyId, dto);
    } catch (err) {
      // Lost a race on the same document: the transaction rolled back, so no number was used
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' && String(err.meta?.target).includes('sourceDocumentId')) {
        const winner = await this.findBySourceDocument(companyId, dto.sourceDocumentId);
        if (winner) return winner;
      }
      throw err;
    }
  }

  private async findBySourceDocument(companyId: string, sourceDocumentId: string) {
    const order = await this.prisma.salesOrder.findUnique({
      where: { companyId_sourceDocumentId: { companyId, sourceDocumentId } },
      include: { items: true },
    });
    return order ? { ...toOrderView(order), creditCheck: null, message: this.statusMessage(order.status) } : null;
  }

  /** Wanted-by: the date given, else tomorrow for a delivery and today for a pickup. Never in the past. */
  wantedByOf(wantedBy: string | undefined, deliveryRequired: boolean): Date {
    const today = businessDate();
    const date = wantedBy ?? new Date(toDbDate(today).getTime() + (deliveryRequired ? DAY_MS : 0)).toISOString().slice(0, 10);
    if (date < today) {
      throw new BadRequestException({ error: ERROR_CODES.PAST_DATE, message: 'Wanted-by date cannot be in the past.' });
    }
    return toDbDate(date);
  }

  private async placeOrder(actor: Actor, companyId: string, dto: CreateOrderDto) {
    // One read of the customer contract view serves pricing (state code), channel and the credit gate
    const customer = await this.customerReader.getCreditSnapshot(dto.customerId);
    assertCustomerInBook(customer, companyId);
    const channel = resolveOrderChannel(customer, dto.channel, dto.channelReason);
    const seriesPrefix = seriesPrefixFor(companyId, channel.channel);
    const wantedBy = this.wantedByOf(dto.wantedBy, dto.deliveryRequired);
    const { companyStateCode } = await this.settings.getSettings(companyId);
    const stateCode = customer.stateCode || companyStateCode;
    const isInterState = stateCode !== companyStateCode;

    const priceLevel = dto.priceLevel ?? channelPriceLevel(customer, channel.channel);
    const discount = resolveDiscount(NO_DISCOUNT, dto);
    const { lines, totals, check } = await this.pricing.priceOrder(
      { companyId, customerId: dto.customerId, priceLevel, isInterState, discount },
      dto.items,
    );
    if (dto.submitToInventory) {
      this.assertPriceReasons(check);
      await this.pricing.assertStock(lines.map((l) => ({ ...l, qty: l.requestedQty })));
    }

    // Prices come first: credit is checked once they are approved. The godown reserves meanwhile, and nobody picks yet
    const priceHeld = dto.submitToInventory && !approvalCovers(null, check);
    const credit = dto.submitToInventory && !priceHeld
      ? await this.runCredit(customer, totals.grandTotal, dto.paymentMode, { creditOverrideApproved: false, creditApprovedAmount: null })
      : NO_CREDIT_DECISION;

    const status: OrderStatus = !dto.submitToInventory
      ? OrderStatus.DRAFT
      : priceHeld
        ? OrderStatus.PRICE_HOLD
        : credit.hold
          ? OrderStatus.CREDIT_HOLD
          : OrderStatus.PENDING_INVENTORY;

    const order = await this.prisma.$transaction(async (tx) => {
      const orderNo = await this.lifecycle.nextOrderNo(tx, companyId);
      const created = await tx.salesOrder.create({
        data: {
          companyId,
          orderNo,
          channel: channel.channel,
          channelReason: channel.reason,
          seriesPrefix,
          sisterCompany: customer.sisterCompany,
          customerId: dto.customerId,
          customerName: customer.name,
          customerGstin: customer.gstin,
          billingAgentId: actor.id,
          billingOwnerId: actor.id,
          priceLevel,
          status,
          priority: dto.priority,
          wantedBy,
          deliveryRequired: dto.deliveryRequired,
          placeOfSupply: stateCode,
          isInterState,
          ...this.totalsData(totals),
          discountReason: discount.reason,
          discountNote: discount.note,
          priceHoldReasons: priceHeld ? check.holdReasons : [],
          paymentMode: dto.paymentMode,
          creditStatus: credit.creditStatus,
          creditReasons: credit.reasons,
          creditRequestNote: dto.creditRequestNote?.trim() || null,
          sourceDocumentId: dto.sourceDocumentId ?? null,
          items: { create: lines.map((l) => this.itemData(l, dto.submitToInventory)) },
        },
        include: { items: true },
      });

      const none = OrderStatus.DRAFT;
      if (discount.change) await this.lifecycle.audit(tx, created.id, none, none, actor, act('DISCOUNT_SET', `${orderNo}: ${discount.change}`));
      if (channel.reason) await this.lifecycle.audit(tx, created.id, none, none, actor, channelAuditNote(customer, channel, seriesPrefix, orderNo));
      await this.auditRateOverrides(tx, created, none, check, priceLevel, actor, dto.submitToInventory);
      await this.lifecycle.audit(tx, created.id, none, status, actor, this.intakeNote(status, check, credit));
      if (credit.hold) {
        await this.openCreditOverride(tx, created, actor, credit.reasons, dto.creditRequestNote?.trim() || null);
      }

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CREATED, created.id, {
        orderId: created.id,
        orderNo: created.orderNo,
        customerId: created.customerId,
        status: created.status,
        grandTotal: toNumber(created.grandTotal),
      });
      await this.publishRouting(tx, created, credit.reasons);
      return created;
    });

    return {
      ...toOrderView(order),
      creditCheck: credit.check,
      message: this.statusMessage(order.status),
    };
  }

  /** The audit note of a draft saved or submitted. */
  private intakeNote(status: OrderStatus, check: PriceCheck, credit: CreditDecision): string {
    if (status === OrderStatus.DRAFT) return act('DRAFT_SAVED', 'Draft saved');
    if (status === OrderStatus.PRICE_HOLD) return this.priceHoldNote(check);
    if (status === OrderStatus.CREDIT_HOLD) return act('SUBMITTED', creditBlockedDetail(credit.reasons));
    return act('SUBMITTED', `Submitted to inventory; stock reserved${creditWarning(credit)}`);
  }

  /** POST /orders with an orderId: the whole form again. Only a draft; every header field is taken from the form. */
  private async resaveDraft(actor: Actor, companyId: string, orderId: string, dto: CreateOrderDto) {
    const order = await this.findOrThrow(companyId, orderId);
    if (order.status !== OrderStatus.DRAFT) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `${order.orderNo} is ${order.status}; cannot edit.`,
        details: { orderId: order.id, status: order.status },
      });
    }
    // A draft left by a bring-in from Tally is Tally's sale: only repeating the bring-in finishes it
    if (order.tallyMasterId != null) {
      throw new ConflictException({
        error: ERROR_CODES.BROUGHT_IN_FROM_TALLY,
        message: `${order.orderNo} is being brought in from Tally. Bring it into the app again from the Tally console to finish it.`,
        details: { orderId: order.id, tallyMasterId: order.tallyMasterId },
      });
    }
    const customer = await this.customerReader.getCreditSnapshot(dto.customerId);
    assertCustomerInBook(customer, companyId);
    const channel = resolveOrderChannel(customer, dto.channel, dto.channelReason);
    const { companyStateCode } = await this.settings.getSettings(companyId);
    const stateCode = customer.stateCode || companyStateCode;

    return this.saveDraft(actor, order, {
      items: dto.items,
      submit: dto.submitToInventory,
      priceLevel: dto.priceLevel ?? channelPriceLevel(customer, channel.channel),
      creditRequestNote: dto.creditRequestNote,
      paymentMode: dto.paymentMode,
      // The whole form: no discount on it means none
      discount: { discountAmount: dto.discountAmount ?? 0, discountReason: dto.discountReason, discountNote: dto.discountNote },
      customer,
      channel,
      adjusted: false,
      header: {
        customerId: dto.customerId,
        customerName: customer.name,
        customerGstin: customer.gstin,
        sisterCompany: customer.sisterCompany,
        channel: channel.channel,
        channelReason: channel.reason,
        seriesPrefix: seriesPrefixFor(companyId, channel.channel),
        deliveryRequired: dto.deliveryRequired,
        paymentMode: dto.paymentMode,
        priority: dto.priority,
        wantedBy: this.wantedByOf(dto.wantedBy, dto.deliveryRequired),
        placeOfSupply: stateCode,
        isInterState: stateCode !== companyStateCode,
      },
    });
  }

  /**
   * A draft's lines are rebuilt, and on submit everything is reserved and picked afresh. It carries no trip and no pick to keep.
   */
  private async saveDraft(
    actor: Actor,
    order: OrderWithItems,
    input: {
      items: CreateOrderDto['items'];
      submit: boolean;
      priceLevel: OrderWithItems['priceLevel'];
      creditRequestNote?: string;
      paymentMode: string | null;
      discount: { discountAmount?: number; discountReason?: CreateOrderDto['discountReason']; discountNote?: CreateOrderDto['discountNote'] } | null;
      customer: CustomerCreditSnapshot | null;
      channel: OrderChannel | null;
      adjusted: boolean;
      header: Prisma.SalesOrderUpdateManyMutationInput & { customerId?: string; isInterState?: boolean; seriesPrefix?: string };
    },
  ) {
    const discount = input.discount
      ? resolveDiscount({ amount: order.discountAmount, reason: order.discountReason, note: order.discountNote }, input.discount)
      : { amount: order.discountAmount, reason: order.discountReason, note: order.discountNote, change: null };
    const customerId = input.header.customerId ?? order.customerId;
    const { lines, totals, check } = await this.pricing.priceOrder(
      {
        companyId: order.companyId,
        customerId,
        priceLevel: input.priceLevel,
        isInterState: input.header.isInterState ?? order.isInterState,
        extraCharges: order.extraCharges,
        discount,
      },
      input.items,
    );

    let status: OrderStatus = OrderStatus.DRAFT;
    let credit = NO_CREDIT_DECISION;
    if (input.submit) {
      this.assertPriceReasons(check, order.orderNo);
      await this.pricing.assertStock(lines.map((l) => ({ ...l, qty: l.requestedQty })));
      if (!approvalCovers(order.priceApproval as PriceApproval | null, check)) {
        status = OrderStatus.PRICE_HOLD;
      } else {
        const customer = input.customer ?? (await this.customerReader.getCreditSnapshot(customerId));
        credit = await this.runCredit(customer, totals.grandTotal, input.paymentMode ?? 'CREDIT', order);
        status = credit.hold ? OrderStatus.CREDIT_HOLD : OrderStatus.PENDING_INVENTORY;
      }
    }
    const requestNote = input.creditRequestNote?.trim() || order.creditRequestNote;
    const channelChanged = !!input.channel && (input.channel.channel !== order.channel || input.channel.reason !== order.channelReason);

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.orderItem.deleteMany({ where: { orderId: order.id } });
      await tx.orderItem.createMany({ data: lines.map((l) => ({ orderId: order.id, ...this.itemData(l, input.submit) })) });
      await this.lifecycle.transition(tx, order, status, actor, null, {
        ...input.header,
        ...this.totalsData(totals),
        discountReason: discount.reason,
        discountNote: discount.note,
        priceLevel: input.priceLevel,
        priceHoldReasons: status === OrderStatus.PRICE_HOLD ? check.holdReasons : [],
        creditStatus: credit.creditStatus,
        creditReasons: credit.reasons,
        creditRequestNote: requestNote,
        ...(input.submit ? { discrepancyNote: null, discrepancyFlaggedAt: null } : {}),
      });

      const draft = OrderStatus.DRAFT;
      if (input.adjusted) {
        await this.lifecycle.audit(tx, order.id, draft, draft, actor, act('ADJUSTED', `Lines adjusted; new total ${formatInr(totals.grandTotal)}`));
      }
      if (discount.change) await this.lifecycle.audit(tx, order.id, draft, draft, actor, act('DISCOUNT_SET', `${order.orderNo}: ${discount.change}`));
      if (channelChanged && input.channel?.reason && input.customer) {
        const prefix = seriesPrefixFor(order.companyId, input.channel.channel);
        await this.lifecycle.audit(tx, order.id, draft, draft, actor, channelAuditNote(input.customer, input.channel, prefix, order.orderNo));
      }
      await this.auditRateOverrides(tx, order, draft, check, input.priceLevel, actor, input.submit);
      if (status !== draft || !input.adjusted) {
        await this.lifecycle.audit(tx, order.id, draft, status, actor, this.intakeNote(status, check, credit));
      }
      if (credit.hold) await this.openCreditOverride(tx, { ...order, customerId, grandTotal: totals.grandTotal }, actor, credit.reasons, requestNote);

      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_ADJUSTED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        status: row.status,
        tripId: null,
        contentChanged: true,
        adjustedBy: actor.id,
        changedLineIds: row.items.map((i) => i.id),
        removedLineIds: order.items.map((i) => i.id),
        grandTotal: toNumber(row.grandTotal),
      });
      if (status !== draft) await this.publishRouting(tx, row, credit.reasons);
      return row;
    });

    return input.adjusted
      ? this.adjustResponse(updated, credit)
      : { ...toOrderView(updated), creditCheck: credit.check, message: this.statusMessage(updated.status) };
  }

  /**
   * Discrepancy resolution and any edit before release: quantity, rate, removed and added lines. A line that keeps its
   * item, godown and quantity keeps its pick and load tick (a rate change only re-prices it); changed and new lines go
   * back to the godown; a raised total re-runs the credit check, and an approved override covers up to its amount.
   */
  async adjustOrder(actor: Actor, token: string, companyId: string, orderId: string, dto: AdjustOrderDto) {
    const order = await this.findOrThrow(companyId, orderId);
    this.assertBeforeRelease(order, 'edited');

    if (order.status === OrderStatus.DRAFT) {
      return this.saveDraft(actor, order, {
        items: dto.adjustedItems,
        submit: dto.resubmitToInventory,
        priceLevel: dto.priceLevel ?? order.priceLevel,
        creditRequestNote: dto.creditRequestNote,
        paymentMode: order.paymentMode,
        // Absent means unchanged
        discount: dto.discountAmount !== undefined ? dto : null,
        customer: null,
        channel: null,
        adjusted: true,
        header: {},
      });
    }

    const prev = order.status;
    const before = order.grandTotal;
    const priceLevel = dto.priceLevel ?? order.priceLevel;
    const discount =
      dto.discountAmount !== undefined
        ? resolveDiscount({ amount: order.discountAmount, reason: order.discountReason, note: order.discountNote }, dto)
        : { amount: order.discountAmount, reason: order.discountReason, note: order.discountNote, change: null };

    const { lines, totals, check } = await this.pricing.priceOrder(
      {
        companyId,
        customerId: order.customerId,
        priceLevel,
        isInterState: order.isInterState,
        extraCharges: order.extraCharges,
        discount,
      },
      dto.adjustedItems,
    );

    const { plans, removed, changes, contentChanged } = this.planLineEdits(order, lines);
    if (dto.priceLevel && dto.priceLevel !== order.priceLevel) changes.unshift(`price level ${order.priceLevel} → ${dto.priceLevel}`);
    if (discount.change) changes.push(discount.change);
    if (changes.length === 0) {
      throw new BadRequestException({ error: ERROR_CODES.NO_CHANGES, message: `Nothing on ${order.orderNo} was changed.` });
    }
    this.assertPriceReasons(check, order.orderNo);

    const reserved = new Map<string, Prisma.Decimal>();
    for (const i of order.items) {
      const key = `${i.itemId}|${i.godownId}`;
      reserved.set(key, (reserved.get(key) ?? ZERO).plus(i.reservedQty));
    }
    await this.pricing.assertStock(lines.map((l) => ({ ...l, qty: l.requestedQty })), reserved);

    const priceHeld = !approvalCovers(order.priceApproval as PriceApproval | null, check);
    const checkCredit =
      !priceHeld && (totals.grandTotal.gt(before) || prev === OrderStatus.CREDIT_HOLD || prev === OrderStatus.DISCREPANCY_FLAGGED);
    const credit: CreditDecision = checkCredit
      ? await this.runCredit(await this.customerReader.getCreditSnapshot(order.customerId), totals.grandTotal, order.paymentMode ?? 'CREDIT', order)
      : { check: null, creditStatus: order.creditStatus, reasons: (order.creditReasons as string[]) ?? [], hold: false };

    const trip = order.tripNumber ?? order.deliveryTripId;
    const toPick = plans.filter((p) => !p.old || p.reset || p.old.verifiedQty === null).length;
    const kept = plans.length - toPick;
    const route = this.routeAfterEdit(order, { priceHeld, creditHold: credit.hold, toPick, kept, contentChanged, check, credit, trip });
    const tripRef = order.deliveryTripId;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (removed.length > 0) {
        await tx.orderItem.deleteMany({ where: { id: { in: removed.map((i) => i.id) } } });
      }
      for (const p of plans) {
        if (p.old) {
          await tx.orderItem.update({
            where: { id: p.old.id },
            data: { ...this.lineAmountsData(p.line), ...(p.reset ? this.resetVerificationData(p.line) : {}) },
          });
        } else {
          await tx.orderItem.create({ data: { orderId: order.id, ...this.itemData(p.line, true) } });
        }
      }
      // Security re-checks the whole order when its load changes
      if (tripRef && contentChanged) {
        await tx.orderItem.updateMany({ where: { orderId: order.id }, data: { loaded: false } });
      }

      await this.lifecycle.audit(tx, order.id, prev, prev, actor, act('ADJUSTED', `Lines adjusted: ${changes.join('; ')}; total ${formatInr(before)} → ${formatInr(totals.grandTotal)}`));
      await this.auditRateOverrides(tx, order, prev, check, priceLevel, actor, true);
      await this.lifecycle.transition(tx, order, route.status, actor, route.note, {
        ...this.totalsData(totals),
        discountReason: discount.reason,
        discountNote: discount.note,
        priceLevel,
        // Kept after an approval or a rejection so they can be read; cleared by the edit that clears the hold
        priceHoldReasons: priceHeld ? check.holdReasons : prev === OrderStatus.PRICE_HOLD ? [] : order.priceHoldReasons,
        creditStatus: credit.creditStatus,
        creditReasons: credit.reasons,
        creditRequestNote: dto.creditRequestNote?.trim() || order.creditRequestNote,
      });

      if (credit.hold) {
        await this.openCreditOverride(tx, order, actor, credit.reasons, dto.creditRequestNote?.trim() || order.creditRequestNote, totals.grandTotal);
      } else if (prev === OrderStatus.CREDIT_HOLD) {
        // No longer on credit hold, or waiting on prices first: the check runs again on approval
        await tx.creditOverride.updateMany({
          where: { orderId: order.id, status: 'PENDING' },
          data: { status: 'WITHDRAWN', decidedAt: new Date() },
        });
      }
      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_ADJUSTED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        status: row.status,
        tripId: row.deliveryTripId,
        contentChanged,
        adjustedBy: actor.id,
        // Edited lines whose pick inputs changed, plus lines that did not exist before
        changedLineIds: row.items.filter((i) => !order.items.some((o) => o.id === i.id) || plans.some((p) => p.old?.id === i.id && p.reset)).map((i) => i.id),
        removedLineIds: removed.map((i) => i.id),
        grandTotal: toNumber(row.grandTotal),
      });
      const heldLinesChanged = contentChanged && (route.status === OrderStatus.PRICE_HOLD || route.status === OrderStatus.CREDIT_HOLD);
      const backOnTruck = route.status === OrderStatus.LOADING && (contentChanged || prev !== OrderStatus.LOADING);
      const recheckLinesChanged = contentChanged && route.status === OrderStatus.RECHECK;
      if (route.status !== prev || route.status === OrderStatus.PENDING_INVENTORY || heldLinesChanged || backOnTruck || recheckLinesChanged) {
        await this.publishRouting(tx, row, credit.reasons);
      }
      return row;
    });

    return this.adjustResponse(updated, credit);
  }

  /** Matches the edited lines to the order's, as billing's screen sends them: by line id, else by item, godown and quantity. */
  private planLineEdits(order: OrderWithItems, lines: PricedLine[]) {
    const pool = [...order.items];
    const plans: LinePlan[] = [];
    const changes: string[] = [];
    let contentChanged = false;

    for (const line of lines) {
      const same = (l: OrderItem) => l.itemId === line.itemId && l.godownId === line.godownId;
      let i = line.lineId ? pool.findIndex((l) => l.id === line.lineId && same(l)) : -1;
      if (i < 0) i = pool.findIndex((l) => same(l) && l.requestedQty.equals(line.requestedQty));
      if (i < 0 && !line.lineId) i = pool.findIndex(same);
      const old = i >= 0 ? pool.splice(i, 1)[0] : null;

      if (!old) {
        changes.push(`${line.itemName}: added ${qtyText(line.requestedQty, line.uom)} @ ${formatInr(line.unitPrice)}`);
        contentChanged = true;
        plans.push({ line, old: null, reset: true });
        continue;
      }
      const sameQty = old.requestedQty.equals(line.requestedQty);
      const rate = !old.unitPrice.equals(line.unitPrice) ? `rate ${formatInr(old.unitPrice)} → ${formatInr(line.unitPrice)}` : '';
      if (sameQty && !old.isDiscrepancy && old.reservedQty.equals(old.requestedQty)) {
        if (rate) changes.push(`${line.itemName}: ${rate}`);
        plans.push({ line, old, reset: false });
        continue;
      }
      changes.push(
        `${line.itemName}: ${sameQty ? `${qtyText(old.requestedQty, line.uom)} to re-pick` : `${Number(old.requestedQty)} → ${qtyText(line.requestedQty, line.uom)}`}${rate ? `, ${rate}` : ''}`,
      );
      contentChanged = true;
      plans.push({ line, old, reset: true });
    }
    for (const gone of pool) {
      changes.push(`${gone.itemName}: removed ${qtyText(gone.requestedQty, gone.uom)}`);
      contentChanged = true;
    }
    return { plans, removed: pool, changes, contentChanged };
  }

  /**
   * Where an edited order goes next: a price or credit hold if it needs one, the godown for lines still to pick, otherwise
   * back onto its truck for security's re-check, or into dispatch staging. An open recheck covers every line, edited ones included.
   */
  private routeAfterEdit(
    order: OrderWithItems,
    r: { priceHeld: boolean; creditHold: boolean; toPick: number; kept: number; contentChanged: boolean; check: PriceCheck; credit: CreditDecision; trip: string | null },
  ): { status: OrderStatus; note: string | null } {
    const prev = order.status;
    if (r.priceHeld) return { status: OrderStatus.PRICE_HOLD, note: this.priceHoldNote(r.check) };
    if (r.creditHold) return { status: OrderStatus.CREDIT_HOLD, note: act('SUBMITTED', creditBlockedDetail(r.credit.reasons)) };
    if (prev === OrderStatus.RECHECK) return { status: OrderStatus.RECHECK, note: null };
    if (r.toPick > 0) {
      return {
        status: OrderStatus.PENDING_INVENTORY,
        note: act(
          'SUBMITTED',
          `Submitted to inventory; ${countOf(r.toPick, 'line')} to pick${r.kept ? `, ${r.kept} kept as verified` : ''}${order.deliveryTripId ? `; stays on ${r.trip} for the security re-check` : ''}${creditWarning(r.credit)}`,
        ),
      };
    }
    if (order.deliveryTripId) {
      const stay = !r.contentChanged && (prev === OrderStatus.LOADING || prev === OrderStatus.LOAD_CHECKED);
      return stay
        ? { status: prev, note: null }
        : { status: OrderStatus.LOADING, note: act('LOAD_RECHECK', `Load changed on ${r.trip}; security must re-check this order before sign-off`) };
    }
    return { status: OrderStatus.VERIFIED, note: prev === OrderStatus.VERIFIED ? null : act('RESTAGED', 'Every line is verified; back in dispatch staging') };
  }

  private adjustResponse(updated: OrderWithItems, credit: CreditDecision) {
    return {
      id: updated.id,
      orderNo: updated.orderNo,
      status: updated.status,
      subtotal: toNumber(updated.subtotal),
      cgstAmount: toNumber(updated.cgstAmount),
      sgstAmount: toNumber(updated.sgstAmount),
      igstAmount: toNumber(updated.igstAmount),
      discountAmount: toNumber(updated.discountAmount),
      discountReason: updated.discountReason,
      discountNote: updated.discountNote,
      roundOff: toNumber(updated.roundOff),
      grandTotal: toNumber(updated.grandTotal),
      priceHoldReasons: updated.priceHoldReasons,
      creditStatus: updated.creditStatus,
      creditReasons: updated.creditReasons ?? [],
      creditCheck: credit.check,
      items: toOrderView(updated).items,
      message: this.adjustMessage(updated.status),
    };
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  async listOrders(companyId: string, query: ListOrdersQueryDto) {
    const where: Prisma.SalesOrderWhereInput = { companyId };
    if (query.status?.length) where.status = { in: query.status };
    if (query.customerId) where.customerId = query.customerId;
    if (query.priority) where.priority = query.priority;
    if (query.channel) where.channel = query.channel;
    if (query.tripId) where.deliveryTripId = query.tripId;
    if (query.paymentMode) where.paymentMode = query.paymentMode;
    if (query.deliveryRequired !== undefined) where.deliveryRequired = query.deliveryRequired;
    const createdAt = dateRange(query.from, query.to);
    if (createdAt) where.createdAt = createdAt;
    const invoicedAt = dateRange(query.invoiceFrom, query.invoiceTo);
    if (invoicedAt) where.invoicedAt = invoicedAt;
    // Sorted by deliveredAt, the list is the delivered orders, so the keyset has no block of nulls to walk and the
    // (companyId, deliveredAt, id) index gives the order both ways. Prisma cannot declare a NULLS LAST index (AGENT.md §3.3)
    const byDelivery = query.sortBy === 'deliveredAt';
    const deliveredAt = dateRange(query.deliveredFrom, query.deliveredTo) ?? (byDelivery ? { not: null } : undefined);
    if (deliveredAt) where.deliveredAt = deliveredAt;
    const or = searchAcross(query.search, ['orderNo', 'invoiceNo', 'customerName']);
    if (or) where.OR = or;
    // Each of these is an OR of its own, so they sit under AND beside the search
    const and: Prisma.SalesOrderWhereInput[] = [];
    if (query.driverId) and.push(driverWhere(query.driverId));
    if (query.checkedBy) and.push(checkedByWhere(query.checkedBy));
    if (query.late !== undefined) and.push(deliveredLateWhere(query.late, query.deliveredFrom, query.deliveredTo));
    if (and.length) where.AND = and;

    // page or cursor over the same order; invoicedAt is null until the order is billed (AGENT.md §3.3)
    const { rows, pagination, nextCursor } = await pageOrCursor(
      query,
      { sortBy: query.sortBy, sortOrder: query.sortOrder, nullable: query.sortBy === 'invoicedAt', date: query.sortBy !== 'orderNo' },
      where,
      (args) => this.prisma.salesOrder.findMany({ ...args, include: { _count: { select: { items: true } } } }),
      (w) => this.prisma.salesOrder.count({ where: w }),
    );

    const staffIds = rows.flatMap((o) => [o.inventoryCheckerId, o.tripDriverId, o.deliveredByDriverId]).filter((id): id is string => !!id);
    const names = await this.listStaffNames([...new Set(staffIds)]);
    const items = rows.map((o) => ({
      ...toOrderSummary(o),
      inventoryChecker: staffRef(o.inventoryCheckerId, names),
      tripDriver: staffRef(o.tripDriverId, names),
      deliveredByDriver: staffRef(o.deliveredByDriverId, names),
    }));
    return { items, pagination, nextCursor };
  }

  /**
   * The names on a page of the order list, in one read. The list never fails for them: when the staff directory cannot be
   * read, the rows keep their ids and the names are null.
   */
  private async listStaffNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    try {
      return await this.staffReader.namesOf(ids);
    } catch {
      this.logger.warn('Staff names could not be read for the order list; the rows carry the ids only');
      return new Map();
    }
  }

  async getOrder(companyId: string, id: string) {
    const order = await this.findOrThrow(companyId, id);
    const [{ ewayThreshold }, receipts] = await Promise.all([this.settings.getSettings(companyId), this.customerReader.receiptsOfOrder(companyId, id)]);
    return {
      ...toOrderView(order),
      receipts,
      ewayBillRequired: order.deliveryRequired && order.grandTotal.gt(ewayThreshold),
    };
  }

  async getAudit(companyId: string, id: string, query: ListOrderAuditQueryDto) {
    await this.assertExists(companyId, id);
    const where: Prisma.OrderAuditLogWhereInput = { orderId: id };
    if (query.actorId) where.actorId = query.actorId;
    if (query.toStatus?.length) where.toStatus = { in: query.toStatus };
    const timestamp = dateRange(query.from, query.to);
    if (timestamp) where.timestamp = timestamp;
    const [logs, total] = await Promise.all([
      this.prisma.orderAuditLog.findMany({
        where,
        skip: query.skip,
        take: query.limit,
        orderBy: orderByStable(query.sortBy, query.sortOrder),
      }),
      this.prisma.orderAuditLog.count({ where }),
    ]);
    const names = await this.staffReader.namesOf([...new Set(logs.map((l) => l.actorId))]);

    const items = logs.map((l) => {
      const name = names.get(l.actorId);
      return {
        id: l.id,
        fromStatus: l.fromStatus,
        toStatus: l.toStatus,
        actorId: l.actorId,
        actorRole: l.actorRole,
        user: name ? { id: l.actorId, fullName: name } : null,
        timestamp: l.timestamp.toISOString(),
        note: l.note,
        ...auditAction(l),
      };
    });
    return buildPaginatedResponse(items, total, query.page, query.limit);
  }

  /**
   * Live, as the demo's: cash and credit figures are on the never-cache list (AGENT.md 3.10), and receipts and trips
   * change them without this service knowing, so a cached copy would be wrong for its whole lifetime.
   */
  async getOverview(companyId: string) {
    const today = businessDate();
    const { start, end } = businessDayRange(today);
    // A sibling's view that cannot be read is a 503, not a zero: a false figure on the desk is worse than none
    const [byStatus, deliveredToday, todayValue, invoicedToday, recentLogs, money, collected, trips] = await Promise.all([
      this.prisma.salesOrder.groupBy({ by: ['status'], where: { companyId }, _count: { _all: true } }),
      this.prisma.salesOrder.count({
        where: { companyId, status: OrderStatus.DELIVERED, deliveredAt: { gte: start, lt: end } },
      }),
      this.prisma.salesOrder.aggregate({
        where: {
          companyId,
          createdAt: { gte: start, lt: end },
          status: { notIn: [OrderStatus.DRAFT, OrderStatus.CANCELLED] },
        },
        _sum: { grandTotal: true },
        _count: { _all: true },
      }),
      this.prisma.salesOrder.aggregate({
        where: { companyId, invoicedAt: { gte: start, lt: end } },
        _sum: { grandTotal: true, creditAmount: true },
        _count: { _all: true },
      }),
      this.prisma.orderAuditLog.findMany({
        where: { order: { companyId } },
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
        take: OVERVIEW_RECENT_ENTRIES,
        include: { order: { select: { orderNo: true } } },
      }),
      this.customerReader.receivablesSummary(companyId),
      this.customerReader.collectionsBetween(companyId, start, end),
      this.logisticsReader.tripStatusCounts(companyId),
    ]);
    const staffNames = await this.staffReader.namesOf([...new Set(recentLogs.map((l) => l.actorId))]);

    const count = (...statuses: OrderStatus[]) =>
      byStatus.filter((g) => statuses.includes(g.status)).reduce((acc, g) => acc + g._count._all, 0);
    const tripCount = (...statuses: string[]) => statuses.reduce((acc, s) => acc + (trips.get(s) ?? 0), 0);

    return {
      date: today,
      draftCount: count(OrderStatus.DRAFT),
      creditHoldCount: count(OrderStatus.CREDIT_HOLD),
      priceHoldCount: count(OrderStatus.PRICE_HOLD),
      discrepancyCount: count(OrderStatus.DISCREPANCY_FLAGGED),
      pickingCount: count(OrderStatus.PENDING_INVENTORY, OrderStatus.RECHECK),
      stagingCount: count(OrderStatus.VERIFIED, OrderStatus.LOADING, OrderStatus.LOAD_CHECKED),
      outForDeliveryCount: count(OrderStatus.ASSIGNED_TO_VEHICLE, OrderStatus.OUT_FOR_DELIVERY),
      deliveredToday,
      todayOrderCount: todayValue._count._all,
      todayTotalValue: toNumber(todayValue._sum.grandTotal),
      byStatus: Object.fromEntries(byStatus.map((g) => [g.status, g._count._all])),
      salesToday: toNumber(invoicedToday._sum.grandTotal),
      invoicesToday: invoicedToday._count._all,
      creditToday: toNumber(invoicedToday._sum.creditAmount),
      collections: collected.byMode,
      collectedToday: collected.total,
      receivables: money.receivables,
      overdueAmount: money.overdueAmount,
      overdueCustomers: money.overdueCustomers,
      tripsOnRoad: tripCount('OUT_FOR_DELIVERY'),
      tripsStaged: tripCount('STAGED'),
      tripsLoading: tripCount('LOADING', 'LOAD_CHECKED'),
      recent: recentLogs.map((l) => toRecentActivity(l, staffNames.get(l.actorId) ?? null)),
    };
  }

  // ---------------------------------------------------------------------------
  // Shared helpers (also used by the workflow and counter services)
  // ---------------------------------------------------------------------------

  // Another company's order does not exist here: the same 404 as an unknown id
  async findOrThrow(companyId: string, id: string): Promise<OrderWithItems> {
    const order = await this.prisma.salesOrder.findFirst({ where: { id, companyId }, include: { items: true } });
    if (!order) {
      throw new NotFoundException({ error: ERROR_CODES.ORDER_NOT_FOUND, message: `Order ${id} does not exist` });
    }
    return order;
  }

  /** Refuses any change once the order is invoiced: released on a trip (or started), paid at the counter, or cancelled. */
  assertBeforeRelease(order: OrderWithItems, action: string) {
    if (isEditable(order)) return;
    const details = { orderId: order.id, invoiceNo: order.invoiceNo, status: order.status };
    if (isReloading(order) || order.status === OrderStatus.RETURNED_TO_DEPOT) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_ALREADY_INVOICED,
        message: `${order.orderNo} is already invoiced as ${order.invoiceNo} (returned to the depot); it can no longer be ${action}. Take it off the truck instead if it should not go.`,
        details,
      });
    }
    const where =
      order.status === OrderStatus.COMPLETED_COUNTER
        ? `was completed at the counter as ${order.invoiceNo}`
        : order.status === OrderStatus.CANCELLED
          ? 'is cancelled'
          : order.deliveryTripId
            ? `was released on ${order.tripNumber ?? order.deliveryTripId} as ${order.invoiceNo}${
                order.status === OrderStatus.ASSIGNED_TO_VEHICLE ? '' : order.status === OrderStatus.DELIVERED ? ' and delivered' : ' and the trip has started'
              }`
            : `is ${order.status}`;
    throw new ConflictException({
      error: order.invoiceNo ? ERROR_CODES.ORDER_ALREADY_INVOICED : ERROR_CODES.ORDER_INVALID_STATE,
      message: `${order.orderNo} ${where}; it can no longer be ${action}.`,
      details,
    });
  }

  /**
   * The two-stage credit check on an order's total, with what it records on the order. Only a credit order can be
   * blocked. Reads this company's rules fresh on every check (AGENT.md 3.10), so call it before a transaction opens.
   */
  async runCredit(
    customer: CustomerCreditSnapshot,
    grandTotal: Prisma.Decimal,
    paymentMode: string,
    override: { creditOverrideApproved: boolean; creditApprovedAmount: Prisma.Decimal | null },
  ): Promise<CreditDecision> {
    const check = creditCheckFor(customer, await this.settings.getSettings(customer.companyId), grandTotal, paymentMode, override);
    const creditStatus = !check.applies
      ? CreditStatus.APPROVED
      : check.overrideRequired
        ? CreditStatus.BLOCKED
        : check.stage === 'BLOCK'
          ? CreditStatus.OVERRIDDEN
          : check.stage === 'WARN'
            ? CreditStatus.WARNED
            : CreditStatus.APPROVED;
    return { check, creditStatus, reasons: check.reasons, hold: check.overrideRequired };
  }

  /**
   * A reason still to give refuses the order. Needed at submit and on every edit before release, never on a draft save.
   */
  assertPriceReasons(check: PriceCheck, orderNo?: string) {
    if (check.missing.length === 0) return;
    throw new BadRequestException({
      error: ERROR_CODES.PRICE_REASON,
      message: `${orderNo ? `${orderNo}: ` : ''}${check.missing.join('; ')}.`,
      details: { missing: check.missing },
    });
  }

  /** RATE_OVERRIDE once per order per detail (rate, price that applied, reason: never a cost), when submitted or edited. */
  async auditRateOverrides(
    tx: Prisma.TransactionClient,
    order: { id: string },
    status: OrderStatus,
    check: PriceCheck,
    priceLevel: string,
    actor: Actor,
    submitted: boolean,
  ) {
    if (!submitted) return;
    const details = rateOverrideDetails(check, priceLevel);
    if (details.length === 0) return;
    const logged = await tx.orderAuditLog.findMany({
      where: { orderId: order.id, note: { startsWith: RATE_OVERRIDE_NOTE } },
      select: { note: true },
    });
    const seen = new Set(logged.map((l) => l.note));
    for (const detail of details) {
      const note = `${RATE_OVERRIDE_NOTE}${detail}`;
      if (!seen.has(note)) await this.lifecycle.audit(tx, order.id, status, status, actor, note);
    }
  }

  priceHoldNote(check: PriceCheck): string {
    return act('PRICE_HOLD', `Held for supervisor price approval: ${check.holdReasons.join('; ')}`);
  }

  submittedAfterPriceNote(credit: CreditDecision, status: OrderStatus): string | null {
    if (status === OrderStatus.CREDIT_HOLD) return act('SUBMITTED', creditBlockedDetail(credit.reasons));
    if (status === OrderStatus.PENDING_INVENTORY) {
      return act('SUBMITTED', `Submitted to inventory after price approval; stock reserved${creditWarning(credit)}`);
    }
    return null;
  }

  /** The supervisor already approved at least this total on an override. */
  creditCovers(order: { creditApprovedAmount: Prisma.Decimal | null }, grandTotal: Prisma.Decimal): boolean {
    return !!order.creditApprovedAmount && grandTotal.lte(order.creditApprovedAmount);
  }

  totalsData(t: { subtotal: Prisma.Decimal; cgstAmount: Prisma.Decimal; sgstAmount: Prisma.Decimal; igstAmount: Prisma.Decimal; extraCharges: Prisma.Decimal; discountAmount: Prisma.Decimal; roundOff: Prisma.Decimal; grandTotal: Prisma.Decimal }) {
    return {
      subtotal: t.subtotal,
      cgstAmount: t.cgstAmount,
      sgstAmount: t.sgstAmount,
      igstAmount: t.igstAmount,
      extraCharges: t.extraCharges,
      discountAmount: t.discountAmount,
      roundOff: t.roundOff,
      grandTotal: t.grandTotal,
    };
  }

  itemData(l: PricedLine, reserve: boolean) {
    return {
      itemId: l.itemId,
      sku: l.sku,
      itemName: l.itemName,
      uom: l.uom,
      hsnCode: l.hsnCode,
      godownId: l.godownId,
      requestedQty: l.requestedQty,
      ...this.lineAmountsData(l),
      reservedQty: reserve ? l.requestedQty : ZERO,
    };
  }

  private lineAmountsData(l: PricedLine) {
    return {
      unitPrice: l.unitPrice,
      listPrice: l.listPrice,
      priceSource: l.priceSource,
      rateReason: l.rateReason,
      rateNote: l.rateNote,
      gstRate: l.gstRate,
      taxableAmount: l.taxableAmount,
      cgstAmount: l.cgstAmount,
      sgstAmount: l.sgstAmount,
      igstAmount: l.igstAmount,
      lineTotal: l.lineTotal,
    };
  }

  private resetVerificationData(l: PricedLine) {
    return {
      requestedQty: l.requestedQty,
      verifiedQty: null,
      isDiscrepancy: false,
      discrepancyReason: null,
      discrepancyNotes: null,
      loaded: false,
      batchId: null,
      reservedQty: l.requestedQty,
    };
  }

  /**
   * Opens a PENDING supervisor override request, withdrawing any stale pending request first.
   */
  async openCreditOverride(
    tx: Prisma.TransactionClient,
    order: { id: string; companyId: string; customerId: string; grandTotal: Prisma.Decimal },
    actor: Actor,
    reasons: string[],
    requestNote?: string | null,
    amount?: Prisma.Decimal,
  ) {
    await tx.creditOverride.updateMany({
      where: { orderId: order.id, status: 'PENDING' },
      data: { status: 'WITHDRAWN', decidedAt: new Date() },
    });
    await tx.creditOverride.create({
      data: {
        companyId: order.companyId,
        orderId: order.id,
        customerId: order.customerId,
        orderAmount: amount ?? order.grandTotal,
        reasons,
        requestNote: requestNote ?? null,
        requestedBy: actor.id,
      },
    });
  }

  /**
   * Emits the routing event for an order's new status: placed, credit_hold or price_hold, each with what the godown
   * needs to reserve (never a cost). On placed the card can be picked; on a hold the stock is reserved and the card
   * waits, hidden. An order coming back fully picked announces verified, which logistics needs for a stop waiting on it.
   */
  async publishRouting(tx: Prisma.TransactionClient, order: OrderWithItems, reasons: string[]) {
    // A recheck too: the godown keeps its recheck open and re-reserves the lines as they now stand
    if (order.status === OrderStatus.PENDING_INVENTORY || order.status === OrderStatus.RECHECK) {
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_PLACED, order.id, {
        ...reservationFields(order),
        status: order.status,
        grandTotal: toNumber(order.grandTotal),
      });
    } else if (order.status === OrderStatus.CREDIT_HOLD) {
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CREDIT_HOLD, order.id, {
        ...reservationFields(order),
        companyId: order.companyId,
        grandTotal: toNumber(order.grandTotal),
        reasons,
        creditRequestNote: order.creditRequestNote,
      });
    } else if (order.status === OrderStatus.PRICE_HOLD) {
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_PRICE_HOLD, order.id, {
        ...reservationFields(order),
        companyId: order.companyId,
        reasons: order.priceHoldReasons,
        status: order.status,
      });
    } else if (order.status === OrderStatus.VERIFIED || order.status === OrderStatus.LOADING) {
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_VERIFIED, order.id, {
        orderId: order.id,
        orderNo: order.orderNo,
        customerId: order.customerId,
        deliveryRequired: order.deliveryRequired,
        priority: order.priority,
        grandTotal: toNumber(order.grandTotal),
        verifiedBy: order.inventoryCheckerId,
      });
    }
  }

  private async assertExists(companyId: string, id: string) {
    const exists = await this.prisma.salesOrder.findFirst({ where: { id, companyId }, select: { id: true } });
    if (!exists) {
      throw new NotFoundException({ error: ERROR_CODES.ORDER_NOT_FOUND, message: `Order ${id} does not exist` });
    }
  }

  private statusMessage(status: OrderStatus): string {
    switch (status) {
      case OrderStatus.CREDIT_HOLD:
        return 'Order placed on credit hold pending supervisor override.';
      case OrderStatus.PRICE_HOLD:
        return 'Order saved; its prices need the supervisor’s approval first.';
      case OrderStatus.PENDING_INVENTORY:
        return 'Order sent to godown picking queue.';
      default:
        return 'Order saved as draft.';
    }
  }

  private adjustMessage(status: OrderStatus): string {
    switch (status) {
      case OrderStatus.CREDIT_HOLD:
        return 'Order adjusted but credit is blocked; sent for supervisor approval.';
      case OrderStatus.PRICE_HOLD:
        return 'Order adjusted; its prices need the supervisor’s approval first.';
      case OrderStatus.PENDING_INVENTORY:
        return 'Order adjusted; the changed lines are in the godown picking queue.';
      case OrderStatus.RECHECK:
        return 'Order adjusted; the godown recheck covers every line.';
      case OrderStatus.LOADING:
        return 'Order adjusted; security must re-check it on the truck.';
      case OrderStatus.LOAD_CHECKED:
        return 'Order adjusted; the load check still stands.';
      case OrderStatus.VERIFIED:
        return 'Order adjusted; it stays in dispatch staging.';
      case OrderStatus.DRAFT:
        return 'Draft adjusted.';
      default:
        return 'Order adjusted.';
    }
  }
}

import { BadRequestException, Injectable, Logger, NotFoundException, ConflictException, UnprocessableEntityException } from '@nestjs/common';
import { CreditStatus, DiscrepancyReason, OrderItem, OrderStatus, Prisma, RecordOrigin, SalesChannel } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService, CustomerCreditSnapshot } from '../../infrastructure/readers/customer-reader.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { LogisticsReaderService } from '../../infrastructure/readers/logistics-reader.service';
import { StaffReaderService } from '../../infrastructure/readers/staff-reader.service';
import { allowanceMayPass, CreditCheck, creditCheckFor, CreditCoverage, coveredAmount, NO_COVERAGE } from './credit-policy';
import { AllowanceClaim, CreditAllowanceService } from './credit-allowance.service';
import { assertCustomerActive, assertCustomerInBook, channelAuditNote, channelPriceLevel, deliveryOf, OrderChannel, resolveOrderChannel, placeOfSupplyOf, ShipToData, shipToChanged, shipToData, shipToInputOf, shipToNote, storedShipTo } from './channel-policy';
import { act, OrderLifecycleService, Actor } from './order-lifecycle.service';
import { OrderPricingService, PricedLine } from './order-pricing.service';
import { CreateOrderDto, AdjustOrderDto, ListOrderAuditQueryDto, ListOrdersQueryDto, UsePickedBatchDto } from './dto/order.dto';
import { boundedList, COUNT_CAP } from '../../common/dto/bounded-list';
import { dateRange, searchAcross } from '../../common/dto/list-query';
import { ERROR_CODES, KAFKA_EVENTS, seriesPrefixFor } from '../../common/constants/business.constants';
import { priceInr } from '../../common/utils/customer-price.util';
import { formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { addDays, businessToday, formatBusinessDate, startOfBusinessDay, toDbDate } from '../../common/utils/date.util';
import { auditAction, CLEAR_DISCREPANCY, isEditable, isInvoicedUnreleased, isReloading, OrderWithItems, reservationFields, staffRef, toOrderSummary, toOrderView, toRecentActivity } from './order-view.mapper';
import { checkedByWhere, deliveredLateWhere, driverWhere } from './order-list-filters';
import { orderListPlan } from './order-list-plan';
import { approvalCovers, NO_DISCOUNT, PriceApproval, PriceCheck, rateOverrideDetails, resolveDiscount } from './price-check';
import { DUPLICATE_SCAN_LIMIT, DUPLICATE_WINDOW_MS, duplicateWarnings, OrderWarning } from './duplicate-check';
import { countOf } from '../../common/utils/plural.util';
import { invoiceText } from '../../common/utils/invoice-number.util';

const RATE_OVERRIDE_NOTE = 'RATE_OVERRIDE: ';
const OVERVIEW_RECENT_ENTRIES = 8;
const OVERVIEW_SCANNED = 500; // Newest audit entries of both books, among which the overview's are found

export interface CreditDecision {
  check: CreditCheck | null;
  creditStatus: CreditStatus | null;
  reasons: string[];
  hold: boolean;
  /**
   * On a hold the supervisor's allowance may pass (over the limit or overdue past grace, with a credit facility): the part of
   * the bill's credit not already approved, which the allowance must cover. Taken inside the status transaction
   * (passUnderAllowance); null on any other decision.
   */
  allowance: Prisma.Decimal | null;
}

const NO_CREDIT_DECISION: CreditDecision = { check: null, creditStatus: null, reasons: [], hold: false, allowance: null };

/** What a credit decision made before the transaction became inside it, and the allowance use that made it, if any. */
export interface SettledCredit {
  credit: CreditDecision;
  claim: AllowanceClaim | null;
}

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
    private readonly allowances: CreditAllowanceService,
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
    const today = businessToday();
    const date = wantedBy ?? addDays(today, deliveryRequired ? 1 : 0);
    if (date < today) {
      throw new BadRequestException({ error: ERROR_CODES.PAST_DATE, message: 'Wanted-by date cannot be in the past.' });
    }
    return toDbDate(date);
  }

  private async placeOrder(actor: Actor, companyId: string, dto: CreateOrderDto) {
    // One read of the customer contract view serves pricing (state code), channel and the credit gate
    const customer = await this.customerReader.getCreditSnapshot(dto.customerId);
    assertCustomerInBook(customer, companyId);
    assertCustomerActive(customer);
    const channel = resolveOrderChannel(customer, dto.channel, dto.channelReason);
    const seriesPrefix = seriesPrefixFor(companyId, channel.channel);
    const wantedBy = this.wantedByOf(dto.wantedBy, dto.deliveryRequired);
    const { companyStateCode, settingsVersion } = await this.settings.getSettings(companyId);
    const shipTo = shipToData(dto.shipTo, dto.thirdPartyDelivery);
    const stateCode = placeOfSupplyOf(customer, deliveryOf(shipTo));
    const isInterState = stateCode !== companyStateCode;

    await this.pricing.assertLevel(companyId, dto.priceLevel);
    const priceLevel = dto.priceLevel ?? channelPriceLevel(customer, channel.channel);
    const discount = resolveDiscount(NO_DISCOUNT, dto);
    const { lines, totals, check } = await this.pricing.priceOrder(
      { companyId, customerId: dto.customerId, priceLevel, isInterState, discount, minShelfLifeDays: customer.minShelfLifeDays },
      dto.items,
    );
    if (dto.submitToInventory) {
      this.assertPriceReasons(check);
      await this.pricing.assertStock(lines.map((l) => ({ ...l, qty: l.requestedQty })));
    }

    // Prices come first: credit is checked once they are approved. The godown reserves meanwhile, and nobody picks yet
    const priceHeld = dto.submitToInventory && !approvalCovers(null, check);
    const decided = dto.submitToInventory && !priceHeld ? await this.runCredit(customer, totals.grandTotal, dto.paymentMode, NO_COVERAGE) : NO_CREDIT_DECISION;

    const { order, credit } = await this.prisma.$transaction(async (tx) => {
      // A new order: nothing to lock before the allowance
      const { credit, claim } = await this.passUnderAllowance(tx, decided, customer, null);
      const status: OrderStatus = !dto.submitToInventory
        ? OrderStatus.DRAFT
        : priceHeld
          ? OrderStatus.PRICE_HOLD
          : credit.hold
            ? OrderStatus.CREDIT_HOLD
            : OrderStatus.PENDING_INVENTORY;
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
          customerType: customer.customerType,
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
          ...shipTo,
          // The settings version the order was priced under (0.2.0 D2-47, for audit)
          settingsVersion,
          ...this.totalsData(totals),
          discountReason: discount.reason,
          discountNote: discount.note,
          priceHoldReasons: priceHeld ? check.holdReasons : [],
          minShelfLifeDays: customer.minShelfLifeDays,
          paymentMode: dto.paymentMode,
          creditStatus: credit.creditStatus,
          creditReasons: credit.reasons,
          creditRequestNote: dto.creditRequestNote?.trim() || null,
          ...this.allowanceData(claim, NO_COVERAGE),
          sourceDocumentId: dto.sourceDocumentId ?? null,
          items: { create: lines.map((l) => this.itemData(l, dto.submitToInventory)) },
        },
        include: { items: true },
      });

      const none = OrderStatus.DRAFT;
      if (discount.change) await this.lifecycle.audit(tx, created.id, none, none, actor, act('DISCOUNT_SET', `${orderNo}: ${discount.change}`));
      if (channel.reason) await this.lifecycle.audit(tx, created.id, none, none, actor, channelAuditNote(customer, channel, seriesPrefix, orderNo));
      if (shipTo.shipToName) await this.lifecycle.audit(tx, created.id, none, none, actor, act('SHIP_TO_SET', `${orderNo}: ${shipToNote(shipTo)}`));
      await this.auditRateOverrides(tx, created, none, check, priceLevel, actor, dto.submitToInventory);
      await this.lifecycle.audit(tx, created.id, none, status, actor, this.intakeNote(status, check, credit));
      if (claim) await this.allowances.record(tx, claim, created, status, actor);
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
      return { order: created, credit };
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
    this.assertFreeDraft(order, 'edit');
    const customer = await this.customerReader.getCreditSnapshot(dto.customerId);
    assertCustomerInBook(customer, companyId);
    // A draft kept for its own customer is an order already placed; moving it to a deactivated customer is not
    if (dto.customerId !== order.customerId) assertCustomerActive(customer);
    const channel = resolveOrderChannel(customer, dto.channel, dto.channelReason);
    const { companyStateCode, settingsVersion } = await this.settings.getSettings(companyId);
    // The whole form: no Ship to on it means none
    const shipTo = shipToData(dto.shipTo, dto.thirdPartyDelivery);
    const stateCode = placeOfSupplyOf(customer, deliveryOf(shipTo));
    await this.pricing.assertLevel(companyId, dto.priceLevel, order.priceLevel);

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
        customerType: customer.customerType,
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
        ...shipTo,
        settingsVersion,
      },
      shipTo,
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
      // The Ship to the save writes (its columns are in header too), for the audit trail; absent, it stays as it is
      shipTo?: ShipToData;
    },
  ) {
    this.assertNotBeingSold(order);
    const discount = input.discount
      ? resolveDiscount({ amount: order.discountAmount, reason: order.discountReason, note: order.discountNote }, input.discount)
      : { amount: order.discountAmount, reason: order.discountReason, note: order.discountNote, change: null };
    const customerId = input.header.customerId ?? order.customerId;
    // The customer's minimum shelf life is read at submit (A7); a draft only saved keeps what it had
    const customer = input.customer ?? (input.submit ? await this.customerReader.getCreditSnapshot(customerId) : null);
    const minShelfLifeDays = customer?.minShelfLifeDays ?? order.minShelfLifeDays;
    const { lines, totals, check } = await this.pricing.priceOrder(
      {
        companyId: order.companyId,
        customerId,
        priceLevel: input.priceLevel,
        isInterState: input.header.isInterState ?? order.isInterState,
        extraCharges: order.extraCharges,
        discount,
        minShelfLifeDays,
        // A draft returned by a refused reservation may still hold stock: it counts as free again for this order
        orderId: order.id,
      },
      input.items,
    );

    // What was approved for one customer, by the override or under the allowance, covers nothing for another
    const sameCustomer = customerId === order.customerId;
    const coverage: CreditCoverage = sameCustomer ? order : NO_COVERAGE;
    let priceHeld = false;
    let decided = NO_CREDIT_DECISION;
    if (input.submit) {
      this.assertPriceReasons(check, order.orderNo);
      await this.pricing.assertStock(lines.map((l) => ({ ...l, qty: l.requestedQty })));
      if (!approvalCovers(order.priceApproval as PriceApproval | null, check)) {
        priceHeld = true;
      } else {
        decided = await this.runCredit(customer!, totals.grandTotal, input.paymentMode ?? 'CREDIT', coverage);
      }
    }
    const requestNote = input.creditRequestNote?.trim() || order.creditRequestNote;
    const channelChanged = !!input.channel && (input.channel.channel !== order.channel || input.channel.reason !== order.channelReason);

    const { updated, credit } = await this.prisma.$transaction(async (tx) => {
      // The draft as it was read (0.2.0 F20): another save, or a sale, since then refuses this one, never overwritten by it
      await this.lockFreeDraft(tx, order, order.updatedAt, 'edit');
      const { credit, claim } = await this.passUnderAllowance(tx, decided, { companyId: order.companyId, customerId }, order);
      const status: OrderStatus = !input.submit
        ? OrderStatus.DRAFT
        : priceHeld
          ? OrderStatus.PRICE_HOLD
          : credit.hold
            ? OrderStatus.CREDIT_HOLD
            : OrderStatus.PENDING_INVENTORY;
      await tx.orderItem.deleteMany({ where: { orderId: order.id } });
      await tx.orderItem.createMany({ data: lines.map((l) => ({ orderId: order.id, ...this.itemData(l, input.submit) })) });
      await this.lifecycle.transition(tx, order, status, actor, null, {
        ...input.header,
        ...this.totalsData(totals),
        discountReason: discount.reason,
        discountNote: discount.note,
        priceLevel: input.priceLevel,
        priceHoldReasons: status === OrderStatus.PRICE_HOLD ? check.holdReasons : [],
        minShelfLifeDays,
        creditStatus: credit.creditStatus,
        creditReasons: credit.reasons,
        creditRequestNote: requestNote,
        ...(claim ? this.allowanceData(claim, coverage) : sameCustomer ? {} : { creditAllowanceId: null, creditAllowanceAmount: ZERO }),
        ...(input.submit ? { discrepancyNote: null, discrepancyFlaggedAt: null } : {}),
      });

      const draft = OrderStatus.DRAFT;
      if (input.adjusted) {
        await this.lifecycle.audit(tx, order.id, draft, draft, actor, act('ADJUSTED', `Lines adjusted; new total ${formatInr(totals.grandTotal)}`));
      }
      if (discount.change) await this.lifecycle.audit(tx, order.id, draft, draft, actor, act('DISCOUNT_SET', `${order.orderNo}: ${discount.change}`));
      if (input.shipTo && shipToChanged(storedShipTo(order), input.shipTo)) {
        await this.lifecycle.audit(tx, order.id, draft, draft, actor, act('SHIP_TO_SET', `${order.orderNo}: ${shipToNote(input.shipTo)}`));
      }
      if (channelChanged && input.channel?.reason && input.customer) {
        const prefix = seriesPrefixFor(order.companyId, input.channel.channel);
        await this.lifecycle.audit(tx, order.id, draft, draft, actor, channelAuditNote(input.customer, input.channel, prefix, order.orderNo));
      }
      await this.auditRateOverrides(tx, order, draft, check, input.priceLevel, actor, input.submit);
      if (status !== draft || !input.adjusted) {
        await this.lifecycle.audit(tx, order.id, draft, status, actor, this.intakeNote(status, check, credit));
      }
      if (claim) await this.allowances.record(tx, claim, { id: order.id, customerName: input.customer?.name ?? order.customerName }, status, actor);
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
      return { updated: row, credit };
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
    await this.pricing.assertLevel(companyId, dto.priceLevel, order.priceLevel);
    const place = await this.editedShipTo(order, dto);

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
        header: place ? { ...place.shipTo, placeOfSupply: place.placeOfSupply, isInterState: place.isInterState } : {},
        shipTo: place?.shipTo,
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
        // A Ship to of another state moves the place of supply, so the tax is split again on it (0.2.0 D2-52)
        isInterState: place?.isInterState ?? order.isInterState,
        extraCharges: order.extraCharges,
        discount,
        // The minimum it was submitted with (A7), and its own reservation counted as free again
        minShelfLifeDays: order.minShelfLifeDays,
        orderId: order.id,
      },
      dto.adjustedItems,
    );

    const { plans, removed, changes, contentChanged } = this.planLineEdits(order, lines, check);
    if (dto.priceLevel && dto.priceLevel !== order.priceLevel) changes.unshift(`price level ${order.priceLevel} → ${dto.priceLevel}`);
    if (discount.change) changes.push(discount.change);
    if (place?.changed) {
      changes.push(shipToNote(place.shipTo));
      if (place.placeOfSupply !== order.placeOfSupply) changes.push(`place of supply ${order.placeOfSupply} → ${place.placeOfSupply}`);
    }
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
    // An edit that raises an approved bill counts only the increase against the allowance (runCredit), held again or not
    const decided: CreditDecision = checkCredit
      ? await this.runCredit(await this.customerReader.getCreditSnapshot(order.customerId), totals.grandTotal, order.paymentMode ?? 'CREDIT', order)
      : { check: null, creditStatus: order.creditStatus, reasons: (order.creditReasons as string[]) ?? [], hold: false, allowance: null };

    const trip = order.tripNumber ?? order.deliveryTripId;
    const toPick = plans.filter((p) => !p.old || p.reset || p.old.verifiedQty === null).length;
    const kept = plans.length - toPick;
    const tripRef = order.deliveryTripId;

    const { updated, credit } = await this.prisma.$transaction(async (tx) => {
      // The order as it was read (0.2.0 F20): another edit, or any change since, refuses this one, never overwritten by it
      await this.lockAsRead(tx, order);
      const { credit, claim } = await this.passUnderAllowance(tx, decided, order, order);
      const route = this.routeAfterEdit(order, { priceHeld, creditHold: credit.hold, toPick, kept, contentChanged, check, credit, trip });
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
        ...(place ? { ...place.shipTo, placeOfSupply: place.placeOfSupply, isInterState: place.isInterState } : {}),
        discountReason: discount.reason,
        discountNote: discount.note,
        priceLevel,
        // Kept after an approval or a rejection so they can be read; cleared by the edit that clears the hold
        priceHoldReasons: priceHeld ? check.holdReasons : prev === OrderStatus.PRICE_HOLD ? [] : order.priceHoldReasons,
        creditStatus: credit.creditStatus,
        creditReasons: credit.reasons,
        creditRequestNote: dto.creditRequestNote?.trim() || order.creditRequestNote,
        ...this.allowanceData(claim, order),
      });
      if (claim) await this.allowances.record(tx, claim, order, route.status, actor);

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
      return { updated: row, credit };
    });

    return this.adjustResponse(updated, credit);
  }

  /**
   * An edit's Ship to (0.2.0 D2-52), before invoicing: null when the edit leaves it alone. shipTo absent keeps the stored one, null
   * clears it, an object replaces it; thirdPartyDelivery absent keeps the tick (false once the Ship to is cleared). The place of
   * supply is decided again by placeOfSupplyOf, read before any transaction: the customer's state from its view, the company's
   * from the settings.
   */
  private async editedShipTo(order: OrderWithItems, dto: AdjustOrderDto) {
    if (dto.shipTo === undefined && dto.thirdPartyDelivery === undefined) return null;
    const stored = storedShipTo(order);
    const input = dto.shipTo === undefined ? shipToInputOf(stored) : dto.shipTo;
    const third = dto.thirdPartyDelivery ?? (dto.shipTo === null ? false : stored.thirdPartyDelivery);
    const shipTo = shipToData(input, third);
    const [customer, { companyStateCode }] = await Promise.all([this.customerReader.getCreditSnapshot(order.customerId), this.settings.getSettings(order.companyId)]);
    const placeOfSupply = placeOfSupplyOf(customer, deliveryOf(shipTo));
    return { shipTo, placeOfSupply, isInterState: placeOfSupply !== companyStateCode, changed: shipToChanged(stored, shipTo) };
  }

  /**
   * The discrepancy queue's "Use batch X" (release 0.1.0 A7, D-B6): the godown picked another batch than the card's, and billing
   * takes it. The line's choice becomes that batch and the order goes back to the godown, through the same edit as PUT
   * /orders/:id/adjust (so it re-prices, re-checks credit and re-routes). An expired batch is refused; one with fewer days left
   * than the customer's minimum needs the reason and holds the order for the supervisor's price approval.
   */
  async usePickedBatch(actor: Actor, token: string, companyId: string, orderId: string, lineId: string, dto: UsePickedBatchDto) {
    const order = await this.findOrThrow(companyId, orderId);
    const line = this.wrongBatchLine(order, lineId);
    const picked = line.pickedBatchId!;
    const fact = await this.pricing.batchFact(companyId, line, picked);
    const label = fact.label ?? line.pickedBatchNumber ?? picked;
    if (!fact.found) {
      throw new ConflictException({
        error: ERROR_CODES.CHOSEN_BATCH_GONE,
        message: `${line.itemName}: batch ${label}, which the godown picked, is not stock of this item at this godown any more. Pick the batch again instead.`,
        details: { orderItemId: line.id, batchId: picked },
      });
    }
    if (fact.daysLeft! <= 0) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.BATCH_EXPIRED,
        message: `${line.itemName}: batch ${label} expired on ${formatBusinessDate(fact.expiryDate!)}; expired stock cannot be sold. Ask the godown to pick the right batch again.`,
        details: { orderItemId: line.id, batchId: picked, expiryDate: fact.expiryDate },
      });
    }
    const short = order.minShelfLifeDays > 0 && fact.daysLeft! < order.minShelfLifeDays;
    const shelfNote = dto.shelfNote?.trim() || null;
    if (short && (shelfNote ?? '').length < 3) {
      throw new BadRequestException({
        error: ERROR_CODES.SHELF_NOTE_REQUIRED,
        message: `${line.itemName}: batch ${label} has ${countOf(fact.daysLeft!, 'day')} left, under ${order.customerName}'s minimum of ${countOf(order.minShelfLifeDays, 'day')}. Give the reason to sell it anyway (at least 3 characters); the supervisor then approves it.`,
        details: { orderItemId: line.id, batchId: picked, daysLeft: fact.daysLeft, minShelfLifeDays: order.minShelfLifeDays },
      });
    }
    return this.adjustOrder(actor, token, companyId, orderId, this.resubmitLines(order, line.id, { chosenBatchId: picked, shelfNote: short ? shelfNote : null }));
  }

  /**
   * The discrepancy queue's "Pick batch Y again" (A7): the line keeps its choice (or earliest expiry) and goes back to the godown
   * to be picked again, through the same edit as PUT /orders/:id/adjust.
   */
  async pickAgain(actor: Actor, token: string, companyId: string, orderId: string, lineId: string) {
    const order = await this.findOrThrow(companyId, orderId);
    const line = this.wrongBatchLine(order, lineId);
    return this.adjustOrder(actor, token, companyId, orderId, this.resubmitLines(order, line.id, {}));
  }

  /** The order's line flagged WRONG_BATCH by the godown, while the order waits on billing's decision. */
  private wrongBatchLine(order: OrderWithItems, lineId: string): OrderItem {
    if (order.status !== OrderStatus.DISCREPANCY_FLAGGED) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `${order.orderNo} is ${order.status}; a wrong batch is resolved while the order is DISCREPANCY_FLAGGED.`,
        details: { orderId: order.id, status: order.status },
      });
    }
    const line = order.items.find((i) => i.id === lineId);
    if (!line) {
      throw new NotFoundException({ error: ERROR_CODES.LINE_NOT_FOUND, message: `${order.orderNo} has no line ${lineId}.`, details: { orderId: order.id, lineId } });
    }
    if (!line.isDiscrepancy || line.discrepancyReason !== DiscrepancyReason.WRONG_BATCH || !line.pickedBatchId) {
      throw new ConflictException({
        error: ERROR_CODES.NOT_WRONG_BATCH,
        message: `${line.itemName} on ${order.orderNo} is not flagged as a wrong batch. Edit the order to resolve its discrepancy.`,
        details: { orderItemId: line.id, discrepancyReason: line.discrepancyReason },
      });
    }
    return line;
  }

  /** The order's lines as they stand, as an edit resubmits them, with one line's batch choice changed. */
  private resubmitLines(order: OrderWithItems, lineId: string, change: { chosenBatchId?: string | null; shelfNote?: string | null }): AdjustOrderDto {
    return {
      resubmitToInventory: true,
      adjustedItems: order.items.map((i) => ({
        lineId: i.id,
        itemId: i.itemId,
        godownId: i.godownId,
        quantity: Number(i.requestedQty),
        unitPrice: Number(i.unitPrice),
        rateReason: i.rateReason,
        rateNote: i.rateNote,
        chosenBatchId: i.chosenBatchId,
        shelfNote: i.shelfNote,
        ...(i.id === lineId ? change : {}),
      })),
    };
  }

  /**
   * Matches the edited lines to the order's, as billing's screen sends them: by line id, else by item, godown and quantity. A
   * changed batch choice re-picks the line (A7), as a changed quantity does; a changed shelf note alone is only saved.
   */
  private planLineEdits(order: OrderWithItems, lines: PricedLine[], check: PriceCheck) {
    const pool = [...order.items];
    const plans: LinePlan[] = [];
    const changes: string[] = [];
    let contentChanged = false;

    for (const [index, line] of lines.entries()) {
      const same = (l: OrderItem) => l.itemId === line.itemId && l.godownId === line.godownId;
      let i = line.lineId ? pool.findIndex((l) => l.id === line.lineId && same(l)) : -1;
      if (i < 0) i = pool.findIndex((l) => same(l) && l.requestedQty.equals(line.requestedQty));
      if (i < 0 && !line.lineId) i = pool.findIndex(same);
      const old = i >= 0 ? pool.splice(i, 1)[0] : null;

      if (!old) {
        changes.push(`${line.itemName}: added ${qtyText(line.requestedQty, line.uom)} @ ${priceInr(line.unitPrice)}`);
        contentChanged = true;
        plans.push({ line, old: null, reset: true });
        continue;
      }
      const sameQty = old.requestedQty.equals(line.requestedQty);
      const sameBatch = (old.chosenBatchId ?? null) === line.chosenBatchId;
      const rate = !old.unitPrice.equals(line.unitPrice) ? `rate ${priceInr(old.unitPrice)} → ${priceInr(line.unitPrice)}` : '';
      const batch = sameBatch ? '' : line.chosenBatchId ? `batch ${check.lines[index]?.chosenBatch?.label ?? line.chosenBatchId} chosen` : 'batch choice removed (earliest expiry)';
      const note = sameBatch && (old.shelfNote ?? null) !== line.shelfNote ? 'shelf note changed' : '';
      if (sameQty && sameBatch && !old.isDiscrepancy && old.reservedQty.equals(old.requestedQty)) {
        const kept = [rate, note].filter(Boolean).join(', ');
        if (kept) changes.push(`${line.itemName}: ${kept}`);
        plans.push({ line, old, reset: false });
        continue;
      }
      changes.push(
        `${line.itemName}: ${sameQty ? `${qtyText(old.requestedQty, line.uom)} to re-pick` : `${Number(old.requestedQty)} → ${qtyText(line.requestedQty, line.uom)}`}${batch ? `, ${batch}` : ''}${rate ? `, ${rate}` : ''}`,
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
      creditAllowanceId: updated.creditAllowanceId,
      creditAllowanceAmount: toNumber(updated.creditAllowanceAmount),
      items: toOrderView(updated).items,
      message: this.adjustMessage(updated.status),
    };
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  async listOrders(companyId: string, query: ListOrdersQueryDto) {
    const { sortBy, branches } = orderListPlan(query);
    const where: Prisma.SalesOrderWhereInput = { companyId };
    const statuses = [...new Set(query.status ?? [])];
    if (statuses.length) where.status = statuses.length === 1 ? statuses[0] : { in: statuses };
    if (query.customerId) where.customerId = query.customerId;
    if (query.priority) where.priority = query.priority;
    if (query.channel) where.channel = query.channel;
    if (query.tripId) where.deliveryTripId = query.tripId;
    if (query.paymentMode) where.paymentMode = query.paymentMode;
    if (query.deliveryRequired !== undefined) where.deliveryRequired = query.deliveryRequired;
    if (query.customerType) where.customerType = query.customerType;
    if (query.creditStatus) where.creditStatus = query.creditStatus;
    if (query.billingAgentId) where.billingAgentId = query.billingAgentId;
    if (query.tally) Object.assign(where, query.tally === 'IN_TALLY' ? { invoiceNo: { not: null }, tallyGone: null } : { tallyGone: query.tally });
    const createdAt = dateRange(query.from, query.to);
    if (createdAt) where.createdAt = createdAt;
    const invoicedAt = dateRange(query.invoiceFrom, query.invoiceTo);
    if (invoicedAt) where.invoicedAt = invoicedAt;
    // Sorted by deliveredAt, the list is the delivered orders, so the keyset has no block of nulls to walk and the
    // (companyId, deliveredAt, id) index gives the order both ways. Prisma cannot declare a NULLS LAST index (AGENT.md §3.3)
    const byDelivery = sortBy === 'deliveredAt';
    const deliveredAt = dateRange(query.deliveredFrom, query.deliveredTo) ?? (byDelivery ? { not: null } : undefined);
    if (deliveredAt) where.deliveredAt = deliveredAt;
    const or = searchAcross(query.search, ['orderNo', 'invoiceNo', 'customerName']);
    if (or) where.OR = or;
    // Each of these is an OR of its own, so they sit under AND beside the search
    const and: Prisma.SalesOrderWhereInput[] = [];
    const byChecker = query.checkedBy && sortBy === 'createdAt' ? query.checkedBy : null;
    if (query.checkedBy && !byChecker) and.push(checkedByWhere(query.checkedBy));
    if (query.checkedBy && query.driverId) and.push(driverWhere(query.driverId));
    if (query.late !== undefined) and.push(deliveredLateWhere(query.late));
    if (and.length) where.AND = and;
    // An issue in creation order is read on order_issues (listIssued); a checker's list, or another order, checks it on each order
    const byIssue = query.issue && sortBy === 'createdAt' && !byChecker ? query.issue : null;
    if (query.issue && !byIssue) where.discrepancyReasons = { has: query.issue };

    // page or cursor over the same order; invoicedAt is null until the order is billed, and never inside invoice dates (AGENT.md §3.3)
    const { rows, pagination, nextCursor } = byChecker ? await this.listChecked(companyId, byChecker, query, where) : byIssue ? await this.listIssued(companyId, byIssue, query, where) : await boundedList(
      query,
      { sortBy, sortOrder: query.sortOrder, nullable: sortBy === 'invoicedAt' && !invoicedAt, date: sortBy !== 'orderNo' },
      where,
      (args) => this.prisma.salesOrder.findMany(args),
      (args) => this.prisma.salesOrder.count(args),
      branches.length === 0 ? undefined : { each: branches, keys: (args) => this.prisma.salesOrder.findMany({ ...args, select: { id: true, createdAt: true, invoicedAt: true, deliveredAt: true } }) },
    );
    const lines = await this.lineCounts(rows.map((o) => o.id));

    // The page's people, named in one read of the staff directory (0.2.0 step 2a-1, B1): the billing agent too, whom ?billingAgentId= names
    const staffIds = rows.flatMap((o) => [o.inventoryCheckerId, o.tripDriverId, o.deliveredByDriverId, o.billingAgentId]).filter((id): id is string => !!id);
    const names = await this.listStaffNames([...new Set(staffIds)]);
    const items = rows.map((o) => ({
      ...toOrderSummary({ ...o, _count: { items: lines.get(o.id) ?? 0 } }),
      inventoryChecker: staffRef(o.inventoryCheckerId, names),
      tripDriver: staffRef(o.tripDriverId, names),
      deliveredByDriver: staffRef(o.deliveredByDriverId, names),
      billingAgent: staffRef(o.billingAgentId, names),
    }));
    return { items, pagination, nextCursor };
  }

  /**
   * The orders with one flagged reason in creation order: a page of order_issues (companyId, reason, createdAt, id), then those
   * orders. The other filters are checked on each order of theirs, as listChecked does.
   */
  private async listIssued(companyId: string, reason: DiscrepancyReason, query: ListOrdersQueryDto, { companyId: _, createdAt, ...order }: Prisma.SalesOrderWhereInput) {
    const where: Prisma.OrderIssueWhereInput = { companyId, reason };
    if (createdAt) where.createdAt = createdAt as Prisma.DateTimeFilter;
    if (Object.keys(order).length) where.order = { is: order };
    const { rows: issues, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'createdAt', sortOrder: query.sortOrder, date: true },
      where,
      (args) => this.prisma.orderIssue.findMany({ ...args, select: { id: true, createdAt: true } }),
      (args) => this.prisma.orderIssue.count(args),
    );
    const orders = issues.length ? await this.prisma.salesOrder.findMany({ where: { id: { in: issues.map((i) => i.id) } }, take: issues.length }) : [];
    const byId = new Map(orders.map((o) => [o.id, o]));
    return { rows: issues.flatMap((i) => byId.get(i.id) ?? []), pagination, nextCursor };
  }

  /**
   * A checker's orders in creation order: a page of their checks, on order_checks (companyId, userId, createdAt, id), then those
   * orders. The other filters are checked on each order of theirs.
   */
  private async listChecked(companyId: string, userId: string, query: ListOrdersQueryDto, { companyId: _, createdAt, ...order }: Prisma.SalesOrderWhereInput) {
    const where: Prisma.OrderCheckWhereInput = { companyId, userId };
    if (createdAt) where.createdAt = createdAt as Prisma.DateTimeFilter;
    if (Object.keys(order).length) where.order = { is: order };
    const { rows: checks, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: 'createdAt', sortOrder: query.sortOrder, date: true },
      where,
      (args) => this.prisma.orderCheck.findMany({ ...args, select: { id: true, createdAt: true } }),
      (args) => this.prisma.orderCheck.count(args),
    );
    const orders = checks.length ? await this.prisma.salesOrder.findMany({ where: { id: { in: checks.map((c) => c.id) } }, take: checks.length }) : [];
    const byId = new Map(orders.map((o) => [o.id, o]));
    return { rows: checks.flatMap((c) => byId.get(c.id) ?? []), pagination, nextCursor };
  }

  /** How many lines each order of a page has, on order_items (orderId). Not Prisma's _count, which counts the whole table (bounded-list.ts). */
  private async lineCounts(orderIds: string[]): Promise<Map<string, number>> {
    if (orderIds.length === 0) return new Map();
    const rows = await this.prisma.orderItem.groupBy({ by: ['orderId'], where: { orderId: { in: orderIds } }, _count: { _all: true } });
    return new Map(rows.map((r) => [r.orderId, r._count._all]));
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
    const [{ ewayThreshold }, receipts, allowance, claims] = await Promise.all([
      this.settings.getSettings(companyId),
      this.customerReader.receiptsOfOrder(companyId, id),
      this.allowances.orderAllowance(order),
      // The claim tags (A10): only an invoiced sale has any; order_claims' orderId index
      order.releasedAt ? this.prisma.orderClaim.findMany({ where: { orderId: order.id } }) : Promise.resolve([]),
    ]);
    return {
      ...toOrderView(order, claims),
      receipts,
      // Passed under the supervisor's allowance: which one, what this order counted there, and what it has left today
      allowance,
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
    // page or cursor on (timestamp, id), on the (orderId, timestamp, id) index
    const { rows: logs, pagination, nextCursor } = await boundedList(
      query,
      { sortBy: query.sortBy, sortOrder: query.sortOrder, date: true },
      where,
      (args) => this.prisma.orderAuditLog.findMany(args),
      (args) => this.prisma.orderAuditLog.count(args),
    );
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
    return { items, pagination, nextCursor };
  }

  /**
   * Live, as the demo's: cash and credit figures are on the never-cache list (AGENT.md 3.10), and receipts and trips
   * change them without this service knowing, so a cached copy would be wrong for its whole lifetime.
   */
  async getOverview(companyId: string) {
    const today = businessToday();
    const start = startOfBusinessDay(today);
    const end = startOfBusinessDay(addDays(today, 1));
    // A sibling's view that cannot be read is a 503, not a zero: a false figure on the desk is worse than none
    const [byStatus, deliveredToday, todayValue, invoicedToday, recentLogs, money, collected, trips] = await Promise.all([
      this.statusCounts(companyId),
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
      this.recentEntries(companyId),
      this.customerReader.receivablesSummary(companyId),
      this.customerReader.collectionsBetween(companyId, start, end),
      this.logisticsReader.tripStatusCounts(companyId),
    ]);
    const staffNames = await this.staffReader.namesOf([...new Set(recentLogs.map((l) => l.actorId))]);

    const count = (...statuses: OrderStatus[]) => byStatus.filter((g) => statuses.includes(g.status)).reduce((acc, g) => acc + Math.min(g.n, COUNT_CAP), 0);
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
      byStatus: Object.fromEntries(byStatus.filter((g) => g.n > 0).map((g) => [g.status, Math.min(g.n, COUNT_CAP)])),
      // The statuses with more than COUNT_CAP orders: their count above is "at least"
      byStatusCapped: byStatus.filter((g) => g.n > COUNT_CAP).map((g) => g.status),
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

  /** How many orders each status has, up to COUNT_CAP + 1, on (companyId, status, createdAt, id): never the whole book. */
  private statusCounts(companyId: string): Promise<{ status: OrderStatus; n: number }[]> {
    return this.prisma.$queryRaw<{ status: OrderStatus; n: number }[]>`
      SELECT s.status::text AS status,
             (SELECT COUNT(*)::int FROM (SELECT 1 FROM sales_orders o WHERE o."companyId" = ${companyId} AND o.status = s.status ORDER BY o."createdAt" DESC, o.id DESC LIMIT ${COUNT_CAP + 1}) x) AS n
        FROM unnest(enum_range(NULL::"OrderStatus")) AS s(status)`;
  }

  /**
   * The book's latest audit entries, among the newest OVERVIEW_SCANNED of both books': the trail is read by time (timestamp, id), and
   * an entry's book is its order's, so a book that was quiet while the other was busy may show fewer.
   */
  private async recentEntries(companyId: string) {
    const ids = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT l.id FROM (SELECT a.id, a."orderId", a.timestamp FROM order_audit_logs a ORDER BY a.timestamp DESC, a.id DESC LIMIT ${OVERVIEW_SCANNED}) l
        JOIN sales_orders o ON o.id = l."orderId"
       WHERE o."companyId" = ${companyId} ORDER BY l.timestamp DESC, l.id DESC LIMIT ${OVERVIEW_RECENT_ENTRIES}`;
    if (ids.length === 0) return [];
    return this.prisma.orderAuditLog.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: OVERVIEW_RECENT_ENTRIES,
      include: { order: { select: { orderNo: true } } },
    });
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

  /** Refuses to edit or sell an order that is not a draft, is Tally's sale (only repeating the bring-in finishes it), or is being sold. */
  assertFreeDraft(order: OrderWithItems, action: 'edit' | 'sell') {
    if (action === 'sell' && order.status === OrderStatus.COMPLETED_COUNTER) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_ALREADY_INVOICED,
        message: `Order ${order.orderNo} was already settled${order.receiptNo ? ` under receipt ${order.receiptNo}` : ''}`,
        details: { orderId: order.id, receiptNo: order.receiptNo, invoiceNo: order.invoiceNo },
      });
    }
    if (order.status !== OrderStatus.DRAFT) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `${order.orderNo} is ${order.status}; cannot ${action}.`,
        details: { orderId: order.id, status: order.status },
      });
    }
    // Brought in from Tally (D2-40 origin TALLY): only repeating the bring-in finishes it
    if (order.origin === RecordOrigin.TALLY) {
      throw new ConflictException({
        error: ERROR_CODES.BROUGHT_IN_FROM_TALLY,
        message: `${order.orderNo} is being brought in from Tally. Bring it into the app again from the Tally console to finish it.`,
        details: { orderId: order.id, tallyMasterId: order.tallyMasterId },
      });
    }
    this.assertNotBeingSold(order);
  }

  /** A counter sale in flight puts its tenders on the draft: until it ends, the draft's lines are what the receipt is for. */
  assertNotBeingSold(order: { id: string; orderNo: string; status: OrderStatus; paymentComponents: Prisma.JsonValue | null }) {
    if (order.status !== OrderStatus.DRAFT || order.paymentComponents == null) return;
    throw new ConflictException({
      error: ERROR_CODES.SALE_IN_PROGRESS,
      message: `A counter sale of ${order.orderNo} is being taken. Wait for it; if it was interrupted, do not enter it again: retry POST /orders/${order.id}/counter-complete`,
      details: { orderId: order.id, orderNo: order.orderNo },
    });
  }

  /**
   * Takes the draft's row lock inside the transaction that changes it, while no counter sale is in flight on it: an edit and a
   * sale of the same draft at once, one wins. `unchangedSince` (a sale): nor was it changed since it was read.
   */
  async lockFreeDraft(tx: Prisma.TransactionClient, order: OrderWithItems, unchangedSince?: Date, action: 'edit' | 'sell' = unchangedSince ? 'sell' : 'edit') {
    const res = await tx.salesOrder.updateMany({
      where: {
        id: order.id,
        status: OrderStatus.DRAFT,
        paymentComponents: { equals: Prisma.DbNull },
        ...(unchangedSince ? { updatedAt: unchangedSince } : {}),
      },
      data: { updatedAt: new Date() },
    });
    if (res.count === 1) return;
    const now = await tx.salesOrder.findUnique({ where: { id: order.id }, include: { items: true } });
    if (now) this.assertFreeDraft(now, action);
    throw new ConflictException({
      error: ERROR_CODES.ORDER_INVALID_STATE,
      message: `Order ${order.orderNo} was modified concurrently; reload and retry`,
      details: { orderId: order.id },
    });
  }

  /**
   * An edit of an order already placed (0.2.0 F20): its row lock, taken first in the edit's transaction, on the order as the
   * edit read it (its status and updatedAt). Another edit, a move by another service, or any change since refuses this one.
   */
  private async lockAsRead(tx: Prisma.TransactionClient, order: OrderWithItems) {
    const res = await tx.salesOrder.updateMany({ where: { id: order.id, status: order.status, updatedAt: order.updatedAt }, data: { updatedAt: new Date() } });
    if (res.count === 1) return;
    throw new ConflictException({
      error: ERROR_CODES.ORDER_INVALID_STATE,
      message: `Order ${order.orderNo} changed while this edit was being made; reload it and edit again`,
      details: { orderId: order.id },
    });
  }

  /** Refuses any change once the order is invoiced: released on a trip (or started), paid at the counter, or cancelled. */
  assertBeforeRelease(order: OrderWithItems, action: string) {
    if (isEditable(order)) return;
    const details = { orderId: order.id, invoiceNo: order.invoiceNo, status: order.status };
    if (isReloading(order) || order.status === OrderStatus.RETURNED_TO_DEPOT) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_ALREADY_INVOICED,
        message: `${order.orderNo} is already invoiced as ${invoiceText(order.invoiceNo)} (returned to the depot); it can no longer be ${action}. Take it off the truck instead if it should not go.`,
        details,
      });
    }
    // Invoiced by a release of its trip that did not finish (0.2.0 step 5-11b, D2-60): the trip has not been released, let alone
    // started; it can still be revoked, back to the depot with its invoice
    if (isInvoicedUnreleased(order)) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_ALREADY_INVOICED,
        message: `${order.orderNo} was invoiced as ${invoiceText(order.invoiceNo)} by a release of ${order.tripNumber ?? 'its trip'} that did not finish; it can no longer be ${action}. Release the trip again, or revoke the order: it goes back to the depot with its invoice.`,
        details,
      });
    }
    // Only a trip on the road has started: released and waiting is "released", delivered is "delivered"
    const onTrip =
      order.status === OrderStatus.DELIVERED ? ' and delivered' : order.status === OrderStatus.OUT_FOR_DELIVERY ? ' and the trip has started' : '';
    const where =
      order.status === OrderStatus.COMPLETED_COUNTER
        ? `was completed at the counter as ${invoiceText(order.invoiceNo)}`
        : order.status === OrderStatus.CANCELLED
          ? 'is cancelled'
          : order.deliveryTripId && order.releasedAt
            ? `was released on ${order.tripNumber ?? order.deliveryTripId} as ${invoiceText(order.invoiceNo)}${onTrip}`
            : order.invoicedAt
              ? `is already invoiced as ${invoiceText(order.invoiceNo)}`
              : `is ${order.status}`;
    throw new ConflictException({
      error: order.invoicedAt ? ERROR_CODES.ORDER_ALREADY_INVOICED : ERROR_CODES.ORDER_INVALID_STATE,
      message: `${order.orderNo} ${where}; it can no longer be ${action}.`,
      details,
    });
  }

  /**
   * The two-stage credit check on an order's total, with what it records on the order. Only a credit order can be
   * blocked. Reads this company's rules fresh on every check (AGENT.md 3.10), so call it before a transaction opens. What
   * the override or the allowance already approved still covers; on a block the supervisor's allowance may pass, the part
   * not yet approved is what the allowance must cover (`allowance`), taken in the transaction by passUnderAllowance.
   */
  async runCredit(customer: CustomerCreditSnapshot, grandTotal: Prisma.Decimal, paymentMode: string, coverage: CreditCoverage): Promise<CreditDecision> {
    const check = creditCheckFor(customer, await this.settings.getSettings(customer.companyId), grandTotal, paymentMode, coverage);
    const creditStatus = !check.applies
      ? CreditStatus.APPROVED
      : check.overrideRequired
        ? CreditStatus.BLOCKED
        : check.stage === 'BLOCK'
          ? CreditStatus.OVERRIDDEN
          : check.stage === 'WARN'
            ? CreditStatus.WARNED
            : CreditStatus.APPROVED;
    const uncovered = grandTotal.minus(coveredAmount(coverage));
    const allowance = check.overrideRequired && allowanceMayPass(check) && uncovered.gt(0) ? uncovered : null;
    return { check, creditStatus, reasons: check.reasons, hold: check.overrideRequired, allowance };
  }

  /**
   * Inside the transaction that sets the order's status: a hold the supervisor's allowance may pass is passed when the
   * allowance's conditional use succeeds (CreditAllowanceService.claim), and stays a hold, exactly as without one, when it does
   * not. An existing order is locked first (lifecycle.lock), so every path takes the order, then the allowance, then its day.
   * The pass is not an override: the status reads OVERRIDDEN, as for any block let through, but creditOverrideApproved and
   * the approver stay as they are, and the order carries creditAllowanceId (allowanceData).
   */
  async passUnderAllowance(
    tx: Prisma.TransactionClient,
    credit: CreditDecision,
    customer: { companyId: string; customerId: string },
    order: { id: string; orderNo: string; status: OrderStatus } | null,
  ): Promise<SettledCredit> {
    if (!credit.hold || !credit.allowance) return { credit, claim: null };
    if (order) await this.lifecycle.lock(tx, order);
    const claim = await this.allowances.claim(tx, customer.companyId, customer.customerId, credit.allowance);
    if (!claim) return { credit, claim: null };
    return {
      credit: { ...credit, hold: false, creditStatus: CreditStatus.OVERRIDDEN, check: credit.check && { ...credit.check, overrideRequired: false } },
      claim,
    };
  }

  /** The order's allowance fields after a pass: the allowance, and the credit it now covers (what was covered plus this use). */
  allowanceData(claim: AllowanceClaim | null, coverage: CreditCoverage) {
    return claim ? { creditAllowanceId: claim.allowanceId, creditAllowanceAmount: coveredAmount(coverage).plus(claim.amount) } : {};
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

  /** What an edit writes on a line it keeps or re-picks: the price, the amounts and the batch choice (A7). */
  private lineAmountsData(l: PricedLine) {
    return {
      chosenBatchId: l.chosenBatchId,
      shelfNote: l.shelfNote,
      unitPrice: l.unitPrice,
      listPrice: l.listPrice,
      priceSource: l.priceSource,
      priceLabel: l.priceLabel,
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
      ...CLEAR_DISCREPANCY,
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

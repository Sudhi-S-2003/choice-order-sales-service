import { ConflictException, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { CreditStatus, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { ERROR_CODES, KAFKA_EVENTS } from '../../common/constants/business.constants';
import { toNumber, ZERO } from '../../common/utils/money.util';
import { assertCustomerActive, assertCustomerInBook, channelPriceLevel, placeOfSupplyOf } from './channel-policy';
import { CreditDecisionDto, PricePreviewDto, UpdatePricingSettingsDto } from './dto/order.dto';
import { act, Actor, OrderLifecycleService } from './order-lifecycle.service';
import { OrderPricingService, PricingSettingsView } from './order-pricing.service';
import { CLEAR_DISCREPANCY, OrderWithItems, toOrderView } from './order-view.mapper';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { CreditDecision, OrdersService } from './orders.service';
import { CreditAllowanceService } from './credit-allowance.service';
import {
  approvalFor,
  forViewer,
  priceCheckView,
  pricingDefaults,
  pricingSettingChanges,
  pricingSettingsDetail,
  pricingSettingValues,
  resolveDiscount,
  NO_DISCOUNT,
  statusAfterHold,
} from './price-check';

/**
 * The supervisor's price approval, which works like the credit hold, and the price rules' settings.
 */
@Injectable()
export class OrderPriceHoldService {
  private readonly logger = new Logger(OrderPriceHoldService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly pricing: OrderPricingService,
    private readonly customerReader: CustomerReaderService,
    private readonly orders: OrdersService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly allowances: CreditAllowanceService,
  ) {}

  async preview(companyId: string, dto: PricePreviewDto, canSeeCost: boolean) {
    const customer = await this.customerReader.getCreditSnapshot(dto.customerId);
    assertCustomerInBook(customer, companyId);
    // A deactivated customer (M3) is previewed only while it is already on the order being edited
    if (!customer.active && !(await this.isOnOrder(companyId, dto))) assertCustomerActive(customer);
    await this.pricing.assertLevel(companyId, dto.priceLevel);
    const discount = resolveDiscount(NO_DISCOUNT, dto);
    const { companyStateCode } = await this.settings.getSettings(companyId);
    const check = await this.pricing.check(companyId, dto.customerId, {
      priceLevel: dto.priceLevel ?? channelPriceLevel(customer, dto.channel ?? customer.channel),
      // The place of supply as the order will have it: the Ship to's state unless third party delivery is ticked (0.2.0 D2-52). A preview
      // is asked while the form is typed, so a tick with no Ship to state yet is the customer's state, not a refusal
      isInterState: placeOfSupplyOf(customer, { shipToStateCode: dto.shipToStateCode, thirdPartyDelivery: !!dto.shipToStateCode && dto.thirdPartyDelivery }) !== companyStateCode,
      // A short or expired batch choice shows before the order is sent (A7)
      minShelfLifeDays: customer.minShelfLifeDays,
      items: dto.items,
      extraCharges: dto.extraCharges ?? 0,
      discountAmount: discount.amount,
      discountReason: discount.reason,
      discountNote: discount.note,
    });
    return priceCheckView(forViewer(check, canSeeCost));
  }

  /** The order named in the preview is in this book and already has this customer. */
  private async isOnOrder(companyId: string, dto: PricePreviewDto): Promise<boolean> {
    if (!dto.orderId) return false;
    const order = await this.prisma.salesOrder.findFirst({ where: { id: dto.orderId, companyId }, select: { customerId: true } });
    return order?.customerId === dto.customerId;
  }

  // The route needs pricing:cost_view, so this view carries the cost
  async review(companyId: string, orderId: string) {
    const order = await this.orders.findOrThrow(companyId, orderId);
    const check = await this.pricing.checkSavedOrder(order);
    return {
      check: priceCheckView(check),
      approval: order.priceApproval,
      holdReasons: order.priceHoldReasons,
    };
  }

  /**
   * Approves the rates and discount as they stand, then runs the credit check. A first hold goes on to the godown; a
   * hold raised by an edit after picking returns to its truck or to staging, its stock still reserved.
   */
  async approve(actor: Actor, companyId: string, orderId: string, dto: CreditDecisionDto) {
    const note = this.requireNote(dto);
    const order = await this.orders.findOrThrow(companyId, orderId);
    this.assertHeld(order);

    // Reads before the transaction
    const check = await this.pricing.checkSavedOrder(order);
    const decided = await this.creditAfterApproval(order);
    const approval = approvalFor(check, actor.id, note);
    const approvedReasons = order.priceHoldReasons.join('; ');

    const { updated, credit } = await this.prisma.$transaction(async (tx) => {
      // The supervisor's allowance is used here, with the status change; a use that finds too little leaves the credit hold
      const { credit, claim } = await this.orders.passUnderAllowance(tx, decided, order, order);
      const next = credit.hold ? OrderStatus.CREDIT_HOLD : statusAfterHold(order);
      await this.lifecycle.audit(tx, order.id, order.status, order.status, actor, act('PRICE_APPROVED', `${approvedReasons} — approved: ${note}`));
      await this.lifecycle.transition(tx, order, next, actor, this.orders.submittedAfterPriceNote(credit, next), {
        priceApproval: approval as unknown as Prisma.InputJsonObject,
        creditStatus: credit.creditStatus,
        creditReasons: credit.reasons,
        ...this.orders.allowanceData(claim, order),
      });
      if (claim) await this.allowances.record(tx, claim, order, next, actor);
      if (credit.hold) {
        await this.orders.openCreditOverride(tx, order, actor, credit.reasons, order.creditRequestNote);
      }
      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_PRICE_APPROVED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        companyId: row.companyId,
        reasons: row.priceHoldReasons,
        status: row.status,
      });
      await this.orders.publishRouting(tx, row, credit.reasons);
      return { updated: row, credit };
    });

    return { ...toOrderView(updated), creditCheck: credit.check, message: `Prices approved; order is ${updated.status}.` };
  }

  /**
   * Back to billing as a draft. A held order always has a reservation, so choice.order.price_rejected is the one event
   * that ends it: inventory releases the stock and closes the card, and logistics takes the stop off its unreleased trip.
   */
  async reject(actor: Actor, companyId: string, orderId: string, dto: CreditDecisionDto) {
    const note = this.requireNote(dto);
    const order = await this.orders.findOrThrow(companyId, orderId);
    this.assertHeld(order);
    const offTruck = order.deliveryTripId ? ' (taken off its truck)' : '';

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.lifecycle.transition(tx, order, OrderStatus.DRAFT, actor, act('PRICE_REJECTED', `${note}${offTruck}`), {
        deliveryTripId: null,
        tripNumber: null,
        vehicleReg: null,
        tripStopPriority: null,
        tripDriverId: null,
      });
      // The picking card goes with the reservation, so a later submit is picked afresh
      await tx.orderItem.updateMany({
        where: { orderId: order.id },
        data: {
          reservedQty: ZERO,
          loaded: false,
          verifiedQty: null,
          batchId: null,
          ...CLEAR_DISCREPANCY,
        },
      });
      // What it counted on the supervisor's allowance today comes back; an earlier day's stays counted, as an approval stays
      if (order.creditAllowanceId) await this.allowances.returnFor(tx, order, OrderStatus.DRAFT, actor);
      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });

      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_PRICE_REJECTED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        companyId: row.companyId,
        reasons: row.priceHoldReasons,
        status: row.status,
        reason: `Price rejected: ${note}`,
      });
      return row;
    });

    return { ...toOrderView(updated), message: 'Prices rejected. Returned to draft.' };
  }

  async getSettings(companyId: string) {
    return this.settingsView(companyId, await this.pricing.settings(companyId));
  }

  async updateSettings(actor: Actor, companyId: string, dto: UpdatePricingSettingsDto) {
    const defaults = pricingDefaults(companyId);
    const changes = {
      ...(dto.rateCutHoldPct !== undefined ? { rateCutHoldPct: dto.rateCutHoldPct } : {}),
      ...(dto.minMarginPct !== undefined ? { minMarginPct: dto.minMarginPct } : {}),
      ...(dto.discountLimitAmount !== undefined ? { discountLimitAmount: dto.discountLimitAmount } : {}),
      ...(dto.discountLimitPct !== undefined ? { discountLimitPct: dto.discountLimitPct } : {}),
      ...(dto.discountLedger !== undefined ? { discountLedger: dto.discountLedger.trim() } : {}),
      ...(dto.freightLedger !== undefined ? { freightLedger: dto.freightLedger.trim() } : {}),
    };
    // The audit entry goes in the same transaction as the change: the activity log reads it through v_activity_order
    const changed = await this.prisma.$transaction(async (tx) => {
      const current = await tx.pricingSettings.findUnique({ where: { companyId } });
      const before = pricingSettingValues(current ?? defaults);
      const saved = await tx.pricingSettings.upsert({
        where: { companyId },
        create: { companyId, ...defaults, ...changes, updatedBy: actor.id },
        update: { ...changes, updatedBy: actor.id },
      });
      const diff = pricingSettingChanges(before, pricingSettingValues(saved));
      if (diff.length) {
        await tx.settingsAuditLog.create({
          data: {
            companyId,
            action: 'SETTINGS_CHANGED',
            actorId: actor.id,
            actorRole: actor.role,
            detail: pricingSettingsDetail(diff),
            details: { entity: 'PricingSettings', fields: diff.map((c) => c.field), changes: diff } as unknown as Prisma.InputJsonObject,
          },
        });
      }
      return diff;
    });
    this.logger.log(`Pricing settings of ${companyId} changed by ${actor.id}: ${changed.map((c) => c.field).join(', ') || 'nothing'}`);
    return this.getSettings(companyId);
  }

  private settingsView(companyId: string, s: PricingSettingsView) {
    return {
      companyId,
      rateCutHoldPct: toNumber(s.rateCutHoldPct),
      minMarginPct: toNumber(s.minMarginPct),
      discountLimitAmount: toNumber(s.discountLimitAmount),
      discountLimitPct: toNumber(s.discountLimitPct),
      discountLedger: s.discountLedger,
      freightLedger: s.freightLedger,
      updatedBy: s.updatedBy,
      updatedAt: s.updatedAt?.toISOString() ?? null,
    };
  }

  /**
   * The credit check on approval. Only a supervisor's override that still covers the total is kept: an APPROVED status
   * alone proves nothing, because the edit that raised the hold may have raised the total too.
   */
  private async creditAfterApproval(order: OrderWithItems): Promise<CreditDecision> {
    const customer = await this.customerReader.getCreditSnapshot(order.customerId);
    const credit = await this.orders.runCredit(customer, order.grandTotal, order.paymentMode ?? 'CREDIT', order);
    // A cash order stays APPROVED; a credit order under its override stays OVERRIDDEN
    return this.orders.creditCovers(order, order.grandTotal) && order.creditOverrideApproved
      ? { ...credit, creditStatus: order.creditStatus ?? CreditStatus.OVERRIDDEN }
      : credit;
  }

  private requireNote(dto: CreditDecisionDto): string {
    const note = dto.note?.trim();
    if (!note) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.OVERRIDE_NOTE_REQUIRED,
        message: 'A supervisor note is required to approve or reject a price hold',
      });
    }
    return note;
  }

  private assertHeld(order: { id: string; orderNo: string; status: OrderStatus }) {
    if (order.status !== OrderStatus.PRICE_HOLD) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `Order ${order.orderNo} is ${order.status}; expected ${OrderStatus.PRICE_HOLD}`,
        details: { orderId: order.id, status: order.status },
      });
    }
  }
}

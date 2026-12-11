import { BadRequestException, Injectable, ConflictException, HttpException, InternalServerErrorException, ServiceUnavailableException, Logger } from '@nestjs/common';
import { CreditStatus, OrderStatus, Prisma, RecordOrigin } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerClient, TenderComponent } from '../../infrastructure/clients/customer.client';
import { ComplianceClient, GeneratedDocuments } from '../../infrastructure/clients/compliance.client';
import { CustomerCreditSnapshot, CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { act, OrderLifecycleService, Actor } from './order-lifecycle.service';
import { OrderPricingService, PricedLine } from './order-pricing.service';
import { countOf } from '../../common/utils/plural.util';
import { invoiceText } from '../../common/utils/invoice-number.util';
import { assertCustomerActive, assertCustomerInBook, channelAuditNote, channelPriceLevel, resolveOrderChannel, placeOfSupplyOf, deliveryOf, shipToData } from './channel-policy';
import { allowanceMayPass, assessCredit, CreditCoverage, coveredAmount, isCovered, NO_COVERAGE } from './credit-policy';
import { OrdersService } from './orders.service';
import { CreditAllowanceService } from './credit-allowance.service';
import { CounterSaleDto, CounterPaymentDto } from './dto/order.dto';
import {
  COUNTER_COMPLETABLE_STATUSES,
  ERROR_CODES,
  KAFKA_EVENTS,
  seriesPrefixFor,
} from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { businessDateOf, businessToday, formatBusinessDate, fromDbDate, toDbDate } from '../../common/utils/date.util';
import { invoiceDueDate } from '../../common/utils/due-date.util';
import { eventItems, OrderWithItems, toOrderView } from './order-view.mapper';
import { approvalCovers, NO_DISCOUNT, PriceApproval, PriceCheck, resolveDiscount } from './price-check';

const TOLERANCE = new Prisma.Decimal('0.005');

// Opens the sale of a saved draft in its trail; its time dates the invoice on every attempt (the draft's own date can be days old)
const SALE_STARTED = act('DRAFT_SAVED', 'Counter sale started');

export interface StoredTender {
  mode: string;
  amount: number;
  reference: string | null;
}

export interface SettledPayment {
  components: StoredTender[];
  paid: Prisma.Decimal;
  credit: Prisma.Decimal;
  cashComponent: Prisma.Decimal;
  cashTendered: Prisma.Decimal;
  change: Prisma.Decimal;
  paymentMode: string;
  paymentReference: string | null;
  // What customer-receivables records: cash at the tendered value so it can compute change
  receiptComponents: TenderComponent[];
  // The on-account part blocked but within what the supervisor's allowance had left when checked: `amount` is the part above
  // what was already approved (`covered`), taken from the allowance when the sale completes (complete)
  allowance?: { amount: Prisma.Decimal; covered: Prisma.Decimal } | null;
}

/**
 * Walk-in counter sales and verified counter pickups. Receipts are minted by customer-receivables-service. A part put on
 * account reaches the customer's ledger through choice.order.charged_to_account.
 */
@Injectable()
export class CounterSalesService {
  private readonly logger = new Logger(CounterSalesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomerClient,
    private readonly compliance: ComplianceClient,
    private readonly customerReader: CustomerReaderService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly pricing: OrderPricingService,
    private readonly orders: OrdersService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly allowances: CreditAllowanceService,
  ) {}

  /**
   * Counter sale: bypasses the picking queue, takes the RCT receipt, then the invoice from compliance, and
   * emits counter_completed so the godown deducts stock immediately. The receipt comes first: a refused receipt
   * deletes the provisional order, which must happen before a statutory number exists for it.
   * With `orderId` a saved draft becomes the sale: what is sent is checked and written as for a new sale, and the draft keeps its
   * number, its document link, its owner and its approvals. A refused receipt puts the draft back exactly as it was.
   */
  async counterSale(actor: Actor, token: string, companyId: string, dto: CounterSaleDto) {
    const input = dto.order;
    const saved = input.orderId ? await this.orders.findOrThrow(companyId, input.orderId) : null;
    if (saved) this.orders.assertFreeDraft(saved, 'sell');
    const customer = await this.customerReader.getCreditSnapshot(input.customerId);
    assertCustomerInBook(customer, companyId);
    // A draft kept for its own customer is an order already placed, as when it is edited
    const ownCustomer = saved?.customerId === input.customerId;
    if (!ownCustomer) assertCustomerActive(customer);
    const channel = resolveOrderChannel(customer, input.channel, input.channelReason);
    const seriesPrefix = seriesPrefixFor(companyId, channel.channel);
    const { companyStateCode, settingsVersion } = await this.settings.getSettings(companyId);
    // A counter sale may carry a Ship to too (a draft made with one is sold as it was saved; 0.2.0 D2-52)
    const shipTo = shipToData(input.shipTo, input.thirdPartyDelivery);
    const stateCode = placeOfSupplyOf(customer, deliveryOf(shipTo));
    const isInterState = stateCode !== companyStateCode;

    await this.pricing.assertLevel(companyId, input.priceLevel, saved?.priceLevel);
    const priceLevel = input.priceLevel ?? channelPriceLevel(customer, channel.channel);
    // The whole form, as a draft saved again: no discount on it means none
    const discount = saved
      ? resolveDiscount(
          { amount: saved.discountAmount, reason: saved.discountReason, note: saved.discountNote },
          { discountAmount: input.discountAmount ?? 0, discountReason: input.discountReason, discountNote: input.discountNote },
        )
      : resolveDiscount(NO_DISCOUNT, input);
    const { lines, totals, check, shelfShort } = await this.pricing.priceOrder(
      // A draft returned by a refused reservation may still hold stock: it counts as free again for this order
      { companyId, customerId: input.customerId, priceLevel, isInterState, discount, minShelfLifeDays: customer.minShelfLifeDays, orderId: saved?.id },
      input.items,
    );
    this.assertShelfLife(customer, lines, check, shelfShort);
    this.orders.assertPriceReasons(check, saved?.orderNo);
    // An instant sale cannot wait for the supervisor. What was approved on the draft, for its customer, still counts
    if (!approvalCovers(saved && ownCustomer ? (saved.priceApproval as PriceApproval | null) : null, check)) {
      throw new ConflictException({
        error: ERROR_CODES.PRICE_APPROVAL_NEEDED,
        message: `This sale needs the supervisor's price approval (${check.holdReasons.join('; ')}). Submit it as a counter pickup instead; it is billed at the counter once approved.`,
        details: { holdReasons: check.holdReasons },
      });
    }
    await this.pricing.assertStock(lines.map((l) => ({ ...l, qty: l.requestedQty })));
    const payment = await this.settlePayment(totals.grandTotal, dto.payment, customer, saved && ownCustomer ? saved : NO_COVERAGE);

    const header = {
      channel: channel.channel,
      channelReason: channel.reason,
      seriesPrefix,
      sisterCompany: customer.sisterCompany,
      customerId: input.customerId,
      customerName: customer.name,
      customerType: customer.customerType,
      customerGstin: customer.gstin,
      priceLevel,
      priority: input.priority,
      wantedBy: toDbDate(businessToday()),
      // Marks a counter sale in flight: POST /orders/:id/counter-complete may finish it after a timeout
      paymentComponents: payment.components as unknown as Prisma.InputJsonArray,
      deliveryRequired: false,
      placeOfSupply: stateCode,
      isInterState,
      ...shipTo,
      // The settings version the sale was priced under (0.2.0 D2-47, for audit)
      settingsVersion,
      ...this.orders.totalsData(totals),
      discountReason: discount.reason,
      discountNote: discount.note,
      paymentMode: 'CASH',
      creditReasons: [],
      minShelfLifeDays: customer.minShelfLifeDays,
    };
    const { draft, issuedAt } = await this.prisma.$transaction(async (tx) => {
      const none = OrderStatus.DRAFT;
      let order: OrderWithItems;
      let startedAt: Date | null = null;
      if (saved) {
        // One wins: another sale of this draft, or an edit since it was read, refuses this one
        await this.orders.lockFreeDraft(tx, saved, saved.updatedAt);
        await tx.orderItem.deleteMany({ where: { orderId: saved.id } });
        await tx.orderItem.createMany({ data: lines.map((l) => ({ orderId: saved.id, ...this.orders.itemData(l, true) })) });
        order = await tx.salesOrder.update({
          where: { id: saved.id },
          data: {
            ...header,
            priceHoldReasons: [],
            discrepancyNote: null,
            discrepancyFlaggedAt: null,
            // What was approved for one customer covers nothing for another
            ...(ownCustomer ? {} : { creditOverrideApproved: false, creditApprovedAmount: null, creditAllowanceId: null, creditAllowanceAmount: ZERO }),
          },
          include: { items: true },
        });
        startedAt = (await this.lifecycle.audit(tx, order.id, none, none, actor, SALE_STARTED)).timestamp;
      } else {
        order = await tx.salesOrder.create({
          data: {
            companyId,
            orderNo: await this.lifecycle.nextOrderNo(tx, companyId),
            billingAgentId: actor.id,
            billingOwnerId: actor.id,
            status: none,
            ...header,
            items: { create: lines.map((l) => this.orders.itemData(l, true)) },
          },
          include: { items: true },
        });
      }
      if (discount.change) await this.lifecycle.audit(tx, order.id, none, none, actor, act('DISCOUNT_SET', `${order.orderNo}: ${discount.change}`));
      const channelKept = saved && saved.channel === channel.channel && saved.channelReason === channel.reason;
      if (channel.reason && !channelKept) await this.lifecycle.audit(tx, order.id, none, none, actor, channelAuditNote(customer, channel, seriesPrefix, order.orderNo));
      await this.orders.auditRateOverrides(tx, order, none, check, priceLevel, actor, true);
      return { draft: order, issuedAt: startedAt ?? order.createdAt };
    });

    let receipt: { id: string; receiptNo: string | null } | null;
    try {
      receipt = await this.mintReceipt(token, companyId, draft, payment);
    } catch (err) {
      // Unreachable or timed out: the receipt may exist, so keep the sale and let the retry settle it
      if (err instanceof ServiceUnavailableException) {
        throw new ServiceUnavailableException({
          error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
          message: `Receipt not confirmed for ${draft.orderNo}. Do not re-enter the sale: retry POST /orders/${draft.id}/counter-complete`,
          details: { orderId: draft.id, orderNo: draft.orderNo },
        });
      }
      // No receipt means no sale: put the saved draft back, or drop the provisional one, so nothing half-done remains
      const undo: Promise<unknown> = saved ? this.restoreDraft(saved, actor) : this.prisma.salesOrder.delete({ where: { id: draft.id } });
      await undo.catch((e) => this.logger.error(`Failed to roll back counter draft ${draft.orderNo}: ${e.message}`));
      throw err;
    }

    // The sale's own moment on every attempt, so a retry cannot move the document to another GST month
    const completed = await this.afterReceipt(draft, async () => {
      const invoice = await this.mintInvoice(token, companyId, draft, issuedAt);
      return this.complete(draft, actor, payment, receipt, invoice, issuedAt, customer, 'COUNTER_SALE');
    });
    return {
      ...toOrderView(completed),
      orderId: completed.id,
      paymentStatus: payment.credit.gt(0) ? ('PART_CREDIT' as const) : ('PAID' as const),
      changeDue: toNumber(payment.change),
      cashTendered: toNumber(payment.cashTendered),
      changeReturned: toNumber(payment.change),
      paymentComponents: payment.components,
      // The demo's possible-duplicate warning: the sale is already done, so it only informs
      warnings: await this.orders.duplicateWarnings(companyId, completed),
    };
  }

  /** A sale of a saved draft that got no receipt: the draft's header and lines as they were (ids included), open to edit again. */
  private async restoreDraft(saved: OrderWithItems, actor: Actor) {
    await this.prisma.$transaction(async (tx) => {
      const res = await tx.salesOrder.updateMany({
        where: { id: saved.id, status: OrderStatus.DRAFT, NOT: { paymentComponents: { equals: Prisma.DbNull } } },
        data: {
          channel: saved.channel,
          channelReason: saved.channelReason,
          seriesPrefix: saved.seriesPrefix,
          sisterCompany: saved.sisterCompany,
          customerId: saved.customerId,
          customerName: saved.customerName,
          customerType: saved.customerType,
          customerGstin: saved.customerGstin,
          priceLevel: saved.priceLevel,
          priority: saved.priority,
          wantedBy: saved.wantedBy,
          paymentComponents: Prisma.DbNull,
          deliveryRequired: saved.deliveryRequired,
          placeOfSupply: saved.placeOfSupply,
          isInterState: saved.isInterState,
          ...this.orders.totalsData(saved),
          discountReason: saved.discountReason,
          discountNote: saved.discountNote,
          paymentMode: saved.paymentMode,
          creditReasons: saved.creditReasons ?? Prisma.DbNull,
          minShelfLifeDays: saved.minShelfLifeDays,
          priceHoldReasons: saved.priceHoldReasons,
          discrepancyNote: saved.discrepancyNote,
          discrepancyFlaggedAt: saved.discrepancyFlaggedAt,
          creditOverrideApproved: saved.creditOverrideApproved,
          creditApprovedAmount: saved.creditApprovedAmount,
          creditAllowanceId: saved.creditAllowanceId,
          creditAllowanceAmount: saved.creditAllowanceAmount,
        },
      });
      if (res.count !== 1) return; // Finished or cancelled meanwhile: not a draft to put back
      await tx.orderItem.deleteMany({ where: { orderId: saved.id } });
      await tx.orderItem.createMany({ data: saved.items });
      const detail = `${saved.orderNo}: the counter sale was not made (its receipt was refused); the draft is as it was before`;
      await this.lifecycle.audit(tx, saved.id, OrderStatus.DRAFT, OrderStatus.DRAFT, actor, act('DRAFT_SAVED', detail));
    });
  }

  /** The moment a counter sale in flight began: a saved draft's is in its trail, a new sale's is the order's own. */
  private async saleStartedAt(order: OrderWithItems): Promise<Date> {
    const started = await this.prisma.orderAuditLog.findFirst({
      where: { orderId: order.id, note: SALE_STARTED },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      select: { timestamp: true },
    });
    return started?.timestamp ?? order.createdAt;
  }

  /**
   * Payment and invoicing for a verified counter-pickup order (deliveryRequired = false).
   */
  async counterComplete(actor: Actor, token: string, companyId: string, orderId: string, dto: CounterPaymentDto) {
    const order = await this.orders.findOrThrow(companyId, orderId);
    if (order.status === OrderStatus.COMPLETED_COUNTER) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_ALREADY_INVOICED,
        message: `Order ${order.orderNo} was already settled${order.receiptNo ? ` under receipt ${order.receiptNo}` : ''}`,
        details: { orderId: order.id, receiptNo: order.receiptNo, invoiceNo: order.invoiceNo },
      });
    }
    // A sale brought in from Tally (D2-40 origin TALLY) keeps Tally's number and takes no IRN: only repeating the bring-in finishes it
    if (order.origin === RecordOrigin.TALLY) {
      throw new ConflictException({
        error: ERROR_CODES.BROUGHT_IN_FROM_TALLY,
        message: `${order.orderNo} is being brought in from Tally. Bring it into the app again from the Tally console to finish it.`,
        details: { orderId: order.id, tallyMasterId: order.tallyMasterId },
      });
    }
    const saleInFlight = order.status === OrderStatus.DRAFT && order.paymentComponents !== null;
    if (order.deliveryRequired) {
      throw new ConflictException({
        error: ERROR_CODES.DELIVERY_ORDER,
        message: `${order.orderNo} is a delivery order; assign it to a vehicle.`,
        details: { orderId: order.id, status: order.status },
      });
    }
    if (!saleInFlight && !COUNTER_COMPLETABLE_STATUSES.includes(order.status)) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `${order.orderNo} is ${order.status}; cannot complete at counter.`,
        details: { orderId: order.id, status: order.status },
      });
    }

    // Read before the transaction: credit terms and the on-account check
    const customer = await this.customerReader.getCreditSnapshot(order.customerId);
    const payment = await this.settlePayment(order.grandTotal, dto, customer, order);
    if (!saleInFlight) await this.assertNoExpiredPick(companyId, order);
    const receipt = await this.mintReceipt(token, companyId, order, payment);

    const completed = await this.afterReceipt(order, async () => {
      const issuedAt = saleInFlight ? await this.saleStartedAt(order) : new Date();
      const invoice = await this.mintInvoice(token, companyId, order, issuedAt);
      return this.complete(order, actor, payment, receipt, invoice, issuedAt, customer, saleInFlight ? 'COUNTER_SALE' : 'COUNTER_COMPLETE');
    });
    return {
      id: completed.id,
      orderId: completed.id,
      orderNo: completed.orderNo,
      invoiceNo: completed.invoiceNo,
      receiptNo: completed.receiptNo,
      status: completed.status,
      grandTotal: toNumber(completed.grandTotal),
      paymentStatus: payment.credit.gt(0) ? ('PART_CREDIT' as const) : ('PAID' as const),
      changeDue: toNumber(payment.change),
      changeReturned: toNumber(payment.change),
      completedAt: completed.completedAt?.toISOString() ?? null,
    };
  }

  /**
   * A pickup whose picked stock has expired since (demo billLine EXPIRED_BATCH) is refused before its receipt and its invoice; the
   * same rule refuses every invoice in compliance. A pickup already invoiced (a retry) finishes.
   */
  private async assertNoExpiredPick(companyId: string, order: OrderWithItems) {
    const expired = await this.pricing.expiredPick(companyId, order.id);
    if (expired.length === 0 || (await this.settings.liveDocuments(companyId, order.id)).length > 0) return;
    const named = expired.map((b) => `${b.itemName}, batch ${b.batchNumber}${b.lot > 1 ? ` lot ${b.lot}` : ''}, expiry ${formatBusinessDate(b.expiryDate)}`);
    throw new ConflictException({
      error: ERROR_CODES.BATCH_EXPIRED,
      message: `Expired stock cannot be sold, so nothing was invoiced. ${order.orderNo}: ${named.join('; ')}. Ask for a recheck of ${order.orderNo}: the godown flags the batch as expired and billing has the line picked again.`,
      details: { orderId: order.id, batches: expired.map((b) => ({ orderId: order.id, orderNo: order.orderNo, ...b })) },
    });
  }

  /**
   * An instant counter sale cannot wait for the supervisor (release 0.1.0 A7): a chosen batch with fewer days left than the
   * customer's minimum is refused, and so is a line that only stock with too few days left could cover. 409 SHELF_LIFE_SHORT,
   * before any receipt or invoice exists. As a counter pickup the same order goes to the supervisor's approval instead.
   */
  private assertShelfLife(customer: CustomerCreditSnapshot, lines: PricedLine[], check: PriceCheck, shelfShort: Prisma.Decimal[]) {
    const min = customer.minShelfLifeDays;
    if (min <= 0) return;
    const parts = [
      ...check.lines.filter((l) => l.shortShelf).map((l) => `${l.name}: batch ${l.chosenBatch!.label} has ${countOf(l.chosenBatch!.daysLeft, 'day')} left`),
      ...lines.flatMap((l, i) => (shelfShort[i]?.gt(0) ? [`${l.itemName}: ${Number(shelfShort[i])} ${l.uom} short of stock with that much left`] : [])),
    ];
    if (parts.length === 0) return;
    throw new ConflictException({
      error: ERROR_CODES.SHELF_LIFE_SHORT,
      message: `${customer.name} takes stock with at least ${countOf(min, 'day')} of shelf life left. ${parts.join('; ')}. Choose another batch or cut the quantity, or submit it as a counter pickup, where a short batch goes to the supervisor's approval.`,
      details: {
        minShelfLifeDays: min,
        shortBatches: check.lines.filter((l) => l.shortShelf).map((l) => ({ index: l.index, itemId: l.itemId, batchId: l.chosenBatchId, daysLeft: l.chosenBatch!.daysLeft })),
        shortQty: lines.flatMap((l, i) => (shelfShort[i]?.gt(0) ? [{ index: i, itemId: l.itemId, qty: Number(shelfShort[i]) }] : [])),
      },
    });
  }

  /**
   * Invoice Total = Cash + UPI + Card + Bank + Cheque + Credit. Change comes only out of cash. An on-account part needs a
   * credit facility and must pass the credit check, unless the supervisor's override or allowance already covers it. A block
   * the allowance may pass is let through when the allowance has enough left today for the part above what was approved (only
   * that part counts); the use itself happens when the sale completes. Checked before any receipt or invoice exists.
   */
  private async settlePayment(
    grandTotal: Prisma.Decimal,
    payment: CounterPaymentDto,
    customer: CustomerCreditSnapshot,
    coverage: CreditCoverage,
  ): Promise<SettledPayment> {
    const components: StoredTender[] = payment.components.map((c) => ({ mode: c.mode, amount: c.amount, reference: c.reference?.trim() || null }));
    for (const c of components) {
      if ((c.mode === 'CHEQUE' || c.mode === 'BANK') && !c.reference) {
        throw new BadRequestException({
          error: ERROR_CODES.REFERENCE_REQUIRED,
          message: `${c.mode === 'CHEQUE' ? 'Cheque number' : 'Bank transfer reference'} is required.`,
        });
      }
    }

    const credit = dec(payment.creditAmount ?? 0);
    const paid = components.reduce((acc, c) => acc.plus(dec(c.amount)), ZERO);
    const tendered = paid.plus(credit);
    if (tendered.minus(grandTotal).abs().gt(TOLERANCE)) {
      throw new BadRequestException({
        error: ERROR_CODES.UNBALANCED,
        message: tendered.lt(grandTotal)
          ? `Payment is ${formatInr(grandTotal.minus(tendered))} short of the ${formatInr(grandTotal)} bill.`
          : `Payment exceeds the ${formatInr(grandTotal)} bill by ${formatInr(tendered.minus(grandTotal))}. Record extra cash as notes tendered.`,
        details: { invoiceTotal: toNumber(grandTotal), tendered: toNumber(tendered) },
      });
    }

    const cashComponent = components.filter((c) => c.mode === 'CASH').reduce((acc, c) => acc.plus(dec(c.amount)), ZERO);
    const cashTendered = payment.cashTendered === undefined ? cashComponent : dec(payment.cashTendered);
    if (cashTendered.lt(cashComponent)) {
      throw new BadRequestException({
        error: ERROR_CODES.CASH_SHORT,
        message: `Notes tendered are less than the ${formatInr(cashComponent)} cash portion.`,
        details: { cashTendered: toNumber(cashTendered), cashComponent: toNumber(cashComponent) },
      });
    }

    let allowance: SettledPayment['allowance'] = null;
    if (credit.gt(0)) {
      if (customer.creditLimit.lte(0)) {
        throw new BadRequestException({ error: ERROR_CODES.NO_CREDIT, message: `${customer.name} has no credit facility; collect the full amount.` });
      }
      const assessed = assessCredit(customer, await this.settings.getSettings(customer.companyId), credit, 'CREDIT');
      if (assessed.stage === 'BLOCK' && !isCovered(coverage, credit)) {
        const covered = coveredAmount(coverage);
        const above = credit.minus(covered);
        const left = allowanceMayPass(assessed) ? await this.allowances.leftToday(customer.companyId, customer.customerId) : ZERO;
        if (left.lte(0) || left.lt(above)) {
          throw new ConflictException({
            error: ERROR_CODES.CREDIT_BLOCKED,
            message: `On-account portion blocked: ${assessed.reasons[0]}${left.gt(0) ? ` (the supervisor's allowance has ${formatInr(left)} left today)` : ''}. Collect payment, or raise a credit order for supervisor approval.`,
            details: { reasons: assessed.reasons, ...(left.gt(0) ? { allowanceLeftToday: toNumber(left) } : {}) },
          });
        }
        allowance = { amount: above, covered };
      }
    }

    const parts = components.length + (credit.gt(0) ? 1 : 0);
    const paymentMode = parts > 1 ? 'SPLIT' : credit.gt(0) ? 'CREDIT' : components[0]?.mode ?? 'CASH';
    const nonCash = components.filter((c) => c.mode !== 'CASH').map((c) => ({ mode: c.mode, amount: c.amount, reference: c.reference ?? undefined }));
    const receiptComponents: TenderComponent[] = cashTendered.gt(0) ? [{ mode: 'CASH', amount: toNumber(cashTendered) }, ...nonCash] : nonCash;

    return {
      components,
      paid,
      credit,
      cashComponent,
      cashTendered,
      change: cashTendered.minus(cashComponent),
      paymentMode,
      paymentReference: components.map((c) => c.reference).filter(Boolean).join(', ') || null,
      receiptComponents,
      allowance,
    };
  }

  /** One receipt for what was paid now. An invoice wholly on account has none. */
  /**
   * Everything after the receipt (0.2.0 F5). The receipt stands, so every failure here names the order, whatever it is: without
   * orderId the till cannot tell the sale exists, and a second Confirm would sell it again. A refusal keeps its own code with
   * orderId and orderNo added; any other fault (the database, a lost connection) becomes 500 SALE_IN_PROGRESS, whose message
   * says not to re-enter the sale and how to finish it.
   */
  private async afterReceipt<T>(order: { id: string; orderNo: string }, finish: () => Promise<T>): Promise<T> {
    try {
      return await finish();
    } catch (err) {
      const named = { orderId: order.id, orderNo: order.orderNo };
      if (err instanceof HttpException) {
        const response = err.getResponse();
        const body = typeof response === 'string' ? { message: response } : (response as Record<string, unknown>);
        const details = body.details && typeof body.details === 'object' ? body.details : {};
        throw new HttpException({ ...body, details: { ...details, ...named } }, err.getStatus());
      }
      this.logger.error(`Counter sale ${order.orderNo} failed after its receipt: ${(err as Error)?.message ?? err}`, (err as Error)?.stack);
      throw new InternalServerErrorException({
        error: ERROR_CODES.SALE_IN_PROGRESS,
        message: `${order.orderNo} was not finished after its receipt. Do not re-enter the sale: retry POST /orders/${order.id}/counter-complete`,
        details: named,
      });
    }
  }

  private async mintReceipt(token: string, companyId: string, order: { id: string; customerId: string }, payment: SettledPayment) {
    if (payment.paid.lte(0)) return null;
    return this.customers.recordCounterReceipt(token, companyId, {
      customerId: order.customerId,
      orderId: order.id,
      amount: toNumber(payment.paid),
      components: payment.receiptComponents,
    });
  }

  /**
   * The invoice number from compliance, idempotent on the order. The receipt already exists at this point, so
   * the draft is never deleted here: every failure leaves the sale for POST /orders/:id/counter-complete.
   * A sale brought in from Tally passes `fromTally`: compliance adopts Tally's number and queues no IRN, and the retry is the
   * bring-in itself (tally-bring-in.service.ts decides what a refusal leaves behind).
   */
  async mintInvoice(
    token: string,
    companyId: string,
    order: { id: string; orderNo: string },
    issuedAt: Date,
    fromTally?: { invoiceNo: string },
  ): Promise<GeneratedDocuments> {
    const details = { orderId: order.id, orderNo: order.orderNo };
    const retry = fromTally
      ? 'bring it into the app again from the Tally console, which finishes this order'
      : `retry POST /orders/${order.id}/counter-complete`;
    try {
      return await this.compliance.generateInvoice(token, companyId, { orderId: order.id, issuedAt: issuedAt.toISOString(), fromTally });
    } catch (err) {
      if (err instanceof ServiceUnavailableException) {
        // Timed out or unreachable: the number may exist, and the retry gets the same one
        throw new ServiceUnavailableException({
          error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
          message: `Invoice not confirmed for ${order.orderNo}. Do not re-enter the sale: ${retry}`,
          details,
        });
      }
      if (err instanceof HttpException) {
        const response = err.getResponse() as Record<string, unknown>;
        const refused = response.details && typeof response.details === 'object' ? response.details : {};
        throw new HttpException({ ...response, details: { ...refused, ...details } }, err.getStatus());
      }
      throw err;
    }
  }

  /**
   * Completes the sale: the order, its audit entry and the events in one transaction. counter_completed takes the stock in the
   * godown; charged_to_account puts the part on account on the customer's ledger. The part on account is due by the customer's
   * terms from the invoice date (invoiceDueDate, the same helper as a trip release), stored and sent in both events. A sale brought
   * in from Tally (origin TALLY, D2-40): both events say so (fromTally, tallyMasterId), tallyBroughtInAt is stamped, and `tally`
   * (its voucher) words the audit note.
   */
  async complete(
    order: OrderWithItems,
    actor: Actor,
    payment: SettledPayment,
    receipt: { id: string; receiptNo: string | null } | null,
    invoice: GeneratedDocuments,
    issuedAt: Date,
    customer: CustomerCreditSnapshot,
    action: 'COUNTER_SALE' | 'COUNTER_COMPLETE' | 'BROUGHT_IN_FROM_TALLY',
    tally?: { masterId: number; voucherNo: string | null },
  ): Promise<OrderWithItems> {
    const now = new Date();
    const onAccount = payment.credit.gt(0);
    // The sale completes at once: the invoice may still wait for Tally's number (0.2.0 step 4-2), and so may the receipt (4-3)
    const note = tally
      ? `Invoice ${invoiceText(invoice.invoiceNo)} brought in from Tally (voucher ${tally.voucherNo ?? 'with no number'}, master id ${tally.masterId}), on account; no IRN: any IRN is Tally's business`
      : `Invoice ${invoiceText(invoice.invoiceNo)}${receipt ? `, receipt ${invoiceText(receipt.receiptNo)}` : ''} (${payment.paymentMode})`;
    // The events' keys stay (fromTally, tallyMasterId); "from Tally" is the order's origin (D2-40, 0.2.0 step 4-4)
    const fromTally = order.origin === RecordOrigin.TALLY;
    const tallyMarks = fromTally ? { fromTally: true, tallyMasterId: order.tallyMasterId ?? tally?.masterId ?? null } : {};
    return this.prisma.$transaction(async (tx) => {
      // The on-account part the supervisor's allowance lets through is taken now, with the status change. Too little left (another
      // bill took it since settlePayment looked): nothing is completed, as any refusal after the receipt
      const claim = payment.allowance ? await this.claimAllowance(tx, order, payment.allowance.amount, receipt, invoice) : null;
      // document_minted may have arrived already: the document date it stamped wins over this attempt's, and so does its number
      const stamped = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { invoicedAt: true, invoiceDate: true } });
      const invoicedAt = stamped.invoicedAt ?? issuedAt;
      // The invoice's business date, stored once (P9): the minted document's when it came first, else this moment's
      const invoiceDate = stamped.invoiceDate ? fromDbDate(stamped.invoiceDate) : businessDateOf(invoicedAt);
      // The part on account is due by the customer's terms from the invoice date (D-C1); nothing on account, no due date
      const due = onAccount ? invoiceDueDate(customer, invoicedAt, issuedAt) : null;
      await this.lifecycle.transition(tx, order, OrderStatus.COMPLETED_COUNTER, actor, act(action, note), {
        // A number pending from Tally is never written as null: document_minted may have stamped it meanwhile (0.2.0 step 4-2)
        ...(invoice.invoiceNo ? { invoiceNo: invoice.invoiceNo } : {}),
        invoicedAt,
        invoiceDate: toDbDate(invoiceDate),
        ...(invoice.einvoice ? { einvoice: invoice.einvoice as Prisma.InputJsonValue } : {}),
        ...(invoice.ewayBill ? { ewayBill: invoice.ewayBill as Prisma.InputJsonValue } : {}),
        completedAt: now,
        completedBy: actor.id,
        releasedAt: now,
        receiptId: receipt?.id ?? null,
        receiptNo: receipt?.receiptNo ?? null,
        amountReceived: payment.paid,
        creditAmount: payment.credit,
        dueDate: due?.dbDate ?? null,
        ...(action !== 'COUNTER_COMPLETE' ? { creditStatus: onAccount ? CreditStatus.APPROVED : null } : {}),
        // Passed under the allowance: blocked and let through, not an override
        ...(claim ? { creditStatus: CreditStatus.OVERRIDDEN, creditAllowanceId: claim.allowanceId, creditAllowanceAmount: payment.allowance!.covered.plus(claim.amount) } : {}),
        ...(fromTally ? { tallyBroughtInAt: now } : {}),
        paymentMode: payment.paymentMode,
        paymentReference: payment.paymentReference,
        paymentComponents: payment.components as unknown as Prisma.InputJsonArray,
        cashTendered: payment.cashTendered,
        changeReturned: payment.change,
      });
      if (claim) await this.allowances.record(tx, claim, { id: order.id, customerName: customer.name }, OrderStatus.COMPLETED_COUNTER, actor);
      const einvoice = invoice.einvoice as { irn?: string | null; ackNo?: string | null } | null | undefined;
      if (einvoice?.irn) {
        const detail = `${invoiceText(invoice.invoiceNo)}: IRN ${einvoice.irn.slice(0, 12)}…, Ack ${einvoice.ackNo ?? ''}`;
        await this.lifecycle.audit(tx, order.id, OrderStatus.COMPLETED_COUNTER, OrderStatus.COMPLETED_COUNTER, actor, act('EINVOICE_GENERATED', detail));
      }
      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });

      // Godown deducts stock immediately for counter sales
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_COUNTER_COMPLETED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        invoiceNo: row.invoiceNo,
        // The invoice's business date as stored (P9): the counter invoice e-mail shows it, never a day worked out again
        invoiceDate,
        receiptNo: row.receiptNo,
        customerId: row.customerId,
        grandTotal: toNumber(row.grandTotal),
        creditAmount: toNumber(row.creditAmount),
        // YYYY-MM-DD when a part is on account, else null: the counter invoice e-mail shows it
        dueDate: due?.dueDate ?? null,
        billingOwnerId: row.billingOwnerId,
        completedBy: actor.id,
        items: eventItems(row.items),
        // Sold from the shelf now, not from a pick: a card an earlier submit of this draft left holds nothing of the sale
        instant: action !== 'COUNTER_COMPLETE',
        ...tallyMarks,
      });
      // The lines billed off their list or customer rate, now that the sale is invoiced (A9): never at submit
      await this.lifecycle.publishInvoiceRates(tx, row, { invoiceNo: row.invoiceNo, invoiceDate }, actor.id);
      if (onAccount) {
        await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CHARGED_TO_ACCOUNT, row.id, {
          orderId: row.id,
          orderNo: row.orderNo,
          companyId: row.companyId,
          customerId: row.customerId,
          invoiceNo: row.invoiceNo,
          amount: toNumber(payment.credit),
          // The bill's moment, and its date: the invoice date, the same day the due date counts from (D-C1)
          billedAt: invoicedAt.toISOString(),
          invoiceDate,
          dueDate: due!.dueDate,
          tripId: null,
          ...tallyMarks,
        });
      }
      return row;
    });
  }

  /** Locks the order, then takes `amount` from the customer's allowance; refuses the completion when too little is left. */
  private async claimAllowance(
    tx: Prisma.TransactionClient,
    order: OrderWithItems,
    amount: Prisma.Decimal,
    receipt: { receiptNo: string | null } | null,
    invoice: GeneratedDocuments,
  ) {
    await this.lifecycle.lock(tx, order);
    const claim = await this.allowances.claim(tx, order.companyId, order.customerId, amount);
    if (claim) return claim;
    throw new ConflictException({
      error: ERROR_CODES.CREDIT_BLOCKED,
      message: `On-account portion blocked: another bill used the supervisor's allowance for ${order.customerName} meanwhile. ${order.orderNo} is not completed; invoice ${invoiceText(invoice.invoiceNo)}${receipt ? ` and receipt ${invoiceText(receipt.receiptNo)}` : ''} stand. Do not re-enter the sale: collect the amount or get the supervisor's approval, then retry POST /orders/${order.id}/counter-complete.`,
      details: { orderId: order.id, orderNo: order.orderNo, invoiceNo: invoice.invoiceNo, receiptNo: receipt?.receiptNo ?? null },
    });
  }
}

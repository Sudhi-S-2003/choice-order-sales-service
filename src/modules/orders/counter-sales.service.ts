import { BadRequestException, Injectable, ConflictException, HttpException, ServiceUnavailableException, Logger } from '@nestjs/common';
import { CreditStatus, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerClient, TenderComponent } from '../../infrastructure/clients/customer.client';
import { ComplianceClient, GeneratedDocuments } from '../../infrastructure/clients/compliance.client';
import { CustomerCreditSnapshot, CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { act, OrderLifecycleService, Actor } from './order-lifecycle.service';
import { OrderPricingService } from './order-pricing.service';
import { assertCustomerInBook, channelAuditNote, channelPriceLevel, resolveOrderChannel } from './channel-policy';
import { assessCredit } from './credit-policy';
import { OrdersService } from './orders.service';
import { CounterSaleDto, CounterPaymentDto, ListOrderReceiptsQueryDto } from './dto/order.dto';
import { pageOrCursor } from '../../common/dto/keyset-list';
import { dateRange, searchAcross } from '../../common/dto/list-query';
import {
  COUNTER_COMPLETABLE_STATUSES,
  ERROR_CODES,
  KAFKA_EVENTS,
  seriesPrefixFor,
} from '../../common/constants/business.constants';
import { dec, formatInr, toNumber, ZERO } from '../../common/utils/money.util';
import { businessDate, toDbDate } from '../../common/utils/date.util';
import { eventItems, OrderWithItems, toOrderView } from './order-view.mapper';
import { NO_DISCOUNT, resolveDiscount } from './price-check';

const TOLERANCE = new Prisma.Decimal('0.005');
const DAY_MS = 24 * 60 * 60 * 1000;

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
  ) {}

  /**
   * Counter sale: bypasses the picking queue, takes the RCT receipt, then the invoice from compliance, and
   * emits counter_completed so the godown deducts stock immediately. The receipt comes first: a refused receipt
   * deletes the draft, which must happen before a statutory number exists for it.
   */
  async counterSale(actor: Actor, token: string, companyId: string, dto: CounterSaleDto) {
    const input = dto.order;
    const customer = await this.customerReader.getCreditSnapshot(input.customerId);
    assertCustomerInBook(customer, companyId);
    const channel = resolveOrderChannel(customer, input.channel, input.channelReason);
    const seriesPrefix = seriesPrefixFor(companyId, channel.channel);
    const { companyStateCode } = await this.settings.getSettings(companyId);
    const stateCode = customer.stateCode || companyStateCode;
    const isInterState = stateCode !== companyStateCode;

    const priceLevel = input.priceLevel ?? channelPriceLevel(customer, channel.channel);
    const discount = resolveDiscount(NO_DISCOUNT, input);
    const { lines, totals, check } = await this.pricing.priceOrder(
      { companyId, customerId: input.customerId, priceLevel, isInterState, discount },
      input.items,
    );
    this.orders.assertPriceReasons(check);
    // An instant sale cannot wait for the supervisor
    if (check.needsApproval) {
      throw new ConflictException({
        error: ERROR_CODES.PRICE_APPROVAL_NEEDED,
        message: `This sale needs the supervisor's price approval (${check.holdReasons.join('; ')}). Submit it as a counter pickup instead; it is billed at the counter once approved.`,
        details: { holdReasons: check.holdReasons },
      });
    }
    await this.pricing.assertStock(lines.map((l) => ({ ...l, qty: l.requestedQty })));
    const payment = await this.settlePayment(totals.grandTotal, dto.payment, customer, { creditOverrideApproved: false, creditApprovedAmount: null });

    const draft = await this.prisma.$transaction(async (tx) => {
      const orderNo = await this.lifecycle.nextOrderNo(tx, companyId);
      const created = await tx.salesOrder.create({
        data: {
          companyId,
          orderNo,
          channel: channel.channel,
          channelReason: channel.reason,
          seriesPrefix,
          sisterCompany: customer.sisterCompany,
          customerId: input.customerId,
          customerName: customer.name,
          customerGstin: customer.gstin,
          billingAgentId: actor.id,
          billingOwnerId: actor.id,
          priceLevel,
          status: OrderStatus.DRAFT,
          priority: input.priority,
          wantedBy: toDbDate(businessDate()),
          // Marks a counter sale in flight: POST /orders/:id/counter-complete may finish it after a timeout
          paymentComponents: payment.components as unknown as Prisma.InputJsonArray,
          deliveryRequired: false,
          placeOfSupply: stateCode,
          isInterState,
          ...this.orders.totalsData(totals),
          discountReason: discount.reason,
          discountNote: discount.note,
          paymentMode: 'CASH',
          creditReasons: [],
          items: { create: lines.map((l) => this.orders.itemData(l, true)) },
        },
        include: { items: true },
      });
      if (discount.change) {
        await this.lifecycle.audit(tx, created.id, OrderStatus.DRAFT, OrderStatus.DRAFT, actor, act('DISCOUNT_SET', `${orderNo}: ${discount.change}`));
      }
      if (channel.reason) {
        await this.lifecycle.audit(tx, created.id, OrderStatus.DRAFT, OrderStatus.DRAFT, actor, channelAuditNote(customer, channel, seriesPrefix, orderNo));
      }
      await this.orders.auditRateOverrides(tx, created, OrderStatus.DRAFT, check, priceLevel, actor, true);
      return created;
    });

    let receipt: { id: string; receiptNo: string } | null;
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
      // No receipt means no sale: drop the provisional draft so nothing half-done remains
      await this.prisma.salesOrder.delete({ where: { id: draft.id } }).catch((e) =>
        this.logger.error(`Failed to roll back counter draft ${draft.orderNo}: ${e.message}`),
      );
      throw err;
    }

    // The draft's date on every attempt, so a retry cannot move the document to another GST month
    const invoice = await this.mintInvoice(token, companyId, draft, draft.createdAt);
    const completed = await this.complete(draft, actor, payment, receipt, invoice, draft.createdAt, customer, 'COUNTER_SALE');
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
    // A sale brought in from Tally keeps Tally's number and takes no IRN: only repeating the bring-in finishes it
    if (order.tallyMasterId != null) {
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

    // Read before the transaction: credit days and the on-account check
    const customer = await this.customerReader.getCreditSnapshot(order.customerId);
    const payment = await this.settlePayment(order.grandTotal, dto, customer, order);
    const receipt = await this.mintReceipt(token, companyId, order, payment);

    const issuedAt = saleInFlight ? order.createdAt : new Date();
    const invoice = await this.mintInvoice(token, companyId, order, issuedAt);
    const completed = await this.complete(order, actor, payment, receipt, invoice, issuedAt, customer, saleInFlight ? 'COUNTER_SALE' : 'COUNTER_COMPLETE');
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

  async listReceipts(companyId: string, query: ListOrderReceiptsQueryDto) {
    const where: Prisma.SalesOrderWhereInput = { companyId, receiptNo: { not: null } };
    if (query.customerId) where.customerId = query.customerId;
    if (query.paymentMode) where.paymentMode = query.paymentMode;
    if (query.channel) where.channel = query.channel;
    // completedAt is set with receiptNo by complete() and never cleared, so a receipt always has it: the sort is not nullable,
    // and IS NOT NULL (or the date range) lets the [companyId, completedAt desc, id desc] index skip every order never completed
    where.completedAt = dateRange(query.from, query.to) ?? { not: null };
    const or = searchAcross(query.search, ['receiptNo', 'orderNo', 'invoiceNo', 'customerName']);
    if (or) where.OR = or;
    // page or cursor on (completedAt, id); the index is [companyId, completedAt desc, id desc] (AGENT.md §3.3)
    const { rows: orders, pagination, nextCursor } = await pageOrCursor(
      query,
      { sortBy: query.sortBy, sortOrder: query.sortOrder, nullable: false, date: true },
      where,
      (args) => this.prisma.salesOrder.findMany(args),
      (w) => this.prisma.salesOrder.count({ where: w }),
    );

    const items = orders.map((o) => {
      const components = Array.isArray(o.paymentComponents) ? (o.paymentComponents as Array<{ mode?: string }>) : [];
      const modes = [...new Set(components.map((c) => c?.mode).filter(Boolean))];
      return {
        id: o.receiptId,
        receiptNo: o.receiptNo,
        orderId: o.id,
        orderNo: o.orderNo,
        invoiceNo: o.invoiceNo,
        customerId: o.customerId,
        customerName: o.customerName,
        amount: toNumber(o.amountReceived),
        mode: modes.length > 1 ? 'SPLIT' : modes[0] ?? null,
        paymentComponents: components,
        changeReturned: o.changeReturned === null ? 0 : toNumber(o.changeReturned),
        issuedBy: o.completedBy ?? o.billingOwnerId ?? o.billingAgentId,
        createdAt: (o.completedAt ?? o.updatedAt).toISOString(),
      };
    });
    return { items, pagination, nextCursor };
  }

  /**
   * Invoice Total = Cash + UPI + Card + Bank + Cheque + Credit. Change comes only out of cash. An on-account part needs a
   * credit facility and must pass the credit check, unless the supervisor's override already covers it.
   */
  private async settlePayment(
    grandTotal: Prisma.Decimal,
    payment: CounterPaymentDto,
    customer: CustomerCreditSnapshot,
    override: { creditOverrideApproved: boolean; creditApprovedAmount: Prisma.Decimal | null },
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

    if (credit.gt(0)) {
      if (customer.creditLimit.lte(0)) {
        throw new BadRequestException({ error: ERROR_CODES.NO_CREDIT, message: `${customer.name} has no credit facility; collect the full amount.` });
      }
      const assessed = assessCredit(customer, await this.settings.getSettings(customer.companyId), credit, 'CREDIT');
      const covered = override.creditOverrideApproved && override.creditApprovedAmount !== null && credit.lte(override.creditApprovedAmount);
      if (assessed.stage === 'BLOCK' && !covered) {
        throw new ConflictException({
          error: ERROR_CODES.CREDIT_BLOCKED,
          message: `On-account portion blocked: ${assessed.reasons[0]}. Collect payment, or raise a credit order for supervisor approval.`,
          details: { reasons: assessed.reasons },
        });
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
    };
  }

  /** One receipt for what was paid now. An invoice wholly on account has none. */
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
   * godown; charged_to_account puts the part on account on the customer's ledger. `tally` marks a sale brought in from Tally:
   * both events say so (fromTally, tallyMasterId) and tallyBroughtInAt is stamped.
   */
  async complete(
    order: OrderWithItems,
    actor: Actor,
    payment: SettledPayment,
    receipt: { id: string; receiptNo: string } | null,
    invoice: GeneratedDocuments,
    issuedAt: Date,
    customer: CustomerCreditSnapshot,
    action: 'COUNTER_SALE' | 'COUNTER_COMPLETE' | 'BROUGHT_IN_FROM_TALLY',
    tally?: { masterId: number; voucherNo: string | null },
  ): Promise<OrderWithItems> {
    const now = new Date();
    const onAccount = payment.credit.gt(0);
    const dueDate = onAccount ? new Date(toDbDate(businessDate(issuedAt)).getTime() + customer.creditDays * DAY_MS) : null;
    const note = tally
      ? `Invoice ${invoice.invoiceNo} brought in from Tally (voucher ${tally.voucherNo ?? 'with no number'}, master id ${tally.masterId}), on account; no IRN: any IRN is Tally's business`
      : `Invoice ${invoice.invoiceNo}${receipt ? `, receipt ${receipt.receiptNo}` : ''} (${payment.paymentMode})`;
    const origin = tally ? { fromTally: true, tallyMasterId: tally.masterId } : {};
    return this.prisma.$transaction(async (tx) => {
      // document_minted may have arrived already: the document date it stamped wins over this attempt's
      const { invoicedAt } = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, select: { invoicedAt: true } });
      await this.lifecycle.transition(tx, order, OrderStatus.COMPLETED_COUNTER, actor, act(action, note), {
        invoiceNo: invoice.invoiceNo,
        invoicedAt: invoicedAt ?? issuedAt,
        ...(invoice.einvoice ? { einvoice: invoice.einvoice as Prisma.InputJsonValue } : {}),
        ...(invoice.ewayBill ? { ewayBill: invoice.ewayBill as Prisma.InputJsonValue } : {}),
        completedAt: now,
        completedBy: actor.id,
        releasedAt: now,
        receiptId: receipt?.id ?? null,
        receiptNo: receipt?.receiptNo ?? null,
        amountReceived: payment.paid,
        creditAmount: payment.credit,
        dueDate,
        ...(action !== 'COUNTER_COMPLETE' ? { creditStatus: onAccount ? CreditStatus.APPROVED : null } : {}),
        ...(tally ? { tallyBroughtInAt: now } : {}),
        paymentMode: payment.paymentMode,
        paymentReference: payment.paymentReference,
        paymentComponents: payment.components as unknown as Prisma.InputJsonArray,
        cashTendered: payment.cashTendered,
        changeReturned: payment.change,
      });
      const einvoice = invoice.einvoice as { irn?: string | null; ackNo?: string | null } | null | undefined;
      if (einvoice?.irn) {
        const detail = `${invoice.invoiceNo}: IRN ${einvoice.irn.slice(0, 12)}…, Ack ${einvoice.ackNo ?? ''}`;
        await this.lifecycle.audit(tx, order.id, OrderStatus.COMPLETED_COUNTER, OrderStatus.COMPLETED_COUNTER, actor, act('EINVOICE_GENERATED', detail));
      }
      const row = await tx.salesOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });

      // Godown deducts stock immediately for counter sales
      await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_COUNTER_COMPLETED, row.id, {
        orderId: row.id,
        orderNo: row.orderNo,
        invoiceNo: row.invoiceNo,
        receiptNo: row.receiptNo,
        customerId: row.customerId,
        grandTotal: toNumber(row.grandTotal),
        creditAmount: toNumber(row.creditAmount),
        billingOwnerId: row.billingOwnerId,
        completedBy: actor.id,
        items: eventItems(row.items),
        ...origin,
      });
      if (onAccount) {
        await this.lifecycle.publish(tx, KAFKA_EVENTS.ORDER_CHARGED_TO_ACCOUNT, row.id, {
          orderId: row.id,
          orderNo: row.orderNo,
          companyId: row.companyId,
          customerId: row.customerId,
          invoiceNo: row.invoiceNo,
          amount: toNumber(payment.credit),
          billedAt: issuedAt.toISOString(),
          dueDate: dueDate!.toISOString().slice(0, 10),
          tripId: null,
          ...origin,
        });
      }
      return row;
    });
  }
}

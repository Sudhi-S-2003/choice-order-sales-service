import { BadRequestException, ConflictException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { OrderPriority, OrderStatus, Prisma, RecordOrigin, SalesChannel } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerCreditSnapshot, CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { ComplianceSettingsReaderService } from '../../infrastructure/readers/compliance-settings-reader.service';
import { InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { CHANNEL_LABEL, ERROR_CODES, seriesPrefixFor } from '../../common/constants/business.constants';
import { BUSINESS_ZONE, businessDateOf, businessToday, isRealDate, parseBusinessDate, toDbDate } from '../../common/utils/date.util';
import { financialYearOf } from '../../common/utils/financial-year.util';
import { lineAmounts, OrderTotals } from '../../common/utils/gst-calc.util';
import { PRICE_DECIMALS } from '../../common/utils/customer-price.util';
import { dec, formatInr, ZERO } from '../../common/utils/money.util';
import { act, Actor, OrderLifecycleService } from './order-lifecycle.service';
import { OrderPricingService, PricedLine } from './order-pricing.service';
import { OrdersService } from './orders.service';
import { CounterSalesService, SettledPayment } from './counter-sales.service';
import { assertCustomerInBook, channelAuditNote, channelPriceLevel, OrderChannel, resolveOrderChannel, placeOfSupplyOf } from './channel-policy';
import { NO_DISCOUNT, PriceCheck } from './price-check';
import { OrderWithItems } from './order-view.mapper';
import { TallyBringInDto } from './dto/order.dto';

const TOLERANCE = new Prisma.Decimal('0.005');

/** Why a bring-in is refused, as details.reason. The message is the demo's plain words. */
export const BRING_IN_REASONS = {
  NUMBER_USED: 'NUMBER_USED',
  UNKNOWN_PARTY: 'UNKNOWN_PARTY',
  UNKNOWN_ITEM: 'UNKNOWN_ITEM',
  NO_QUANTITY: 'NO_QUANTITY',
  QUANTITY_NOT_HELD: 'QUANTITY_NOT_HELD',
  RATE_NOT_HELD: 'RATE_NOT_HELD',
  STOCK_SHORT: 'STOCK_SHORT',
  TOTAL_DIFFERS: 'TOTAL_DIFFERS',
  FUTURE_DATE: 'FUTURE_DATE',
  STEP_CLOSED: 'STEP_CLOSED',
  // The customer has no state, so no place of supply (0.2.0 D2-48)
  CUSTOMER_STATE_MISSING: 'CUSTOMER_STATE_MISSING',
} as const;

/** 409 BRING_IN_REFUSED: nothing was created. */
export function bringInRefused(message: string, reason: string, details: Record<string, unknown> = {}): ConflictException {
  return new ConflictException({ error: ERROR_CODES.BRING_IN_REFUSED, message, details: { reason, ...details } });
}

/** placeOfSupplyOf as a bring-in refusal: 409 BRING_IN_REFUSED, details.reason CUSTOMER_STATE_MISSING, nothing created. */
function placeOfSupplyOrRefuse(customer: Pick<CustomerCreditSnapshot, 'customerId' | 'name' | 'stateCode'>): string {
  try {
    return placeOfSupplyOf(customer);
  } catch (err) {
    if (!(err instanceof ConflictException)) throw err;
    throw bringInRefused(
      `${customer.name} has no state on the customer master, so the place of supply is not known. Set the customer's state first: nothing was created.`,
      BRING_IN_REASONS.CUSTOMER_STATE_MISSING,
      { customerId: customer.customerId },
    );
  }
}

/**
 * The demo's atOf: a voucher dated today takes the current time; an earlier day, 12:00 on that day in the business zone (contract:
 * Dates), worked out by Temporal so it stays midday on a day of 23 or 25 hours.
 */
export function voucherInstant(voucherDate: string, now: Date = new Date(), zone: string = BUSINESS_ZONE): Date {
  if (voucherDate === businessDateOf(now, zone)) return now;
  return new Date(Temporal.PlainDate.from(parseBusinessDate(voucherDate)).toZonedDateTime({ timeZone: zone, plainTime: '12:00' }).epochMilliseconds);
}

/**
 * 0.2.0 step 5-1: the days of the financial year starting in `fyStart` (financial-year.util.ts), for a `date` column: 1 April
 * inclusive, the next 1 April exclusive. An invoice number is unique within one such year.
 */
export function financialYearDays(fyStart: number): { start: string; end: string } {
  return { start: `${fyStart}-04-01`, end: `${fyStart + 1}-04-01` };
}

/** Wholly on account: no tender, no receipt, the whole total charged to the customer's ledger. */
export function onAccountPayment(total: Prisma.Decimal): SettledPayment {
  return {
    components: [],
    paid: ZERO,
    credit: total,
    cashComponent: ZERO,
    cashTendered: ZERO,
    change: ZERO,
    paymentMode: 'CREDIT',
    paymentReference: null,
    receiptComponents: [],
  };
}

/** The price check's result, for the audit trail: the sale is never held, but what the rules would have said is kept. No cost. */
export function priceCheckNote(check: Pick<PriceCheck, 'needsApproval' | 'holdReasons' | 'missing'>): string {
  const held = check.needsApproval
    ? `the price check would have held it for the supervisor (${check.holdReasons.join('; ')}); not held, as the sale already happened in Tally`
    : 'the price check passed';
  const missing = check.missing.length ? `. Reasons the app would have asked for: ${check.missing.join('; ')}` : '';
  return `${held}${missing}`;
}

interface Plan {
  customer: CustomerCreditSnapshot;
  channel: OrderChannel;
  seriesPrefix: string;
  stateCode: string;
  isInterState: boolean;
  settingsVersion: number;
  priceLevel: string;
  lines: PricedLine[];
  totals: OrderTotals;
  check: PriceCheck;
  at: Date;
}

export type BringInResult = { ok: true; docId?: string; docNo?: string | null } | { docId: string; docNo: string | null; orderId: string; orderNo: string };

/**
 * POST /orders/tally-bring-in (docs/architecture/tally-bring-in-contract.md; demo bringIn.ts bringInSale). A sale entered only in
 * Tally becomes a COMPLETED_COUNTER order wholly on account, with Tally's invoice number, through the counter sale's own clients:
 * compliance adopts the number (fromTally, no IRN, no e-Way Bill), counter_completed takes the stock in the godown and
 * charged_to_account charges the customer. Unlike a counter sale: the number is Tally's, there is no price-check hold and no credit
 * hold (the sale already happened; the price check is audited), stock must be available, and the ERP total must equal Tally's.
 *
 * Partial failure follows the counter sale: the draft is saved first; a compliance timeout keeps it, and repeating the step (same
 * sourceRequestId) finishes it; a definite refusal from compliance deletes it, as a refused receipt does, so nothing remains.
 */
@Injectable()
export class TallyBringInService {
  private readonly logger = new Logger(TallyBringInService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly customerReader: CustomerReaderService,
    private readonly inventory: InventoryReaderService,
    private readonly settings: ComplianceSettingsReaderService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly pricing: OrderPricingService,
    private readonly orders: OrdersService,
    private readonly counterSales: CounterSalesService,
  ) {}

  async bringIn(actor: Actor, token: string, companyId: string, dto: TallyBringInDto): Promise<BringInResult> {
    const existing = await this.findStep(companyId, dto.sourceRequestId);
    if (existing) return this.repeat(actor, token, companyId, dto, existing);

    const plan = await this.check(companyId, dto);
    if (dto.dryRun) return { ok: true };

    let draft: OrderWithItems;
    try {
      draft = await this.createDraft(actor, companyId, dto, plan);
    } catch (err) {
      // The same step raced in: its order is the answer
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const raced = await this.findStep(companyId, dto.sourceRequestId);
        if (raced) return this.repeat(actor, token, companyId, dto, raced);
      }
      throw err;
    }
    return this.finish(actor, token, companyId, dto, draft, plan.customer);
  }

  private findStep(companyId: string, sourceRequestId: string) {
    return this.prisma.salesOrder.findUnique({
      where: { companyId_sourceRequestId: { companyId, sourceRequestId } },
      include: { items: true },
    });
  }

  /** A repeated step returns its first result; a draft left by a compliance timeout is finished. */
  private async repeat(actor: Actor, token: string, companyId: string, dto: TallyBringInDto, order: OrderWithItems): Promise<BringInResult> {
    if (order.status === OrderStatus.COMPLETED_COUNTER) {
      return dto.dryRun
        ? { ok: true, docId: order.id, docNo: order.invoiceNo }
        : { docId: order.id, docNo: order.invoiceNo, orderId: order.id, orderNo: order.orderNo };
    }
    // A brought-in draft (D2-40 origin TALLY) left by a compliance timeout
    if (order.status === OrderStatus.DRAFT && order.origin === RecordOrigin.TALLY) {
      if (dto.dryRun) return { ok: true, docId: order.id };
      const customer = await this.customerReader.getCreditSnapshot(order.customerId);
      return this.finish(actor, token, companyId, dto, order, customer);
    }
    throw bringInRefused(
      `This entry was already brought in as ${order.orderNo}, which is now ${order.status}. Resolve this with a note: nothing was created.`,
      BRING_IN_REASONS.STEP_CLOSED,
      { orderId: order.id, orderNo: order.orderNo, status: order.status },
    );
  }

  /** Every rule, with no write: the dry run is this alone. Reads only, so it belongs before any transaction. */
  async check(companyId: string, dto: TallyBringInDto): Promise<Plan> {
    // A date that is not real (2026-12-99) is the caller's mistake, 400, before it is compared with today: compared first,
    // it answered 409 FUTURE_DATE (found 11 Nov 2026)
    if (!isRealDate(dto.tallyOrigin.voucherDate)) {
      throw new BadRequestException({ error: 'INVALID_DATE', message: `voucherDate ${dto.tallyOrigin.voucherDate} is not a real date` });
    }
    const at = voucherInstant(dto.tallyOrigin.voucherDate);
    const today = businessToday();
    if (dto.tallyOrigin.voucherDate > today) {
      throw bringInRefused(`Tally dates this sale ${dto.tallyOrigin.voucherDate}, after today. Correct the date in Tally first.`, BRING_IN_REASONS.FUTURE_DATE);
    }

    await this.assertNumberFree(companyId, dto.invoiceNo, dto.tallyOrigin.voucherDate);
    const customer = await this.customerOf(companyId, dto.customerId);

    // The voucher type decides the channel; a customer on another channel is billed there with that as the reason
    const reason = dto.channel === customer.channel ? undefined : `Brought in from Tally: the voucher is a ${CHANNEL_LABEL[dto.channel]} sale`;
    const channel = resolveOrderChannel(customer, dto.channel, reason);
    const seriesPrefix = seriesPrefixFor(companyId, channel.channel);
    const { companyStateCode, settingsVersion } = await this.settings.getSettings(companyId);
    // The place of supply is the customer's state, never the company's in its place (0.2.0 D2-48): an empty one refuses the bring-in
    const stateCode = placeOfSupplyOrRefuse(customer);
    const isInterState = stateCode !== companyStateCode;
    const priceLevel = channelPriceLevel(customer, channel.channel as SalesChannel);

    // Items and godowns, then each line's quantity and value, in the demo's order
    const itemIds = [...new Set(dto.lines.map((l) => l.itemId))];
    const catalog = await this.inventory.findCatalogItems(itemIds);
    const godowns = await this.inventory.godownNames(companyId, [...new Set(dto.lines.map((l) => l.godownId))]);
    const quantities: Prisma.Decimal[] = [];
    for (const l of dto.lines) {
      const item = catalog.get(l.itemId);
      if (!item) {
        throw bringInRefused(`"${l.itemId}" is not a product in the app. Add the product first, or resolve this with a note: nothing was created.`, BRING_IN_REASONS.UNKNOWN_ITEM, { itemId: l.itemId });
      }
      if (!godowns.has(l.godownId)) {
        throw bringInRefused(`"${l.godownId}" is not a godown of this company in the app. Add the godown first, or resolve this with a note: nothing was created.`, BRING_IN_REASONS.UNKNOWN_ITEM, { godownId: l.godownId });
      }
      const qty = dec(l.qty).abs();
      if (qty.isZero()) {
        throw bringInRefused(`${item.name}: this line of the Tally sale has no quantity.`, BRING_IN_REASONS.NO_QUANTITY, { itemId: item.id });
      }
      if (qty.decimalPlaces() > item.uomPrecision) {
        throw bringInRefused(
          `${item.name}: Tally has ${qty.toString()} ${item.primaryUom}, but the app sells it in whole ${item.primaryUom}${item.uomPrecision ? ` (at most ${item.uomPrecision} decimals)` : ''}. Correct it in Tally first.`,
          BRING_IN_REASONS.QUANTITY_NOT_HELD,
          { itemId: item.id, qty: l.qty },
        );
      }
      const rate = dec(l.rate);
      const taxable = lineAmounts(qty, rate, item.gstRate, isInterState).taxableAmount;
      const value = l.value === undefined ? qty.times(rate) : dec(l.value).abs();
      if (rate.decimalPlaces() > PRICE_DECIMALS || (l.value !== undefined && taxable.minus(value).abs().gt(TOLERANCE))) {
        throw bringInRefused(
          `${item.name}: Tally's value ${formatInr(value.toDecimalPlaces(2))} is not quantity × a rate the app can hold. Correct it in Tally first.`,
          BRING_IN_REASONS.RATE_NOT_HELD,
          { itemId: item.id, qty: l.qty, rate: l.rate, value: l.value ?? null },
        );
      }
      quantities.push(qty);
    }

    const { lines, totals, check } = await this.pricing.priceOrder(
      { companyId, customerId: customer.customerId, priceLevel, isInterState, discount: NO_DISCOUNT },
      dto.lines.map((l, i) => ({ itemId: l.itemId, godownId: l.godownId, quantity: quantities[i].toNumber(), unitPrice: l.rate })),
    );
    await this.assertStock(companyId, lines, godowns);

    const tallyTotal = dec(dto.tallyTotal);
    if (totals.grandTotal.minus(tallyTotal).abs().gt(TOLERANCE)) {
      throw bringInRefused(
        `The app's arithmetic gives ${formatInr(totals.grandTotal)} for these lines, Tally says ${formatInr(tallyTotal)}: the tax or round-off was changed there. Correct it in Tally first.`,
        BRING_IN_REASONS.TOTAL_DIFFERS,
        { appTotal: totals.grandTotal.toNumber(), tallyTotal: dto.tallyTotal },
      );
    }
    return { customer, channel, seriesPrefix, stateCode, isInterState, settingsVersion, priceLevel, lines, totals, check, at };
  }

  /**
   * A number is used when an order, a compliance document or a customer bill of this book carries it in the sale's financial year.
   * invoiceNo is unique per book (company), as each book has its own series and GSTIN, and per financial year (0.2.0 step 5-1: 1 April
   * to 31 March of the voucher's date; the same number in another year is another invoice). The two cross-service reads fail closed (503).
   */
  private async assertNumberFree(companyId: string, invoiceNo: string, voucherDate: string) {
    const year = financialYearDays(financialYearOf(voucherDate));
    const used = (holder: string | null) =>
      bringInRefused(
        `The app already has invoice ${invoiceNo}${holder ? ` (${holder})` : ''}. Two documents cannot share a number: settle it in Tally, or resolve this with a note.`,
        BRING_IN_REASONS.NUMBER_USED,
        { invoiceNo },
      );
    // On sales_orders_companyId_invoiceNo_invoiceFy_key: the number's few orders, this year's by their invoice date
    const order = await this.prisma.salesOrder.findFirst({
      where: { companyId, invoiceNo, tallyGone: null, invoiceDate: { gte: toDbDate(year.start), lt: toDbDate(year.end) } },
      select: { orderNo: true },
    });
    if (order) throw used(order.orderNo);
    const doc = await this.settings.invoiceDocument(companyId, invoiceNo, year);
    if (doc) throw used(null);
    const bill = await this.customerReader.billWithRef(companyId, invoiceNo, year);
    if (bill) throw used(bill.opening ? 'an opening bill' : 'a customer bill');
  }

  private async customerOf(companyId: string, customerId: string): Promise<CustomerCreditSnapshot> {
    const unknown = () =>
      bringInRefused(`"${customerId}" is not a customer in the app. Add the customer first, or resolve this with a note: nothing was created.`, BRING_IN_REASONS.UNKNOWN_PARTY, { customerId });
    try {
      const customer = await this.customerReader.getCreditSnapshot(customerId);
      assertCustomerInBook(customer, companyId);
      return customer;
    } catch (err) {
      if (err instanceof NotFoundException) throw unknown();
      throw err;
    }
  }

  /** Never negative, never reserved or quarantined: v_item_stock's available is physical less both. */
  private async assertStock(companyId: string, lines: PricedLine[], godowns: Map<string, string>) {
    const needs = new Map<string, { line: PricedLine; qty: Prisma.Decimal }>();
    for (const l of lines) {
      const key = `${l.itemId}|${l.godownId}`;
      const current = needs.get(key);
      needs.set(key, { line: l, qty: (current?.qty ?? ZERO).plus(l.requestedQty) });
    }
    const stock = await this.inventory.availableStock([...new Set(lines.map((l) => l.itemId))]);
    for (const [key, { line, qty }] of needs) {
      const have = stock.get(key) ?? ZERO;
      if (qty.gt(have)) {
        throw bringInRefused(
          `${line.itemName}: Tally has ${qty.toString()} ${line.uom}, but only ${have.toString()} ${line.uom} is available at ${godowns.get(line.godownId) ?? line.godownId}. Sort the stock out first (receive it, or count it), then bring this in.`,
          BRING_IN_REASONS.STOCK_SHORT,
          { companyId, itemId: line.itemId, godownId: line.godownId, requested: qty.toNumber(), available: have.toNumber() },
        );
      }
    }
  }

  /** The provisional order, with its origin, the channel note, the rate overrides and the price check's result. */
  private createDraft(actor: Actor, companyId: string, dto: TallyBringInDto, plan: Plan): Promise<OrderWithItems> {
    const { customer, channel, seriesPrefix, lines, totals, check, priceLevel } = plan;
    const origin = dto.tallyOrigin;
    return this.prisma.$transaction(async (tx) => {
      const orderNo = await this.lifecycle.nextOrderNo(tx, companyId);
      const created = await tx.salesOrder.create({
        data: {
          companyId,
          orderNo,
          channel: channel.channel,
          channelReason: channel.reason,
          seriesPrefix,
          sisterCompany: customer.sisterCompany,
          customerId: customer.customerId,
          customerName: customer.name,
          customerType: customer.customerType,
          customerGstin: customer.gstin,
          billingAgentId: actor.id,
          billingOwnerId: actor.id,
          priceLevel,
          status: OrderStatus.DRAFT,
          priority: OrderPriority.STANDARD,
          wantedBy: toDbDate(origin.voucherDate),
          deliveryRequired: false,
          placeOfSupply: plan.stateCode,
          isInterState: plan.isInterState,
          settingsVersion: plan.settingsVersion,
          ...this.orders.totalsData(totals),
          paymentMode: 'CREDIT',
          creditReasons: [],
          sourceRequestId: dto.sourceRequestId,
          tallyMasterId: origin.masterId,
          tallyVoucherNo: origin.voucherNo?.trim() || null,
          tallyBroughtInBy: actor.id,
          origin: RecordOrigin.TALLY, // D2-40: typed in Tally and brought in
          // The voucher's date, kept on every attempt so a retry cannot move the document to another GST month
          createdAt: plan.at,
          items: { create: lines.map((l) => this.orders.itemData(l, true)) },
        },
        include: { items: true },
      });
      const draft = OrderStatus.DRAFT;
      if (channel.reason) await this.lifecycle.audit(tx, created.id, draft, draft, actor, channelAuditNote(customer, channel, seriesPrefix, orderNo));
      await this.orders.auditRateOverrides(tx, created, draft, check, priceLevel, actor, true);
      await this.lifecycle.audit(
        tx,
        created.id,
        draft,
        draft,
        actor,
        act(
          'BROUGHT_IN_FROM_TALLY',
          `${orderNo}: Tally invoice ${dto.invoiceNo} (voucher ${origin.voucherNo ?? 'with no number'}, master id ${origin.masterId}, dated ${origin.voucherDate}) for ${customer.name}, ${formatInr(totals.grandTotal)} on account; no credit hold; ${priceCheckNote(check)}`,
        ),
      );
      return created;
    });
  }

  /** Compliance adopts Tally's number, then the counter sale's completion takes the stock and charges the customer. */
  private async finish(actor: Actor, token: string, companyId: string, dto: TallyBringInDto, draft: OrderWithItems, customer: CustomerCreditSnapshot): Promise<BringInResult> {
    const invoiceNo = dto.invoiceNo;
    let invoice;
    try {
      invoice = await this.counterSales.mintInvoice(token, companyId, draft, draft.createdAt, { invoiceNo });
    } catch (err) {
      // Not confirmed: the document may exist, so the draft stays and the same step finishes it
      if (err instanceof ServiceUnavailableException) throw err;
      // A definite refusal: no receipt, no invoice and no event exist for the draft, so it goes, and nothing remains
      if (err instanceof HttpException) {
        await this.prisma.salesOrder.delete({ where: { id: draft.id } }).catch((e) => this.logger.error(`Failed to roll back brought-in draft ${draft.orderNo}: ${e.message}`));
      }
      throw err;
    }
    if (invoice.invoiceNo !== invoiceNo) {
      this.logger.error(`Brought-in ${draft.orderNo}: compliance answered ${invoice.invoiceNo}, Tally's number is ${invoiceNo}`);
    }
    const total = draft.grandTotal;
    const completed = await this.counterSales.complete(
      draft,
      actor,
      onAccountPayment(total),
      null,
      invoice,
      draft.createdAt,
      customer,
      'BROUGHT_IN_FROM_TALLY',
      { masterId: draft.tallyMasterId ?? dto.tallyOrigin.masterId, voucherNo: draft.tallyVoucherNo },
    );
    return { docId: completed.id, docNo: completed.invoiceNo, orderId: completed.id, orderNo: completed.orderNo };
  }
}

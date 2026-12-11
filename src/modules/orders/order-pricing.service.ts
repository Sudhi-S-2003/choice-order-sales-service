import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional, UnprocessableEntityException } from '@nestjs/common';
import { DiscountReason, PriceSource, Prisma, RateReason } from '@prisma/client';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { CatalogItem, InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { ProcurementReaderService } from '../../infrastructure/readers/procurement-reader.service';
import { ERROR_CODES, KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { PriceBook } from '../../common/utils/customer-price.util';
import { businessToday } from '../../common/utils/date.util';
import { dec, toNumber, ZERO } from '../../common/utils/money.util';
import { lineAmounts, LineAmounts, orderTotals, OrderTotals } from '../../common/utils/gst-calc.util';
import { OrderLineDto } from './dto/order.dto';
import { batchLabel, CostLine, daysLeft, shelfShortfall, walkLines } from './batch-cost';
import { checkPrices, ChosenBatchFact, ItemFacts, PriceCheck, PriceCheckInput, pricingDefaults, PricingDefaults, DiscountState } from './price-check';

export interface PricedLine extends LineAmounts {
  lineId?: string;
  itemId: string;
  sku: string;
  itemName: string;
  uom: string;
  hsnCode: string;
  godownId: string;
  requestedQty: Prisma.Decimal;
  unitPrice: Prisma.Decimal;
  gstRate: Prisma.Decimal;
  listPrice: Prisma.Decimal | null;
  priceSource: PriceSource;
  priceLabel: string | null;
  rateReason: RateReason | null;
  rateNote: string | null;
  // The batch chosen for the line and the reason a short one needs (A7)
  chosenBatchId: string | null;
  shelfNote: string | null;
}

/** What a set of lines is priced and checked against. */
export interface PricingContext {
  companyId: string;
  customerId: string;
  priceLevel: string;
  isInterState: boolean;
  extraCharges?: Prisma.Decimal.Value;
  discount: DiscountState;
  // The customer's minimum shelf life in days (A7): read at submit, kept on the order for its edits and approval. 0: none
  minShelfLifeDays?: number;
  // An order that may already hold stock (an edit, a resubmitted draft, an approval): its reserved units count as free again
  orderId?: string;
}

/** A line as readFacts costs and judges it. */
type FactLine = CostLine & { chosenBatchId?: string | null };

export interface PricingSettingsView extends PricingDefaults {
  updatedBy: string | null;
  updatedAt: Date | null;
}

export interface StockNeed {
  itemId: string;
  sku: string;
  godownId: string;
  qty: Prisma.Decimal;
}

/**
 * Prices order lines from the inventory catalog view with the GST engine, checks their rates against the price
 * rules and guards stock availability. Every read here belongs before a transaction, never inside one.
 */
@Injectable()
export class OrderPricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryReaderService,
    private readonly customers: CustomerReaderService,
    private readonly procurement: ProcurementReaderService,
    @Optional() private readonly outbox?: OutboxService,
  ) {}

  private readonly logger = new Logger(OrderPricingService.name);

  /** A price level typed on an order is an active one of this book (P6e). What the order has already (`kept`) passes. */
  async assertLevel(companyId: string, typed: string | undefined, kept?: string): Promise<void> {
    if (!typed || typed === kept) return;
    const level = (await this.inventory.priceLevels(companyId)).get(typed);
    if (!level) throw this.levelNotFound(companyId, typed);
    if (!level.active) throw new ConflictException({ error: ERROR_CODES.LEVEL_INACTIVE, message: `The price level ${level.name} is inactive: choose another.`, details: { level: typed } });
  }

  private levelNotFound(companyId: string, code: string) {
    return new NotFoundException({ error: ERROR_CODES.PRICE_LEVEL_NOT_FOUND, message: `There is no price level ${code} in ${companyId}.`, details: { level: code } });
  }

  /**
   * `shelfShort` is, per line, how much the batches with the customer's minimum shelf life left cannot cover beyond plain stock:
   * an instant counter sale cannot wait for an approval, so it is refused for it (A7).
   */
  async priceOrder(ctx: PricingContext, lines: OrderLineDto[]): Promise<{ lines: PricedLine[]; totals: OrderTotals; check: PriceCheck; shelfShort: Prisma.Decimal[] }> {
    const minShelfLifeDays = ctx.minShelfLifeDays ?? 0;
    const { byId, facts, book, costs, chosen, shelfShort } = await this.readFacts(
      ctx.companyId,
      ctx.customerId,
      ctx.priceLevel,
      lines.map((l) => ({ itemId: l.itemId, godownId: l.godownId, quantity: l.quantity, chosenBatchId: l.chosenBatchId ?? null })),
      { minShelfLifeDays, orderId: ctx.orderId },
    );
    await this.assertLines(ctx.companyId, lines, byId);
    const rules = await this.settings(ctx.companyId);
    const check = checkPrices(
      {
        priceLevel: ctx.priceLevel,
        isInterState: ctx.isInterState,
        minShelfLifeDays,
        items: lines.map((l) => ({
          lineId: l.lineId,
          itemId: l.itemId,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          rateReason: l.rateReason,
          rateNote: l.rateNote,
          chosenBatchId: l.chosenBatchId ?? null,
          shelfNote: l.shelfNote,
        })),
        extraCharges: ctx.extraCharges,
        discountAmount: ctx.discount.amount,
        discountReason: ctx.discount.reason,
        discountNote: ctx.discount.note,
      },
      facts,
      rules,
      costs,
      chosen,
      book,
    );
    await this.reportStale(ctx, check);

    const priced = lines.map((l, index) => {
      const item = byId.get(l.itemId)!;
      const requestedQty = dec(l.quantity);
      const unitPrice = dec(l.unitPrice);
      return {
        lineId: l.lineId,
        itemId: item.id,
        sku: item.sku,
        itemName: item.name,
        uom: item.primaryUom,
        hsnCode: item.hsnCode,
        godownId: l.godownId,
        requestedQty,
        unitPrice,
        gstRate: item.gstRate,
        listPrice: check.lines[index].listPrice,
        priceSource: check.lines[index].source,
        priceLabel: check.lines[index].priceLabel,
        rateReason: l.rateReason ?? null,
        rateNote: l.rateNote?.trim() || null,
        chosenBatchId: l.chosenBatchId ?? null,
        // Kept only beside a chosen batch: a note without a choice explains nothing
        shelfNote: l.chosenBatchId ? l.shelfNote?.trim() || null : null,
        ...lineAmounts(requestedQty, unitPrice, item.gstRate, ctx.isInterState),
      };
    });

    const totals = orderTotals(priced, ctx.extraCharges ?? 0, ctx.discount.amount, ctx.isInterState);
    // An invoice for less than nothing is a refund nobody approved, whatever the discount limits say
    if (totals.grandTotal.lt(0)) {
      throw new BadRequestException({ error: 'DISCOUNT_TOO_LARGE', message: 'The discount is larger than the order.' });
    }
    return { lines: priced, totals, check, shelfShort };
  }

  /** The expired lots an order still holds today: nothing of it may be invoiced. */
  expiredPick(companyId: string, orderId: string) {
    return this.inventory.expiredReservedBatches(companyId, orderId, businessToday());
  }

  /** Every line's godown is in this book, and its quantity fits the item's unit: whole bags are never sold in part. */
  private async assertLines(companyId: string, lines: OrderLineDto[], byId: Map<string, CatalogItem>) {
    const godowns = [...new Set(lines.map((l) => l.godownId))];
    const known = await this.inventory.godownsIn(companyId, godowns);
    const unknown = godowns.filter((g) => !known.has(g));
    if (unknown.length > 0) {
      throw new NotFoundException({
        error: ERROR_CODES.GODOWN_NOT_FOUND,
        message: `Godown ${unknown.join(', ')} does not exist in ${companyId}`,
        details: { godownIds: unknown },
      });
    }
    for (const l of lines) {
      const item = byId.get(l.itemId)!;
      if (dec(l.quantity).decimalPlaces() > item.uomPrecision) {
        throw new BadRequestException({
          error: ERROR_CODES.UOM_PRECISION,
          message: `${item.name} is sold in whole ${item.primaryUom}${item.uomPrecision ? ` (max ${item.uomPrecision} decimals)` : ''}.`,
          details: { itemId: item.id, quantity: l.quantity },
        });
      }
    }
  }

  /** The rules run on lines that are not an order yet (no writes). `orderId`: a saved order, whose own reservation counts as free. */
  async check(companyId: string, customerId: string, input: PriceCheckInput, orderId?: string): Promise<PriceCheck> {
    const minShelfLifeDays = input.minShelfLifeDays ?? 0;
    const { facts, book, costs, chosen } = await this.readFacts(
      companyId,
      customerId,
      input.priceLevel,
      input.items.map((l) => ({ itemId: l.itemId, godownId: l.godownId ?? null, quantity: l.quantity, chosenBatchId: l.chosenBatchId ?? null })),
      { minShelfLifeDays, orderId },
    );
    return this.withStopped(companyId, customerId, checkPrices(input, facts, await this.settings(companyId), costs, chosen, book));
  }

  /** A price that is behind while the refresh that covers it is parked says STOPPED: one more read, only when a price is behind. */
  private async withStopped(companyId: string, customerId: string, check: PriceCheck): Promise<PriceCheck> {
    const behind = [...new Set(check.lines.filter((l) => l.priceState !== 'CURRENT').map((l) => l.itemId))];
    if (!behind.length) return check;
    const stopped = await this.customers.stoppedRefreshes(companyId, customerId, behind);
    for (const line of check.lines) if (line.priceState !== 'CURRENT' && stopped.has(line.itemId)) line.priceState = 'STOPPED';
    return check;
  }

  /**
   * An order about to be saved found prices in customer_prices that are behind (P6e): receivables is told, so the saved prices follow
   * at once. The order already has the right ones, so a failure here stops nothing.
   */
  private async reportStale(ctx: PricingContext, check: PriceCheck) {
    const itemIds = [...new Set(check.lines.filter((l) => l.stale).map((l) => l.itemId))];
    if (!itemIds.length || !this.outbox) return;
    try {
      await this.outbox.add(this.prisma, {
        topic: KAFKA_TOPICS.ORDER_LIFECYCLE,
        key: `pricestale:${ctx.customerId}`,
        headers: { eventType: KAFKA_EVENTS.CUSTOMER_PRICE_STALE },
        value: { eventType: KAFKA_EVENTS.CUSTOMER_PRICE_STALE, companyId: ctx.companyId, customerId: ctx.customerId, itemIds },
      });
    } catch (err: any) {
      this.logger.warn(`Stale customer prices not reported: ${err?.code ?? err?.name}`);
    }
  }

  /** The rules run on a saved order, against today's prices and cost, its batch choices and the minimum it was submitted with. */
  checkSavedOrder(order: {
    id: string;
    companyId: string;
    customerId: string;
    priceLevel: string;
    isInterState: boolean;
    minShelfLifeDays: number;
    extraCharges: Prisma.Decimal;
    discountAmount: Prisma.Decimal;
    discountReason: DiscountReason | null;
    discountNote: string | null;
    items: Array<{
      id: string;
      itemId: string;
      godownId: string;
      requestedQty: Prisma.Decimal;
      unitPrice: Prisma.Decimal;
      rateReason: RateReason | null;
      rateNote: string | null;
      chosenBatchId: string | null;
      shelfNote: string | null;
    }>;
  }): Promise<PriceCheck> {
    return this.check(
      order.companyId,
      order.customerId,
      {
        priceLevel: order.priceLevel,
        isInterState: order.isInterState,
        minShelfLifeDays: order.minShelfLifeDays,
        items: order.items.map((l) => ({
          lineId: l.id,
          itemId: l.itemId,
          godownId: l.godownId,
          quantity: l.requestedQty,
          unitPrice: l.unitPrice,
          rateReason: l.rateReason,
          rateNote: l.rateNote,
          chosenBatchId: l.chosenBatchId,
          shelfNote: l.shelfNote,
        })),
        extraCharges: order.extraCharges,
        discountAmount: order.discountAmount,
        discountReason: order.discountReason,
        discountNote: order.discountNote,
      },
      order.id,
    );
  }

  /**
   * One batch judged as a line's chosen batch would be (found for this item and godown, its label and days left), never its cost:
   * the batch the godown picked, before billing takes it ("Use batch X", A7).
   */
  async batchFact(companyId: string, line: { itemId: string; godownId: string }, batchId: string): Promise<ChosenBatchFact> {
    const today = businessToday();
    const rows = await this.inventory.batchCosts(companyId, [line.itemId], today, [batchId]);
    const b = rows.find((x) => x.batchId === batchId && x.itemId === line.itemId && x.godownId === line.godownId);
    return b
      ? { batchId, found: true, label: batchLabel(b.batchNumber, b.lot), expiryDate: b.expiryDate, daysLeft: daysLeft(b.expiryDate, today) }
      : { batchId, found: false, label: null, expiryDate: null, daysLeft: null };
  }

  /** This company's price rules. A missing row means the defaults. */
  async settings(companyId: string): Promise<PricingSettingsView> {
    const row = await this.prisma.pricingSettings.findUnique({ where: { companyId } });
    return row
      ? {
          rateCutHoldPct: row.rateCutHoldPct,
          minMarginPct: row.minMarginPct,
          discountLimitAmount: row.discountLimitAmount,
          discountLimitPct: row.discountLimitPct,
          discountLedger: row.discountLedger,
          freightLedger: row.freightLedger,
          updatedBy: row.updatedBy,
          updatedAt: row.updatedAt,
        }
      : { ...pricingDefaults(companyId), updatedBy: null, updatedAt: null };
  }

  /**
   * The catalog, the prices in force, the customer's own prices and each line's cost. A price that cannot be read is a 503,
   * because rates cannot be checked without it. A line's cost is the weighted cost of the batches allocation would take
   * (v_batch_costs, one read for every item; batch-cost.ts). Only a line no batch with stock can serve falls back, to
   * v_item_last_cost, then v_item_cost, and an outage in procurement then means the item master's rate: it must not stop
   * billing. Order-sales stores none of this: cost leaves here only in the price check, for pricing:cost_view holders.
   * A7: the walk takes each line's chosen batch first and skips the other batches short of the customer's minimum; an order that
   * already holds stock (`orderId`) has its reserved units added back (v_order_reserved_batches), as allocation releases them
   * before it re-reserves. Each chosen batch is judged from the same read: found for this item and godown, its days left.
   */
  private async readFacts(companyId: string, customerId: string, priceLevel: string, lines: FactLine[], opts: { minShelfLifeDays: number; orderId?: string }) {
    const itemIds = [...new Set(lines.map((l) => l.itemId))];
    const [byId, reserved] = await Promise.all([
      this.inventory.findCatalogItems(itemIds),
      opts.orderId ? this.inventory.orderReservedBatches(companyId, opts.orderId) : Promise.resolve([]),
    ]);

    const missing = itemIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new NotFoundException({
        error: ERROR_CODES.ITEM_NOT_FOUND,
        message: `Unknown or inactive catalog items: ${missing.join(', ')}`,
        details: { itemIds: missing },
      });
    }

    // The Indian business date: a batch is expired from its expiry day
    const today = businessToday();
    const held = new Map<string, Prisma.Decimal>();
    for (const r of reserved) held.set(r.batchId, (held.get(r.batchId) ?? ZERO).plus(r.reservedQty));
    const chosenIds = lines.flatMap((l) => (l.chosenBatchId ? [l.chosenBatchId] : []));
    const [levels, levelPrices, customer, batches, masterCosts, lastCosts] = await Promise.all([
      this.inventory.priceLevels(companyId),
      this.inventory.itemPrices(companyId, itemIds),
      this.customers.customerPrices(companyId, customerId, itemIds, today),
      this.inventory.batchCosts(companyId, itemIds, today, [...new Set([...chosenIds, ...held.keys()])]),
      this.inventory.itemCosts(companyId, itemIds),
      this.procurement.lastCosts(companyId, itemIds),
    ]);

    if (!levels.has(priceLevel)) throw this.levelNotFound(companyId, priceLevel);
    // Only a customer with a rule on a brand or a category costs one more read
    const scopes = [...new Set(customer.rules.flatMap((r) => (r.scopeId ? [r.scopeId] : [])))];
    const survivors = scopes.length ? await this.inventory.mergedInto(scopes) : new Map<string, string>();
    const book: PriceBook = { levels, rules: customer.rules.map((r) => ({ ...r, scopeId: r.scopeId && (survivors.get(r.scopeId) ?? r.scopeId) })), day: today, customer: customer.customer };

    const facts = new Map<string, ItemFacts>(
      itemIds.map((id) => {
        const item = byId.get(id)!;
        const own = customer.prices.get(id) ?? null;
        return [
          id,
          {
            itemId: id,
            name: item.name,
            gstRate: item.gstRate,
            mrp: item.mrp,
            levelPrices: levelPrices.get(id) ?? {},
            brandId: item.brandId ?? null,
            categoryId: item.categoryId ?? null,
            customerPrice: own?.row ?? null,
            dormant: item.dormant,
            customerNote: own && { source: own.source, sampleCount: own.sampleCount, lastDate: own.lastDate, levelLabel: own.levelLabel },
          },
        ];
      }),
    );
    const itemCost = (id: string) => {
      const last = lastCosts?.get(id);
      return last && last.gt(0) ? last : masterCosts.get(id) ?? ZERO;
    };
    const costLines: CostLine[] = lines.map((l) => ({ ...l, choice: { chosenBatchId: l.chosenBatchId ?? null, minShelfLifeDays: opts.minShelfLifeDays } }));
    const costs = walkLines(costLines, batches, today, held).map((walk, index) => walk.cost ?? itemCost(lines[index].itemId));
    const chosen: Array<ChosenBatchFact | null> = lines.map((l) => {
      if (!l.chosenBatchId) return null;
      const b = batches.find((x) => x.batchId === l.chosenBatchId && x.itemId === l.itemId && (!l.godownId || x.godownId === l.godownId));
      return b
        ? { batchId: b.batchId, found: true, label: batchLabel(b.batchNumber, b.lot), expiryDate: b.expiryDate, daysLeft: daysLeft(b.expiryDate, today) }
        : { batchId: l.chosenBatchId, found: false, label: null, expiryDate: null, daysLeft: null };
    });
    return { byId, facts, book, costs, chosen, shelfShort: shelfShortfall(costLines, batches, today, held) };
  }

  /**
   * Rejects the order when any item/godown needs more than the godown has available.
   * Quantities already reserved by this order are passed as `alreadyReserved` so edits only
   * check the increase. This is a pre-check: the godown's reservation is the final word.
   */
  async assertStock(needs: StockNeed[], alreadyReserved = new Map<string, Prisma.Decimal>()) {
    if (needs.length === 0) return;

    const grouped = new Map<string, StockNeed>();
    for (const n of needs) {
      const key = `${n.itemId}|${n.godownId}`;
      const current = grouped.get(key);
      grouped.set(key, current ? { ...current, qty: current.qty.plus(n.qty) } : { ...n });
    }

    const stock = await this.inventory.availableStock([...new Set(needs.map((n) => n.itemId))]);
    const shortages: Array<{ itemId: string; sku: string; godownId: string; requested: number; available: number }> = [];

    for (const [key, need] of grouped) {
      const additional = need.qty.minus(alreadyReserved.get(key) ?? ZERO);
      if (additional.lte(0)) continue;

      const available = stock.get(key) ?? ZERO;
      if (additional.gt(available)) {
        shortages.push({
          itemId: need.itemId,
          sku: need.sku,
          godownId: need.godownId,
          requested: toNumber(additional),
          available: toNumber(available),
        });
      }
    }

    if (shortages.length > 0) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.ORDER_INSUFFICIENT_STOCK,
        message: `Requested quantity exceeds available stock for ${shortages.map((s) => `${s.sku}@${s.godownId}`).join(', ')}`,
        details: { shortages },
      });
    }
  }
}

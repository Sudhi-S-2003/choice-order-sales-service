import { BadRequestException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { DiscountReason, PriceSource, Prisma, RateReason, PriceLevel } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CustomerReaderService } from '../../infrastructure/readers/customer-reader.service';
import { CatalogItem, InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { ProcurementReaderService } from '../../infrastructure/readers/procurement-reader.service';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { dec, toNumber, ZERO } from '../../common/utils/money.util';
import { lineAmounts, LineAmounts, orderTotals, OrderTotals } from '../../common/utils/gst-calc.util';
import { OrderLineDto } from './dto/order.dto';
import { checkPrices, ItemFacts, PriceCheck, PriceCheckInput, pricingDefaults, PricingDefaults, DiscountState } from './price-check';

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
  rateReason: RateReason | null;
  rateNote: string | null;
}

/** What a set of lines is priced and checked against. */
export interface PricingContext {
  companyId: string;
  customerId: string;
  priceLevel: PriceLevel;
  isInterState: boolean;
  extraCharges?: Prisma.Decimal.Value;
  discount: DiscountState;
}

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
  ) {}

  async priceOrder(ctx: PricingContext, lines: OrderLineDto[]): Promise<{ lines: PricedLine[]; totals: OrderTotals; check: PriceCheck }> {
    const { byId, facts } = await this.readFacts(ctx.companyId, ctx.customerId, lines.map((l) => l.itemId));
    await this.assertLines(ctx.companyId, lines, byId);
    const rules = await this.settings(ctx.companyId);
    const check = checkPrices(
      {
        priceLevel: ctx.priceLevel,
        isInterState: ctx.isInterState,
        items: lines.map((l) => ({ lineId: l.lineId, itemId: l.itemId, quantity: l.quantity, unitPrice: l.unitPrice, rateReason: l.rateReason, rateNote: l.rateNote })),
        extraCharges: ctx.extraCharges,
        discountAmount: ctx.discount.amount,
        discountReason: ctx.discount.reason,
        discountNote: ctx.discount.note,
      },
      facts,
      rules,
    );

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
        rateReason: l.rateReason ?? null,
        rateNote: l.rateNote?.trim() || null,
        ...lineAmounts(requestedQty, unitPrice, item.gstRate, ctx.isInterState),
      };
    });

    const totals = orderTotals(priced, ctx.extraCharges ?? 0, ctx.discount.amount);
    // An invoice for less than nothing is a refund nobody approved, whatever the discount limits say
    if (totals.grandTotal.lt(0)) {
      throw new BadRequestException({ error: 'DISCOUNT_TOO_LARGE', message: 'The discount is larger than the order.' });
    }
    return { lines: priced, totals, check };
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

  /** The rules run on lines that are not an order yet (no writes). */
  async check(companyId: string, customerId: string, input: PriceCheckInput): Promise<PriceCheck> {
    const { facts } = await this.readFacts(companyId, customerId, input.items.map((l) => l.itemId));
    return checkPrices(input, facts, await this.settings(companyId));
  }

  /** The rules run on a saved order, against today's prices and cost. */
  checkSavedOrder(order: {
    companyId: string;
    customerId: string;
    priceLevel: PriceLevel;
    isInterState: boolean;
    extraCharges: Prisma.Decimal;
    discountAmount: Prisma.Decimal;
    discountReason: DiscountReason | null;
    discountNote: string | null;
    items: Array<{ id: string; itemId: string; requestedQty: Prisma.Decimal; unitPrice: Prisma.Decimal; rateReason: RateReason | null; rateNote: string | null }>;
  }): Promise<PriceCheck> {
    return this.check(order.companyId, order.customerId, {
      priceLevel: order.priceLevel,
      isInterState: order.isInterState,
      items: order.items.map((l) => ({ lineId: l.id, itemId: l.itemId, quantity: l.requestedQty, unitPrice: l.unitPrice, rateReason: l.rateReason, rateNote: l.rateNote })),
      extraCharges: order.extraCharges,
      discountAmount: order.discountAmount,
      discountReason: order.discountReason,
      discountNote: order.discountNote,
    });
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
   * The catalog, the prices in force, the customer's own prices and the cost of the items. A price that cannot be read
   * is a 503, because rates cannot be checked without it. Cost falls back instead: an outage in procurement must not
   * stop billing.
   */
  private async readFacts(companyId: string, customerId: string, ids: string[]) {
    const itemIds = [...new Set(ids)];
    const byId = await this.inventory.findCatalogItems(itemIds);

    const missing = itemIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new NotFoundException({
        error: ERROR_CODES.ITEM_NOT_FOUND,
        message: `Unknown or inactive catalog items: ${missing.join(', ')}`,
        details: { itemIds: missing },
      });
    }

    const [levelPrices, customerPrices, masterCosts, lastCosts] = await Promise.all([
      this.inventory.itemPrices(companyId, itemIds),
      this.customers.customerPrices(companyId, customerId, itemIds),
      this.inventory.itemCosts(companyId, itemIds),
      this.procurement.lastCosts(companyId, itemIds),
    ]);

    const facts = new Map<string, ItemFacts>(
      itemIds.map((id) => {
        const item = byId.get(id)!;
        const last = lastCosts?.get(id);
        return [
          id,
          {
            itemId: id,
            name: item.name,
            gstRate: item.gstRate,
            mrp: item.mrp,
            levelPrices: levelPrices.get(id) ?? {},
            customerPrice: customerPrices.get(id) ?? null,
            cost: last && last.gt(0) ? last : masterCosts.get(id) ?? ZERO,
          },
        ];
      }),
    );
    return { byId, facts };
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

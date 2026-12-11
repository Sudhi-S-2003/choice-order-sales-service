import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates
import './pg-types';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { PriceLevelFact } from '../../common/utils/customer-price.util';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';

/** The batches one pricing call reads at most, as inventory's own allocation (MAX_RESERVE_BATCHES). */
const MAX_PRICED_BATCHES = 2000;

/** More price levels than a book can have (v_price_levels: at most 45). */
const MAX_LEVELS = 100;

/** A price level of a book (v_price_levels, P6e). */
export interface PriceLevelRow extends PriceLevelFact {
  active: boolean;
}

/** One batch (lot) of v_batch_costs as the price guard reads it. expiryDate is the DATE as YYYY-MM-DD text, never a Date. */
export interface BatchCost {
  batchId: string;
  itemId: string;
  godownId: string;
  batchNumber: string;
  lot: number;
  expiryDate: string;
  /** physical - reserved - quarantined, never below 0 */
  qtyFree: Prisma.Decimal;
  costRate: Prisma.Decimal;
}

/** What an order already holds in a batch (v_order_reserved_batches, release 0.1.0 A7). No cost. */
export interface ReservedBatch {
  orderItemId: string | null;
  batchId: string;
  reservedQty: Prisma.Decimal;
}

/** A lot an order holds that has expired. expiryDate is the DATE as YYYY-MM-DD text. No cost. */
export interface ExpiredBatch {
  itemName: string;
  batchNumber: string;
  lot: number;
  expiryDate: string;
}

/** Where a lot's stock came from (v_batch_origin, release 0.1.0 A10): a receipt line, or opening or Tally stock. No cost. */
export interface BatchOrigin {
  batchId: string;
  grnLineId: string | null;
  origin: string;
}

/** An item's brand (v_analytics_items, P6 M6): its id in v_item_taxa and its name. */
export interface ItemBrand {
  brandId: string;
  brand: string;
}

/** A brand of the item master (v_item_taxa). mergedInto is the brand it was merged into, in one hop; a merged one is inactive. */
export interface BrandRow {
  name: string;
  active: boolean;
  mergedInto: { brandId: string; name: string } | null;
}

export interface CatalogItem {
  id: string;
  sku: string;
  name: string;
  primaryUom: string;
  hsnCode: string;
  gstRate: Prisma.Decimal;
  dormant: boolean;
  mrp: Prisma.Decimal;
  uomPrecision: number;
  brandId: string | null;
  categoryId: string | null;
}

/**
 * Direct read-only access to choice_inventory_db (AGENT.md §3.5): the published contract views
 * v_catalog_items, v_item_taxa, v_godowns, v_item_stock, v_price_levels, v_item_prices, v_item_cost and v_batch_costs, as the read-only role. Never the
 * owner's tables, never writes. v_item_cost and v_batch_costs carry cost: only the price check reads them, and it shows cost
 * only to a caller holding pricing:cost_view.
 */
@Injectable()
export class InventoryReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(InventoryReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('INVENTORY_READ_DATABASE_URL'),
      max: Number(config.get<string>('INVENTORY_READ_POOL_MAX', '10')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'order-sales-service',
    });
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Inventory read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async findCatalogItems(itemIds: string[]): Promise<Map<string, CatalogItem>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, sku, name, primary_uom, hsn_code, gst_rate, dormant, mrp, uom_precision, brand_id, category_id
         FROM v_catalog_items WHERE item_id = ANY($1::uuid[])`,
      [itemIds],
    );
    return new Map(
      rows.map((r) => [
        r.item_id,
        {
          id: r.item_id,
          sku: r.sku,
          name: r.name,
          primaryUom: r.primary_uom,
          hsnCode: r.hsn_code,
          gstRate: new Prisma.Decimal(r.gst_rate),
          dormant: r.dormant,
          mrp: new Prisma.Decimal(r.mrp ?? 0),
          uomPrecision: Number(r.uom_precision ?? 0),
          brandId: r.brand_id ?? null,
          categoryId: r.category_id ?? null,
        },
      ]),
    );
  }

  /** The book's price levels by code, inactive ones too: an order may be at one that was retired since. */
  async priceLevels(companyId: string): Promise<Map<string, PriceLevelRow>> {
    const rows = await this.query(
      `SELECT code, name, kind, fallback_code, active FROM v_price_levels WHERE company_id = $1 ORDER BY sort_order, code LIMIT ${MAX_LEVELS}`,
      [companyId],
    );
    return new Map(rows.map((r) => [r.code, { code: r.code, name: r.name, kind: r.kind, fallbackCode: r.fallback_code ?? null, active: r.active === true }]));
  }

  /** The survivors of those of these brands and categories that were merged: a customer's rule on one is a rule on its survivor. */
  async mergedInto(taxonIds: string[]): Promise<Map<string, string>> {
    if (taxonIds.length === 0) return new Map();
    const rows = await this.query(`SELECT taxon_id, merged_into_id FROM v_item_taxa WHERE taxon_id = ANY($1::uuid[]) AND merged_into_id IS NOT NULL`, [taxonIds]);
    return new Map(rows.map((r) => [r.taxon_id as string, r.merged_into_id as string]));
  }

  /** Which of these godowns exist in this company's book. */
  async godownsIn(companyId: string, godownIds: string[]): Promise<Set<string>> {
    if (godownIds.length === 0) return new Set();
    const rows = await this.query(`SELECT godown_id FROM v_godowns WHERE company_id = $1 AND godown_id = ANY($2::uuid[])`, [companyId, godownIds]);
    return new Set(rows.map((r: any) => r.godown_id));
  }

  /** Godown names in this company's book, by id: the wording of a refusal names the godown. */
  async godownNames(companyId: string, godownIds: string[]): Promise<Map<string, string>> {
    if (godownIds.length === 0) return new Map();
    const rows = await this.query(`SELECT godown_id, name FROM v_godowns WHERE company_id = $1 AND godown_id = ANY($2::uuid[])`, [companyId, godownIds]);
    return new Map(rows.map((r: any) => [r.godown_id, r.name ?? r.godown_id]));
  }

  /**
   * Available quantity by "itemId|godownId" for the given items.
   */
  async availableStock(itemIds: string[]): Promise<Map<string, Prisma.Decimal>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, godown_id, available FROM v_item_stock WHERE item_id = ANY($1::uuid[])`,
      [itemIds],
    );
    return new Map(rows.map((r) => [`${r.item_id}|${r.godown_id}`, new Prisma.Decimal(r.available)]));
  }

  /**
   * The price in force today per item and level, in this company's lists (the view keeps only those in force).
   */
  async itemPrices(companyId: string, itemIds: string[]): Promise<Map<string, Record<string, Prisma.Decimal>>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, price_level, unit_price FROM v_item_prices
        WHERE company_id = $1 AND item_id = ANY($2::uuid[])`,
      [companyId, itemIds],
    );
    const byItem = new Map<string, Record<string, Prisma.Decimal>>();
    for (const r of rows) {
      const levels = byItem.get(r.item_id) ?? {};
      levels[r.price_level] = new Prisma.Decimal(r.unit_price);
      byItem.set(r.item_id, levels);
    }
    return byItem;
  }

  /**
   * The item master's purchase rate in this company: the cost when the book has no purchase of the item yet. v_item_cost has
   * one row per item and company, so the company is part of the filter.
   */
  async itemCosts(companyId: string, itemIds: string[]): Promise<Map<string, Prisma.Decimal>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, last_purchase_rate FROM v_item_cost WHERE company_id = $1 AND item_id = ANY($2::uuid[])`,
      [companyId, itemIds],
    );
    return new Map(rows.map((r) => [r.item_id, new Prisma.Decimal(r.last_purchase_rate ?? 0)]));
  }

  /**
   * The batches of these items in this company that can still be sold today, with each lot's cost (v_batch_costs, release
   * 0.1.0 A6): one read for a whole pricing call. Expired batches (expiry on or before today, the Indian business date) and
   * those with nothing free are left out, and the walk in batch-cost.ts applies the same rule. `named` batches come whatever
   * their stock or expiry (A7): a line's chosen batch, which the check must judge, and the batches the order itself holds,
   * whose units count as free again for it. The expiry stays text: a Date would pick up the server's time zone.
   */
  async batchCosts(companyId: string, itemIds: string[], today: string, named: string[] = []): Promise<BatchCost[]> {
    if (itemIds.length === 0) return [];
    const rows = await this.query(
      `SELECT batch_id, item_id, godown_id, batch_number, lot, expiry_date::text AS expiry_date, qty_free, cost_rate
         FROM v_batch_costs
        WHERE company_id = $1 AND item_id = ANY($2::uuid[])
          AND ((expiry_date > $3::date AND qty_free > 0) OR batch_id = ANY($4::uuid[]))
        ORDER BY item_id, expiry_date, batch_id
        LIMIT ${MAX_PRICED_BATCHES}`,
      [companyId, itemIds, today, named],
    );
    return rows.map((r) => ({
      batchId: r.batch_id,
      itemId: r.item_id,
      godownId: r.godown_id,
      batchNumber: r.batch_number,
      lot: Number(r.lot ?? 1),
      expiryDate: r.expiry_date,
      qtyFree: new Prisma.Decimal(r.qty_free),
      costRate: new Prisma.Decimal(r.cost_rate ?? 0),
    }));
  }

  /**
   * What this order already holds, per order line and batch (v_order_reserved_batches, release 0.1.0 A7). An edit or an approval
   * of a reserved order re-checks its lines against stock that counts these units as taken, while allocation counts them as
   * free; the price guard adds them back.
   */
  async orderReservedBatches(companyId: string, orderId: string): Promise<ReservedBatch[]> {
    const rows = await this.query(
      `SELECT order_item_id, batch_id, reserved_qty FROM v_order_reserved_batches WHERE company_id = $1 AND order_id = $2`,
      [companyId, orderId],
    );
    return rows.map((r) => ({ orderItemId: r.order_item_id ?? null, batchId: r.batch_id, reservedQty: new Prisma.Decimal(r.reserved_qty) }));
  }

  /** The lots this order still holds that expire on or before `today` (a lot is not sold on its expiry day), as compliance reads them. */
  async expiredReservedBatches(companyId: string, orderId: string, today: string): Promise<ExpiredBatch[]> {
    const rows = await this.query(
      `SELECT item_name, batch_number, lot, expiry_date FROM v_order_reserved_batches
        WHERE company_id = $1 AND order_id = $2 AND expiry_date <= $3::date ORDER BY item_name, batch_number, lot LIMIT 50`,
      [companyId, orderId, today],
    );
    return rows.map((r) => ({ itemName: r.item_name, batchNumber: r.batch_number, lot: Number(r.lot), expiryDate: r.expiry_date }));
  }

  /**
   * The lots a billed order line was sold from (release 0.1.0 A10, the claim prefill): batch_id from v_sale_line_cost, read by
   * order_id and order_item_id, so picking_tasks' unique orderId and then the lines' taskId index serve it. That view carries
   * cost: no cost column is selected here, as with the price guard's v_batch_costs read, and nothing of it is returned. A lot
   * with no cost rate is not in that view; such a lot is opening or Tally stock, which has no receipt to follow anyway.
   */
  async soldBatchesOfLine(companyId: string, orderId: string, orderItemId: string): Promise<string[]> {
    const rows = await this.query(
      `SELECT DISTINCT batch_id FROM v_sale_line_cost WHERE company_id = $1 AND order_id = $2 AND order_item_id = $3`,
      [companyId, orderId, orderItemId],
    );
    return rows.map((r) => r.batch_id as string);
  }

  /**
   * The lots every billed line of an order was sold from (A10, the whole-sale claim prefill): batch_id only, never a cost column,
   * from v_sale_line_cost by order_id (picking_tasks' unique orderId, then the lines' taskId index). Bounded by the order's size.
   */
  async soldBatchesOfOrder(companyId: string, orderId: string): Promise<string[]> {
    const rows = await this.query(`SELECT DISTINCT batch_id FROM v_sale_line_cost WHERE company_id = $1 AND order_id = $2`, [companyId, orderId]);
    return rows.map((r) => r.batch_id as string);
  }

  /**
   * The receipt lines each lot's stock came from (v_batch_origin, A10): a transferred or returned lot names its source's
   * receipts. grnLineId is null for opening stock and a Tally bring-in (origin OPENING, TALLY). No cost.
   */
  async batchOrigins(batchIds: string[]): Promise<BatchOrigin[]> {
    if (batchIds.length === 0) return [];
    const rows = await this.query(`SELECT batch_id, grn_line_id, origin FROM v_batch_origin WHERE batch_id = ANY($1::uuid[])`, [batchIds]);
    return rows.map((r) => ({ batchId: r.batch_id, grnLineId: r.grn_line_id ?? null, origin: r.origin }));
  }

  /** The item master's brand of each of these items (v_analytics_items, by its key; no cost); an item with none is left out. */
  async itemBrands(itemIds: string[]): Promise<Map<string, ItemBrand>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(`SELECT item_id, brand_id, brand FROM v_analytics_items WHERE item_id = ANY($1::uuid[])`, [itemIds]);
    return new Map(rows.filter((r) => r.brand_id).map((r) => [r.item_id as string, { brandId: r.brand_id as string, brand: r.brand as string }]));
  }

  /** A brand of the item master (v_item_taxa, by its key), or null when there is none by this id. A merged one names its survivor. */
  async brand(brandId: string): Promise<BrandRow | null> {
    const rows = await this.query(
      `SELECT t.name, t.active, t.merged_into_id, s.name AS merged_into_name
         FROM v_item_taxa t LEFT JOIN v_item_taxa s ON s.taxon_id = t.merged_into_id
        WHERE t.taxon_id = $1 AND t.kind = 'BRAND'`,
      [brandId],
    );
    const r = rows[0];
    return r ? { name: r.name, active: r.active, mergedInto: r.merged_into_id ? { brandId: r.merged_into_id, name: r.merged_into_name } : null } : null;
  }

  private async query(sql: string, params: unknown[]): Promise<any[]> {
    try {
      const { rows } = await this.pool.query(sql, params);
      return rows;
    } catch (err: any) {
      this.logger.error(`choice_inventory_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Inventory data is temporarily unavailable',
      });
    }
  }
}

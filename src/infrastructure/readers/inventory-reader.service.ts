import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';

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
}

/**
 * Direct read-only access to choice_inventory_db (AGENT.md §3.5): the published contract views
 * v_catalog_items, v_item_stock, v_item_prices and v_item_cost, as the read-only role. Never the owner's
 * tables, never writes.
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
    this.pool.on('error', (err) => this.logger.error(`Inventory read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async findCatalogItems(itemIds: string[]): Promise<Map<string, CatalogItem>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, sku, name, primary_uom, hsn_code, gst_rate, dormant, mrp, uom_precision
         FROM v_catalog_items WHERE item_id = ANY($1::text[])`,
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
        },
      ]),
    );
  }

  /** Which of these godowns exist in this company's book. */
  async godownsIn(companyId: string, godownIds: string[]): Promise<Set<string>> {
    if (godownIds.length === 0) return new Set();
    const rows = await this.query(`SELECT godown_id FROM v_godowns WHERE company_id = $1 AND godown_id = ANY($2::text[])`, [companyId, godownIds]);
    return new Set(rows.map((r: any) => r.godown_id));
  }

  /** Godown names in this company's book, by id: the wording of a refusal names the godown. */
  async godownNames(companyId: string, godownIds: string[]): Promise<Map<string, string>> {
    if (godownIds.length === 0) return new Map();
    const rows = await this.query(`SELECT godown_id, name FROM v_godowns WHERE company_id = $1 AND godown_id = ANY($2::text[])`, [companyId, godownIds]);
    return new Map(rows.map((r: any) => [r.godown_id, r.name ?? r.godown_id]));
  }

  /**
   * Available quantity by "itemId|godownId" for the given items.
   */
  async availableStock(itemIds: string[]): Promise<Map<string, Prisma.Decimal>> {
    if (itemIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT item_id, godown_id, available FROM v_item_stock WHERE item_id = ANY($1::text[])`,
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
        WHERE company_id = $1 AND item_id = ANY($2::text[])`,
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
      `SELECT item_id, last_purchase_rate FROM v_item_cost WHERE company_id = $1 AND item_id = ANY($2::text[])`,
      [companyId, itemIds],
    );
    return new Map(rows.map((r) => [r.item_id, new Prisma.Decimal(r.last_purchase_rate ?? 0)]));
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

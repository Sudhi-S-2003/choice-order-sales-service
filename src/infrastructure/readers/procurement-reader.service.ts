import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates
import './pg-types';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';

/** A receipt line's receiving note and supplier (v_grn_line_suppliers, release 0.1.0 A10). receivedOn: YYYY-MM-DD. No rate. */
export interface GrnLineSupplier {
  grnLineId: string;
  grnId: string;
  grnNo: string;
  supplierId: string;
  supplierName: string;
  receivedOn: string;
}

/**
 * Direct read-only access to choice_procurement_db (AGENT.md §3.5): the published contract views v_item_last_cost,
 * v_grn_line_suppliers and v_supplier_directory, as the read-only role. Never the owner's tables, never writes.
 */
@Injectable()
export class ProcurementReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ProcurementReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('PROCUREMENT_READ_DATABASE_URL'),
      max: Number(config.get<string>('PROCUREMENT_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'order-sales-service',
    });
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Procurement read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /**
   * The receiving note and supplier of each receipt line (v_grn_line_suppliers, release 0.1.0 A10), by grn_line_id through the
   * GRN line's primary key. An outage is a clean 503: the claim prefill cannot guess a supplier.
   */
  async grnLineSuppliers(companyId: string, grnLineIds: string[]): Promise<GrnLineSupplier[]> {
    if (grnLineIds.length === 0) return [];
    const rows = await this.query(
      `SELECT grn_line_id, grn_id, grn_no, supplier_id, supplier_name, received_on
         FROM v_grn_line_suppliers WHERE grn_line_id = ANY($1::uuid[]) AND company_id = $2`,
      [grnLineIds, companyId],
    );
    return rows.map((r) => ({
      grnLineId: r.grn_line_id,
      grnId: r.grn_id,
      grnNo: r.grn_no,
      supplierId: r.supplier_id,
      supplierName: r.supplier_name,
      // A DATE, read as YYYY-MM-DD text (the pg-reader pattern)
      receivedOn: r.received_on,
    }));
  }

  /** A supplier in this company's book (v_supplier_directory, by its key), or null when it is not there. Inactive ones are in it. */
  async supplier(companyId: string, supplierId: string): Promise<{ name: string; active: boolean } | null> {
    const rows = await this.query(`SELECT name, active FROM v_supplier_directory WHERE supplier_id = $1 AND company_id = $2`, [supplierId, companyId]);
    return rows[0] ? { name: rows[0].name, active: rows[0].active } : null;
  }

  private async query(sql: string, params: unknown[]): Promise<any[]> {
    try {
      const { rows } = await this.pool.query(sql, params);
      return rows;
    } catch (err: any) {
      this.logger.error(`choice_procurement_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({ error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE, message: 'Procurement data is temporarily unavailable' });
    }
  }

  /**
   * The latest purchase rate per item in this company's book, or null when the view cannot be read. An outage
   * here must not stop billing, so the caller falls back to the item master's rate instead of failing.
   */
  async lastCosts(companyId: string, itemIds: string[]): Promise<Map<string, Prisma.Decimal> | null> {
    if (itemIds.length === 0) return new Map();
    try {
      const { rows } = await this.pool.query(
        `SELECT item_id, last_rate FROM v_item_last_cost WHERE company_id = $1 AND item_id = ANY($2::uuid[])`,
        [companyId, itemIds],
      );
      return new Map(rows.map((r) => [r.item_id as string, new Prisma.Decimal(r.last_rate ?? 0)]));
    } catch (err: any) {
      this.logger.warn(`choice_procurement_db read failed, using the item master's purchase rate as cost: ${err.message}`);
      return null;
    }
  }
}

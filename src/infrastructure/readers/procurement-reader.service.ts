import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';

/**
 * Direct read-only access to choice_procurement_db (AGENT.md §3.5): the published contract view
 * v_item_last_cost, as the read-only role. Never the owner's tables, never writes.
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
    this.pool.on('error', (err) => this.logger.error(`Procurement read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /**
   * The latest purchase rate per item in this company's book, or null when the view cannot be read. An outage
   * here must not stop billing, so the caller falls back to the item master's rate instead of failing.
   */
  async lastCosts(companyId: string, itemIds: string[]): Promise<Map<string, Prisma.Decimal> | null> {
    if (itemIds.length === 0) return new Map();
    try {
      const { rows } = await this.pool.query(
        `SELECT item_id, last_rate FROM v_item_last_cost WHERE company_id = $1 AND item_id = ANY($2::text[])`,
        [companyId, itemIds],
      );
      return new Map(rows.map((r) => [r.item_id as string, new Prisma.Decimal(r.last_rate ?? 0)]));
    } catch (err: any) {
      this.logger.warn(`choice_procurement_db read failed, using the item master's purchase rate as cost: ${err.message}`);
      return null;
    }
  }
}

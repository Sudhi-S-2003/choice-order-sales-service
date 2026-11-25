import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates
import './pg-types';
import { ERROR_CODES } from '../../common/constants/business.constants';

/**
 * Direct read-only access to choice_logistics_db (AGENT.md §3.5): the published contract view
 * v_trip_status_counts, as the read-only role. Never the owner's tables, never writes.
 */
@Injectable()
export class LogisticsReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(LogisticsReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('LOGISTICS_READ_DATABASE_URL'),
      max: Number(config.get<string>('LOGISTICS_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'order-sales-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Logistics read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /** How many of the company's trips are in each status, for the desk overview. A failed read is a 503. */
  async tripStatusCounts(companyId: string): Promise<Map<string, number>> {
    try {
      const { rows } = await this.pool.query(`SELECT status, trip_count FROM v_trip_status_counts WHERE company_id = $1`, [companyId]);
      return new Map(rows.map((r) => [r.status, Number(r.trip_count)]));
    } catch (err: any) {
      this.logger.error(`choice_logistics_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Trip data is temporarily unavailable',
      });
    }
  }
}

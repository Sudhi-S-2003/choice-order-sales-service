import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates
import './pg-types';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';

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
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Logistics read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /**
   * Whether this trip is being released: logistics is issuing its invoices (0.2.0 F10, v_open_trips.releasing). A revoke waits
   * for it, so no invoice is issued for an order that has left the truck. A failed read is a 503: the revoke never guesses.
   */
  async isReleasing(tripId: string): Promise<boolean> {
    try {
      const { rows } = await this.pool.query(`SELECT releasing FROM v_open_trips WHERE trip_id = $1 LIMIT 1`, [tripId]);
      return rows[0]?.releasing === true;
    } catch (err: any) {
      this.logger.error(`choice_logistics_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({ error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE, message: 'Trip data is temporarily unavailable; try the revoke again in a moment.' });
    }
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

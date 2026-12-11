import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates
import './pg-types';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';
import { SettingsSnapshotService } from '../settings/settings-snapshot.service';

export interface CreditRules {
  warnPct: number;
  overdueGraceDays: number;
}

export interface OrderSettings extends CreditRules {
  /** The compliance settings version these came from (0.2.0 D2-47): an order priced with them records it. */
  settingsVersion: number;
  companyStateCode: string;
  ewayThreshold: number;
}

/**
 * The supervisor's rules per company, from this service's snapshot of compliance's settings (0.2.0 D2-47, last known good:
 * SettingsSnapshotService), and compliance's documents of an order from its contract views as the read-only role (AGENT.md
 * §3.5). Call these before a transaction opens, never inside one.
 */
@Injectable()
export class ComplianceSettingsReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ComplianceSettingsReaderService.name);
  private readonly pool: Pool;

  constructor(
    config: ConfigService,
    private readonly snapshot: SettingsSnapshotService,
  ) {
    this.pool = new Pool({
      connectionString: config.get<string>('COMPLIANCE_READ_DATABASE_URL'),
      max: Number(config.get<string>('COMPLIANCE_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      // Short: every failure here costs a waiting user this long before the fallback applies
      connectionTimeoutMillis: 1_000,
      // PostgreSQL stops the query at 2 s (the reader role's default; PgBouncer passes no startup setting). Settings
      // must answer sooner, so the client gives up at 1 s and falls back as before
      query_timeout: 1_000,
      application_name: 'order-sales-service',
    });
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Compliance read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /**
   * Invoice numbers still standing on an order (null: an invoice issued whose number Tally has not given yet, 0.2.0 step 4-2: it
   * stands all the same). Unlike the settings below this fails closed: cancelling an order that has a
   * live IRN or e-Way Bill would leave a government record the books disagree with, so an outage answers 503.
   */
  async liveDocuments(companyId: string, orderId: string): Promise<Array<string | null>> {
    try {
      const { rows } = await this.pool.query('SELECT doc_no FROM v_live_order_documents WHERE company_id = $1 AND order_id = $2', [companyId, orderId]);
      return rows.map((r) => r.doc_no);
    } catch (err: any) {
      this.logger.error(`v_live_order_documents read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Could not check this order\'s invoices. Try again shortly.',
      });
    }
  }

  /**
   * The invoice document compliance already holds under this number in this book, through v_tally_invoice_documents. Fails
   * closed like liveDocuments: a bring-in from Tally must never reuse a number, so an outage answers 503. 0.2.0 step 5-1: only an
   * invoice dated in `year` (1 April inclusive, the next 1 April exclusive) counts; a number is used once per financial year.
   */
  async invoiceDocument(companyId: string, docNo: string, year: { start: string; end: string }): Promise<{ orderId: string | null; docNo: string } | null> {
    try {
      const { rows } = await this.pool.query(
        'SELECT order_id, doc_no FROM v_tally_invoice_documents WHERE company_id = $1 AND doc_no = $2 AND invoice_date >= $3::date AND invoice_date < $4::date LIMIT 1',
        [companyId, docNo, year.start, year.end],
      );
      return rows[0] ? { orderId: rows[0].order_id ?? null, docNo: rows[0].doc_no } : null;
    } catch (err: any) {
      this.logger.error(`v_tally_invoice_documents read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Could not check the invoice number. Try again shortly.',
      });
    }
  }

  /**
   * The company's settings from this service's snapshot of compliance's (0.2.0 D2-47): last known good, confirmed within 12
   * hours, or 503 SETTINGS_UNAVAILABLE. Never compliance on the request, never a constant: the state code decides the tax on
   * an invoice. settingsVersion is what the order records.
   */
  async getSettings(companyId: string): Promise<OrderSettings> {
    const { version, settings: s } = await this.snapshot.current(companyId);
    return {
      settingsVersion: version,
      warnPct: s.creditWarnPct,
      overdueGraceDays: s.overdueGraceDays,
      companyStateCode: s.companyStateCode,
      ewayThreshold: Number(s.ewayThreshold),
    };
  }
}

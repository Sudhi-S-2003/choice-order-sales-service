import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
// The pg-reader pattern (P9): dates as YYYY-MM-DD text, instants as Dates
import './pg-types';
import { CREDIT_RULES, ERROR_CODES, SELLER_STATE_CODE } from '../../common/constants/business.constants';

export interface CreditRules {
  warnPct: number;
  overdueGraceDays: number;
}

export interface OrderSettings extends CreditRules {
  companyStateCode: string;
  ewayThreshold: number;
}

/**
 * The supervisor's rules per company, from compliance's contract view v_system_settings as the read-only role
 * (AGENT.md §3.5). Read on every use, never cached: credit standing and the state code on a tax invoice are on the
 * never-cache list (AGENT.md §3.10). A compliance outage must not stop billing, so a failed read logs a warning and
 * uses the env constants. Call this before a transaction opens, never inside one.
 */
@Injectable()
export class ComplianceSettingsReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ComplianceSettingsReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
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
    this.pool.on('error', (err) => this.logger.error(`Compliance read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /**
   * Invoice numbers still standing on an order. Unlike the settings below this fails closed: cancelling an order that has a
   * live IRN or e-Way Bill would leave a government record the books disagree with, so an outage answers 503.
   */
  async liveDocuments(companyId: string, orderId: string): Promise<string[]> {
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
   * closed like liveDocuments: a bring-in from Tally must never reuse a number, so an outage answers 503.
   */
  async invoiceDocument(companyId: string, docNo: string): Promise<{ orderId: string | null; docNo: string } | null> {
    try {
      const { rows } = await this.pool.query('SELECT order_id, doc_no FROM v_tally_invoice_documents WHERE company_id = $1 AND doc_no = $2 LIMIT 1', [companyId, docNo]);
      return rows[0] ? { orderId: rows[0].order_id ?? null, docNo: rows[0].doc_no } : null;
    } catch (err: any) {
      this.logger.error(`v_tally_invoice_documents read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Could not check the invoice number. Try again shortly.',
      });
    }
  }

  async getSettings(companyId: string): Promise<OrderSettings> {
    try {
      const { rows } = await this.pool.query(
        `SELECT credit_warn_pct, overdue_grace_days, company_state_code, eway_threshold FROM v_system_settings WHERE company_id = $1`,
        [companyId],
      );
      const row = rows[0];
      if (row) {
        return {
          warnPct: Number(row.credit_warn_pct),
          overdueGraceDays: Number(row.overdue_grace_days),
          companyStateCode: row.company_state_code,
          ewayThreshold: Number(row.eway_threshold),
        };
      }
      this.logger.warn(`v_system_settings has no row for ${companyId}: using the env constants`);
    } catch (err: any) {
      this.logger.warn(`v_system_settings read failed for ${companyId}: using the env constants (${err.message})`);
    }
    return {
      warnPct: CREDIT_RULES.WARN_PCT,
      overdueGraceDays: CREDIT_RULES.OVERDUE_GRACE_DAYS,
      companyStateCode: SELLER_STATE_CODE,
      ewayThreshold: 0,
    };
  }
}

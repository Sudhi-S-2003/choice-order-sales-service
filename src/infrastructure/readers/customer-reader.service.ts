import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma, PriceLevel } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { toNumber } from '../../common/utils/money.util';

export type CustomerType = 'HORECA' | 'RETAIL' | 'SUPERMARKET' | 'WALKIN';
export type CustomerChannel = 'INSTITUTIONAL' | 'RETAIL' | 'LULU';

export interface CustomerCreditSnapshot {
  customerId: string;
  code: string;
  name: string;
  customerType: CustomerType;
  gstin: string | null;
  stateCode: string;
  defaultPriceLevel: PriceLevel;
  creditDays: number;
  creditLimit: Prisma.Decimal;
  currentOutstanding: Prisma.Decimal;
  overdueAmount: Prisma.Decimal;
  oldestOverdueDueDate: Date | null;
  oldestOverdueRef: string | null;
  companyId: string;
  channel: CustomerChannel;
  seriesPrefix: string;
  ownerId: string | null;
  sisterCompany: string | null;
}

export type TenderMode = 'CASH' | 'UPI' | 'CARD' | 'BANK' | 'CHEQUE';

export interface ReceivablesSummary {
  receivables: number;
  overdueAmount: number;
  overdueCustomers: number;
}

export interface CollectionsSummary {
  byMode: Record<TenderMode, number>;
  total: number;
}

export interface OrderReceipt {
  id: string;
  receiptNo: string;
  context: string;
  total: number;
  createdAt: string;
  components: Array<{ mode: string; amount: number }>;
}

export interface CustomerPrice {
  unitPrice: Prisma.Decimal;
  source: string | null;
  sampleCount: number | null;
  lastDate: string | null;
  levelLabel: string | null;
}

/**
 * Direct read-only access to choice_customer_db (AGENT.md §3.5).
 * Reads ONLY the published contract views v_customer_credit_snapshot and v_customer_prices as the
 * read-only role; never the owner's tables, never writes.
 */
@Injectable()
export class CustomerReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(CustomerReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('CUSTOMER_READ_DATABASE_URL'),
      max: Number(config.get<string>('CUSTOMER_READ_POOL_MAX', '10')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'order-sales-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Customer read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async getCreditSnapshot(customerId: string): Promise<CustomerCreditSnapshot> {
    let rows: any[];
    try {
      ({ rows } = await this.pool.query(
        `SELECT customer_id, code, name, customer_type, gstin, state_code, default_price_level,
                credit_days, credit_limit, current_outstanding, overdue_amount, oldest_overdue_due_date,
                company_id, channel, series_prefix, owner_id, sister_company, oldest_overdue_ref
           FROM v_customer_credit_snapshot
          WHERE customer_id = $1`,
        [customerId],
      ));
    } catch (err: any) {
      this.logger.error(`choice_customer_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Customer data is temporarily unavailable',
      });
    }

    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        error: ERROR_CODES.CUSTOMER_NOT_FOUND,
        message: `Customer ${customerId} does not exist`,
      });
    }

    // pg returns NUMERIC as string; keep exact decimals
    return {
      customerId: row.customer_id,
      code: row.code,
      name: row.name,
      customerType: row.customer_type,
      gstin: row.gstin,
      stateCode: row.state_code,
      defaultPriceLevel: row.default_price_level as PriceLevel,
      creditDays: Number(row.credit_days),
      creditLimit: new Prisma.Decimal(row.credit_limit),
      currentOutstanding: new Prisma.Decimal(row.current_outstanding),
      overdueAmount: new Prisma.Decimal(row.overdue_amount),
      oldestOverdueDueDate: row.oldest_overdue_due_date ? this.asUtc(row.oldest_overdue_due_date) : null,
      oldestOverdueRef: row.oldest_overdue_ref ?? null,
      companyId: row.company_id,
      channel: row.channel,
      seriesPrefix: row.series_prefix,
      ownerId: row.owner_id,
      sisterCompany: row.sister_company,
    };
  }

  /**
   * Credit days of several customers in one read, for a trip release that charges many stops. A customer the view does
   * not know is a 404, as getCreditSnapshot answers for one.
   */
  async creditDaysOf(customerIds: string[]): Promise<Map<string, number>> {
    const ids = [...new Set(customerIds)];
    if (!ids.length) return new Map();
    const rows = await this.read(
      'Customer',
      `SELECT customer_id, credit_days FROM v_customer_credit_snapshot WHERE customer_id = ANY($1::text[])`,
      [ids],
    );
    const days = new Map<string, number>(rows.map((r) => [r.customer_id as string, Number(r.credit_days)]));
    const missing = ids.find((id) => !days.has(id));
    if (missing) {
      throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${missing} does not exist` });
    }
    return days;
  }

  /**
   * This customer's own prices, which override the level. A failed read is a 503: rates cannot be checked without them.
   */
  async customerPrices(companyId: string, customerId: string, itemIds: string[]): Promise<Map<string, CustomerPrice>> {
    if (itemIds.length === 0) return new Map();
    let rows: any[];
    try {
      ({ rows } = await this.pool.query(
        `SELECT item_id, unit_price, source, sample_count, last_date, level_label
           FROM v_customer_prices
          WHERE company_id = $1 AND customer_id = $2 AND item_id = ANY($3::text[])`,
        [companyId, customerId, itemIds],
      ));
    } catch (err: any) {
      this.logger.error(`choice_customer_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Customer prices are temporarily unavailable',
      });
    }
    return new Map(
      rows.map((r) => [
        r.item_id,
        {
          unitPrice: new Prisma.Decimal(r.unit_price),
          source: r.source ?? null,
          sampleCount: r.sample_count === null || r.sample_count === undefined ? null : Number(r.sample_count),
          lastDate: this.asDateText(r.last_date),
          levelLabel: r.level_label ?? null,
        },
      ]),
    );
  }

  /** The company's outstanding and what is past its due date, for the desk overview. A failed read is a 503. */
  async receivablesSummary(companyId: string): Promise<ReceivablesSummary> {
    const [row] = await this.read(
      'Receivables',
      `SELECT COALESCE(SUM(current_outstanding), 0) AS receivables,
              COALESCE(SUM(overdue_amount), 0) AS overdue_amount,
              COUNT(*) FILTER (WHERE overdue_amount > 0) AS overdue_customers
         FROM v_customer_credit_snapshot
        WHERE company_id = $1`,
      [companyId],
    );
    return {
      receivables: toNumber(row.receivables),
      overdueAmount: toNumber(row.overdue_amount),
      overdueCustomers: Number(row.overdue_customers),
    };
  }

  /** Receipts in [start, end) by tender mode, every mode present, for the desk overview. A failed read is a 503. */
  async collectionsBetween(companyId: string, start: Date, end: Date): Promise<CollectionsSummary> {
    // created_at is timestamp(3) holding UTC, and an ISO string cast to timestamp keeps exactly those digits
    const range = [companyId, start.toISOString(), end.toISOString()];
    const [modes, totals] = await Promise.all([
      this.read(
        'Collections',
        `SELECT mode, SUM(amount) AS amount
           FROM v_receipt_components
          WHERE company_id = $1 AND created_at >= $2::timestamp AND created_at < $3::timestamp
          GROUP BY mode`,
        range,
      ),
      this.read(
        'Collections',
        `SELECT COALESCE(SUM(total), 0) AS total
           FROM v_receipts
          WHERE company_id = $1 AND created_at >= $2::timestamp AND created_at < $3::timestamp`,
        range,
      ),
    ]);
    const byMode: Record<TenderMode, number> = { CASH: 0, UPI: 0, CARD: 0, BANK: 0, CHEQUE: 0 };
    for (const m of modes) byMode[m.mode as TenderMode] = toNumber(m.amount);
    return { byMode, total: toNumber(totals[0].total) };
  }

  /** The receipts of one order with their tenders, for the order detail. A failed read is a 503. */
  async receiptsOfOrder(companyId: string, orderId: string): Promise<OrderReceipt[]> {
    const receipts = await this.read(
      'Receipts',
      `SELECT receipt_id, receipt_no, context, total, created_at FROM v_receipts WHERE company_id = $1 AND order_id = $2 ORDER BY created_at, receipt_id`,
      [companyId, orderId],
    );
    if (receipts.length === 0) return [];
    const components = await this.read(
      'Receipts',
      `SELECT receipt_id, mode, amount FROM v_receipt_components WHERE company_id = $1 AND receipt_id = ANY($2::text[]) ORDER BY component_id`,
      [companyId, receipts.map((r) => r.receipt_id)],
    );
    return receipts.map((r) => ({
      id: r.receipt_id,
      receiptNo: r.receipt_no,
      context: r.context,
      total: toNumber(r.total),
      createdAt: this.asUtc(r.created_at).toISOString(),
      components: components.filter((c) => c.receipt_id === r.receipt_id).map((c) => ({ mode: c.mode, amount: toNumber(c.amount) })),
    }));
  }

  /**
   * A customer bill in this book that already carries this number (an opening bill, a Tally-era bill-wise entry, a sale on
   * account), through v_customer_bills. A bring-in from Tally refuses a number already used; a failed read is a 503, never a guess.
   */
  async billWithRef(companyId: string, ref: string): Promise<{ billRef: string; orderId: string | null; opening: boolean } | null> {
    const rows = await this.read(
      'Customer bill',
      `SELECT bill_ref, order_id, opening FROM v_customer_bills WHERE company_id = $1 AND bill_ref = $2 LIMIT 1`,
      [companyId, ref],
    );
    return rows[0] ? { billRef: rows[0].bill_ref, orderId: rows[0].order_id ?? null, opening: rows[0].opening === true } : null;
  }

  private async read(label: string, sql: string, params: unknown[]): Promise<any[]> {
    try {
      const { rows } = await this.pool.query(sql, params);
      return rows;
    } catch (err: any) {
      this.logger.error(`choice_customer_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: `${label} data is temporarily unavailable`,
      });
    }
  }

  // pg parses a DATE at local midnight, so the local parts are the stored date
  private asDateText(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (typeof value === 'string') return value.slice(0, 10);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }

  // timestamp(3) without time zone holds UTC; pg parses it in local time, so re-read it as UTC
  private asUtc(value: Date | string): Date {
    if (typeof value === 'string') return new Date(`${value.replace(' ', 'T')}Z`);
    return new Date(
      Date.UTC(
        value.getFullYear(),
        value.getMonth(),
        value.getDate(),
        value.getHours(),
        value.getMinutes(),
        value.getSeconds(),
        value.getMilliseconds(),
      ),
    );
  }
}

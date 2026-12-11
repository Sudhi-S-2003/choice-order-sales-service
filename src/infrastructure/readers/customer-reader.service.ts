import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { CustomerPriceRow, CustomerPriceRule } from '../../common/utils/customer-price.util';
import { toNumber } from '../../common/utils/money.util';
import { CreditCycle, CreditTerms } from '../../common/utils/due-date.util';
import { sqlInstant } from './pg-types';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';

export type CustomerType = 'HORECA' | 'RETAIL' | 'SUPERMARKET' | 'WALKIN';
export type CustomerChannel = 'INSTITUTIONAL' | 'RETAIL' | 'LULU';

// Carries the customer's CreditTerms (creditDays, creditCycle), so it is what invoiceDueDate takes
export interface CustomerCreditSnapshot {
  customerId: string;
  code: string;
  name: string;
  customerType: CustomerType;
  gstin: string | null;
  stateCode: string;
  // The customer's own price level, by inventory's code (P6e); null: the channel's
  priceLevelCode: string | null;
  creditDays: number;
  // Null means "Days" (creditDays). Release 0.1.0 (S2), appended to v_customer_credit_snapshot as credit_cycle
  creditCycle: CreditCycle | null;
  // False once the customer is deactivated (M3): no new order, customer change or counter sale. Appended as active
  active: boolean;
  // The fewest days a batch must have left to be sold to this customer; 0: none. Release 0.1.0 A7, appended as min_shelf_life_days
  minShelfLifeDays: number;
  creditLimit: Prisma.Decimal;
  currentOutstanding: Prisma.Decimal;
  overdueAmount: Prisma.Decimal;
  // The oldest overdue bill's due date, a business date (YYYY-MM-DD)
  oldestOverdueDueDate: string | null;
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

/** A customer's row for an item: what the shared price function takes, and what the screen says of a typed one. */
export interface CustomerPrice {
  row: CustomerPriceRow;
  source: string | null;
  sampleCount: number | null;
  lastDate: string | null;
  levelLabel: string | null;
}

/** What a customer's lines are priced with: its rows for the items, and its wider rules in force. */
export interface CustomerPricing {
  prices: Map<string, CustomerPrice>;
  rules: CustomerPriceRule[];
  /** The level its saved prices stand at, and whether it is active; absent when it has none. */
  customer?: { level: string; active: boolean };
}

/** More rules than a customer can have active (receivables: 200). */
const MAX_RULES = 500;

/**
 * Direct read-only access to choice_customer_db (AGENT.md §3.5).
 * Reads ONLY the published contract views v_customer_credit_snapshot, v_customer_prices and v_customer_price_rules as the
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
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Customer read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async getCreditSnapshot(customerId: string): Promise<CustomerCreditSnapshot> {
    let rows: any[];
    try {
      ({ rows } = await this.pool.query(
        `SELECT customer_id, code, name, customer_type, gstin, state_code, price_level_code,
                credit_days, credit_limit, current_outstanding, overdue_amount, oldest_overdue_due_date,
                company_id, channel, series_prefix, owner_id, sister_company, oldest_overdue_ref,
                credit_cycle, active, min_shelf_life_days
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
      priceLevelCode: row.price_level_code ?? null,
      creditDays: Number(row.credit_days),
      // jsonb arrives parsed
      creditCycle: (row.credit_cycle ?? null) as CreditCycle | null,
      active: row.active === true,
      minShelfLifeDays: Number(row.min_shelf_life_days ?? 0),
      creditLimit: new Prisma.Decimal(row.credit_limit),
      currentOutstanding: new Prisma.Decimal(row.current_outstanding),
      overdueAmount: new Prisma.Decimal(row.overdue_amount),
      // A DATE: its YYYY-MM-DD text (pg-types)
      oldestOverdueDueDate: row.oldest_overdue_due_date ?? null,
      oldestOverdueRef: row.oldest_overdue_ref ?? null,
      companyId: row.company_id,
      channel: row.channel,
      seriesPrefix: row.series_prefix,
      ownerId: row.owner_id,
      sisterCompany: row.sister_company,
    };
  }

  /**
   * Credit terms (days and cycle) of several customers in one read, for a trip release that charges many stops. A customer
   * the view does not know is a 404, as getCreditSnapshot answers for one.
   */
  async creditTermsOf(customerIds: string[]): Promise<Map<string, CreditTerms>> {
    const ids = [...new Set(customerIds)];
    if (!ids.length) return new Map();
    const rows = await this.read(
      'Customer',
      `SELECT customer_id, credit_days, credit_cycle FROM v_customer_credit_snapshot WHERE customer_id = ANY($1::uuid[])`,
      [ids],
    );
    const terms = new Map<string, CreditTerms>(
      rows.map((r) => [r.customer_id as string, { creditDays: Number(r.credit_days), creditCycle: (r.credit_cycle ?? null) as CreditCycle | null }]),
    );
    const missing = ids.find((id) => !terms.has(id));
    if (missing) {
      throw new NotFoundException({ error: ERROR_CODES.CUSTOMER_NOT_FOUND, message: `Customer ${missing} does not exist` });
    }
    return terms;
  }

  /**
   * This customer's prices for the items, which override the level, and its wider rules in force on the business date, in one
   * statement (each part an index range; a customer without rules costs one probe). A failed read is a 503: rates cannot be checked
   * without them.
   */
  async customerPrices(companyId: string, customerId: string, itemIds: string[], day: string): Promise<CustomerPricing> {
    if (itemIds.length === 0) return { prices: new Map(), rules: [] };
    let rows: any[];
    try {
      ({ rows } = await this.pool.query(
        `SELECT item_id, unit_price, source, sample_count, last_date, level_label, kind, base_level_code, percent, base_price, rule_id,
                effective_from, effective_to, NULL::text AS scope, NULL::uuid AS scope_id, customer_level, customer_active
           FROM v_customer_prices
          WHERE company_id = $1 AND customer_id = $2 AND item_id = ANY($3::uuid[])
         UNION ALL
         (SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, base_level_code, percent, NULL, rule_id, effective_from, effective_to, scope, scope_id, customer_level, customer_active
           FROM v_customer_price_rules
          WHERE company_id = $1 AND customer_id = $2 AND effective_from <= $4::date AND (effective_to IS NULL OR effective_to >= $4::date)
          LIMIT ${MAX_RULES})`,
        [companyId, customerId, itemIds, day],
      ));
    } catch (err: any) {
      this.logger.error(`choice_customer_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Customer prices are temporarily unavailable',
      });
    }
    const decimal = (v: unknown) => (v === null || v === undefined ? null : new Prisma.Decimal(v as string));
    const dates = (r: any) => ({ effectiveFrom: r.effective_from as string, effectiveTo: (r.effective_to ?? null) as string | null });
    const on = (r: any) => ({ baseLevelCode: r.base_level_code as string, percent: new Prisma.Decimal(r.percent) });
    const toRow = (r: any): CustomerPriceRow =>
      r.kind === 'FIXED'
        ? { ...dates(r), kind: 'FIXED', unitPrice: new Prisma.Decimal(r.unit_price) }
        : r.kind === 'RULE'
          ? { ...dates(r), ...on(r), kind: 'RULE', ruleId: r.rule_id ?? null, unitPrice: decimal(r.unit_price), basePrice: decimal(r.base_price) }
          : { ...dates(r), ...on(r), kind: 'PERCENT', unitPrice: decimal(r.unit_price), basePrice: decimal(r.base_price) };
    return {
      prices: new Map(
        rows
          .filter((r) => r.item_id !== null)
          .map((r) => [
            r.item_id,
            {
              row: toRow(r),
              source: r.source ?? null,
              sampleCount: r.sample_count === null || r.sample_count === undefined ? null : Number(r.sample_count),
              lastDate: r.last_date ?? null,
              levelLabel: r.level_label ?? null,
            },
          ]),
      ),
      rules: rows.filter((r) => r.item_id === null).map((r) => ({ ...dates(r), ...on(r), ruleId: r.rule_id, scope: r.scope, scopeId: r.scope_id ?? null })),
      // Of any row: a customer with none has nothing saved to be behind
      ...(rows[0]?.customer_level ? { customer: { level: rows[0].customer_level as string, active: rows[0].customer_active === true } } : {}),
    };
  }

  /**
   * Whether a refresh that covers these prices of the customer is stopped (v_price_refreshes, P6e): asked only for prices that are
   * behind. Only a word on the screen, so a view that is down answers none rather than failing the check.
   */
  async stoppedRefreshes(companyId: string, customerId: string, itemIds: string[]): Promise<Set<string>> {
    try {
      const { rows } = await this.pool.query(
        `SELECT kind, key FROM v_price_refreshes WHERE company_id = $1 AND kind_key = 'CUSTOMER' AND key = $2 AND state = 'STOPPED'
         UNION ALL SELECT kind, key FROM v_price_refreshes WHERE company_id = $1 AND kind_key = 'ITEM' AND key = ANY($3::text[]) AND state = 'STOPPED'
         UNION ALL (SELECT kind, key FROM v_price_refreshes WHERE company_id = $1 AND kind_key = 'LEVEL' AND state = 'STOPPED' LIMIT 1)
         LIMIT 500`,
        [companyId, customerId, itemIds],
      );
      const items = rows.filter((r: any) => r.kind === 'ITEM').map((r: any) => r.key as string);
      return new Set(rows.some((r: any) => r.kind !== 'ITEM') ? itemIds : items);
    } catch (err: any) {
      this.logger.warn(`v_price_refreshes read failed: ${err.message}`);
      return new Set();
    }
  }

  /**
   * The company's outstanding and what is past its due date, for the desk overview: receivables' v_receivables_summary (0.2.0 Q4), one
   * row a book, summed on its indexes (the book's customers, the book's open bills due before today), not every customer's bills one by
   * one. No row: a book with no customer, all zero. A failed read is a 503.
   */
  async receivablesSummary(companyId: string): Promise<ReceivablesSummary> {
    const [row] = await this.read(
      'Receivables',
      `SELECT receivables, overdue_amount, overdue_customers FROM v_receivables_summary WHERE company_id = $1`,
      [companyId],
    );
    return {
      receivables: toNumber(row?.receivables ?? 0),
      overdueAmount: toNumber(row?.overdue_amount ?? 0),
      overdueCustomers: Number(row?.overdue_customers ?? 0),
    };
  }

  /**
   * Receipts in [start, end) by tender mode, every mode present, for the desk overview. A reversed receipt (status REVERSED,
   * receivables 0.2.0 piece 13a) is no collection: left out of both figures. A failed read is a 503.
   */
  async collectionsBetween(companyId: string, start: Date, end: Date): Promise<CollectionsSummary> {
    // created_at is timestamptz (P9): the range goes as ISO instants cast to timestamptz, so no zone can shift it
    const range = [companyId, sqlInstant(start), sqlInstant(end)];
    const [modes, totals] = await Promise.all([
      this.read(
        'Collections',
        `SELECT mode, SUM(amount) AS amount
           FROM v_receipt_components
          WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz AND status <> 'REVERSED'
          GROUP BY mode`,
        range,
      ),
      this.read(
        'Collections',
        `SELECT COALESCE(SUM(total), 0) AS total
           FROM v_receipts
          WHERE company_id = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz AND status <> 'REVERSED'`,
        range,
      ),
    ]);
    const byMode: Record<TenderMode, number> = { CASH: 0, UPI: 0, CARD: 0, BANK: 0, CHEQUE: 0 };
    for (const m of modes) byMode[m.mode as TenderMode] = toNumber(m.amount);
    return { byMode, total: toNumber(totals[0].total) };
  }

  /**
   * The order's counter receipt still standing (not REVERSED), or null: one row by receivables' unique ("orderId", context). A cancel
   * asks it first (0.2.0 test review, bug 9): money taken at the counter for an order that is then cancelled has no invoice to settle
   * and no undo (a counter receipt is never reversed), and its Tally voucher would wait for that invoice until a person closes it in
   * the Tally console, holding every later receipt of the book. A failed read is a 503: a cancel never guesses.
   */
  async activeCounterReceipt(companyId: string, orderId: string): Promise<{ id: string; receiptNo: string | null; total: number } | null> {
    const rows = await this.read(
      'Receipts',
      `SELECT receipt_id, receipt_no, total FROM v_receipts WHERE company_id = $1 AND order_id = $2 AND context = 'COUNTER' AND status <> 'REVERSED' LIMIT 1`,
      [companyId, orderId],
    );
    return rows[0] ? { id: rows[0].receipt_id, receiptNo: rows[0].receipt_no ?? null, total: toNumber(rows[0].total) } : null;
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
      `SELECT receipt_id, mode, amount FROM v_receipt_components WHERE company_id = $1 AND receipt_id = ANY($2::uuid[]) ORDER BY component_id`,
      [companyId, receipts.map((r) => r.receipt_id)],
    );
    return receipts.map((r) => ({
      id: r.receipt_id,
      receiptNo: r.receipt_no,
      context: r.context,
      total: toNumber(r.total),
      createdAt: (r.created_at as Date).toISOString(),
      components: components.filter((c) => c.receipt_id === r.receipt_id).map((c) => ({ mode: c.mode, amount: toNumber(c.amount) })),
    }));
  }

  /**
   * A customer bill in this book that already carries this number (an opening bill, a Tally-era bill-wise entry, a sale on
   * account), through v_customer_bills. A bring-in from Tally refuses a number already used; a failed read is a 503, never a guess.
   * 0.2.0 step 5-1: only a bill dated in `year` (1 April inclusive, the next 1 April exclusive); a number is used once per financial year.
   */
  async billWithRef(companyId: string, ref: string, year: { start: string; end: string }): Promise<{ billRef: string; orderId: string | null; opening: boolean } | null> {
    const rows = await this.read(
      'Customer bill',
      `SELECT bill_ref, order_id, opening FROM v_customer_bills WHERE company_id = $1 AND bill_ref = $2 AND bill_date >= $3::date AND bill_date < $4::date LIMIT 1`,
      [companyId, ref, year.start, year.end],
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

}

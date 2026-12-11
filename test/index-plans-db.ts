/**
 * Each frequent read of order-sales stays on its index (the index rule, 23 Nov 2026), proved small (the small-tests rule, 24 Nov
 * 2026): about ten rows a table, ANALYZE, then each statement EXPLAINed with SET LOCAL enable_seqscan = off, and the plan must
 * name the index meant for it, read as a range (an Index Cond), and, where the read is a page in the index's own order, with no
 * sort. At ten rows every index that holds the company costs about the same and the planner takes any of them, so each statement
 * is planned with the other indexes of its table dropped inside a transaction that is rolled back (the primary keys and the
 * constraints stay). The planner's choice at real size is not measured here (a staging-sized check, run only with the owner's
 * go-ahead): what is caught is a statement that no longer fits its index (a cast on the column, a column order, a missing
 * tie-breaker). It replaces the fixed-size
 * claims-volume.ts (40,000 orders) and paging-volume.ts (500,000 orders) of 0.1.0 (choice-doc plans/0.2.0/CODE-CLEANUP.md).
 *
 * The statements are the ones src really sends, captured from Prisma's query events while the real services run (the order lists,
 * the credit overrides and allowances, an order's trail and tags, the overview). Analytics' and procurement's reads
 * of this service's views are built in their own services' src, which is not in this repository: those are copied here by hand
 * (last resort), each naming the function it copies.
 *
 * Kept from the old suites at small size, as they are not about scale: the reader role reads every contract view and no table;
 * the claims totals agree with the table and read order_claims alone; keyset walks of the claims (by invoice date and by tag time,
 * both directions) neither repeat nor skip a tag while tags are added and removed between pages; a brand's pages are exactly its
 * tags; each list page is the table's own rows in order; walks by cursor of the order lists equal the table, into the block of
 * orders not invoiced yet too; the overview's counts.
 *
 * Throwaway databases only (port 5432 and a name without throwaway, test, scratch, tmp or temp are refused), with the init migration
 * and the contract views applied (_wip-0.2.0/tools/run-db-suite.sh does both):
 *   INDEX_PLANS_TEST_DATABASE_URL=postgresql://...:5433/throwaway_test npm run test:index-plans-db
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { OrdersService } from '../src/modules/orders/orders.service';
import { OrderWorkflowService } from '../src/modules/orders/order-workflow.service';
import { CreditAllowanceService } from '../src/modules/orders/credit-allowance.service';
import { BUSINESS_ZONE } from '../src/common/utils/date.util';
import { assertReaderReads } from './reader-views';
import { seedId } from '../prisma/seed-ids';
import { financialYearOf as financialYearStartOf } from '../src/common/utils/financial-year.util';
import { COUNT_CAP, DB_GAUGES, gaugeStatement } from '../src/modules/health/metric-gauges';

/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:${name}`);

Logger.overrideLogger(false);
const url = process.env.INDEX_PLANS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;
const READER = 'choice_order_reader';

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<unknown>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, String(err?.message ?? err).slice(0, 4_000)]);
  }
}

// ------------------------------------------------------------------ plans
const nodesOf = (p: any): any[] => [p, ...(p.Plans ?? []).flatMap(nodesOf)];
const describe = (p: any, depth = 0): string[] => [
  `${'  '.repeat(depth)}${p['Node Type']}${p['Scan Direction'] && p['Scan Direction'] !== 'Forward' ? ` ${p['Scan Direction']}` : ''}${p['Index Name'] ? ` using ${p['Index Name']}` : ''}${p['Relation Name'] ? ` on ${p['Relation Name']}` : ''}${p['Index Cond'] ? ` [${p['Index Cond']}]` : ''}`,
  ...(p.Plans ?? []).flatMap((c: any) => describe(c, depth + 1)),
];
const literal = (v: unknown): string =>
  v === null || v === undefined ? 'NULL' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : Array.isArray(v) ? `'{${v.map((x) => JSON.stringify(x)).join(',')}}'` : `'${String(v).replace(/'/g, "''")}'`;

interface PlanOpts {
  /** Run as this role (the contract views' reader). */
  role?: string;
  /** false: an ordered index scan is wanted (the old suite bounded the read to about a page), so a bitmap is not offered either. */
  bitmap?: boolean;
  /** As a prepared statement's generic plan. */
  generic?: boolean;
  /** The indexes meant for the read: every other index of their tables (but primary keys and constraints) is dropped first. */
  keep?: string[];
}
interface Expect {
  /** Every one of these indexes is in the plan. */
  index?: string | string[];
  /** At least one of these is in the plan (indexes that serve the read equally). */
  anyOf?: string[];
  /** No sort of any kind: the index gives the whole order. */
  noSort?: boolean;
  /** No full sort; an Incremental Sort behind an index's leading order is allowed (a unique number's id tie-breaker). */
  noFullSort?: boolean;
  backward?: boolean;
  /** The Index Cond of the first expected index matches each of these. */
  cond?: RegExp[];
  /** Relations the plan must not read (a LEFT JOIN PostgreSQL removes). */
  notRead?: string[];
  /** The read has no condition: the index is walked in its order from one end, under a LIMIT (no Index Cond expected). */
  walk?: boolean;
}

let pg: Client;

async function planOf(sql: string, params: unknown[], o: PlanOpts = {}): Promise<any> {
  await pg.query('BEGIN');
  try {
    await pg.query('SET LOCAL enable_seqscan = off');
    if (o.bitmap === false) await pg.query('SET LOCAL enable_bitmapscan = off');
    if (o.keep?.length) {
      // At ten rows every index that holds the company costs about the same (the primary key's range of ids too), and the planner
      // may take any: the other indexes of the table, its primary key among them, are dropped (rolled back below), so the plan
      // shows whether the statement fits the index meant for it. Other tables (a view's joins) keep theirs
      const { rows: others } = await pg.query(
        `SELECT format('%I', c.relname) AS name, format('%I', t.relname) AS tbl,
                (SELECT format('%I', k.conname) FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('p', 'u', 'x')) AS con
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
          WHERE i.indrelid IN (SELECT x.indrelid FROM pg_index x JOIN pg_class xc ON xc.oid = x.indexrelid WHERE xc.relname = ANY($1::text[]))
            AND c.relname <> ALL($1::text[])`,
        [o.keep],
      );
      for (const { name, tbl, con } of others) await pg.query(con ? `ALTER TABLE ${tbl} DROP CONSTRAINT ${con} CASCADE` : `DROP INDEX ${name}`);
    }
    if (o.role) await pg.query(`SET LOCAL ROLE ${o.role}`);
    let rows: any[];
    if (o.generic) {
      await pg.query('SET LOCAL plan_cache_mode = force_generic_plan');
      await pg.query(`PREPARE plan_check AS ${sql}`);
      rows = (await pg.query(`EXPLAIN (FORMAT JSON) EXECUTE plan_check${params.length ? `(${params.map(literal).join(', ')})` : ''}`)).rows;
    } else rows = (await pg.query(`EXPLAIN (FORMAT JSON) ${sql}`, params as any[])).rows;
    return rows[0]['QUERY PLAN'][0].Plan;
  } finally {
    await pg.query('ROLLBACK');
    if (o.generic) await pg.query('DEALLOCATE ALL');
  }
}

/** The plan names the expected index (and keeps the other promises); on failure the plan is printed. */
function assertPlan(plan: any, e: Expect, label: string) {
  const all = nodesOf(plan);
  const used = all.map((n) => n['Index Name']).filter(Boolean) as string[];
  const text = `${label}\n        ${describe(plan).join('\n        ')}`;
  const required = e.index === undefined ? [] : [e.index].flat();
  for (const index of required) assert.ok(used.includes(index), `expected ${index}: ${text}`);
  if (e.anyOf) assert.ok(e.anyOf.some((i) => used.includes(i)), `expected one of ${e.anyOf.join(', ')}: ${text}`);
  // Read as a range of the index, not walked whole: a cast on a column or a column out of order leaves no Index Cond
  const meant = [...required, ...(e.anyOf ?? [])];
  if (!e.walk) assert.ok(all.some((n) => meant.includes(n['Index Name']) && n['Index Cond']), `the index is walked whole, with no Index Cond: ${text}`);
  assert.ok(!all.some((n) => n['Node Type'] === 'Seq Scan'), `a Seq Scan: ${text}`);
  if (e.noSort) assert.ok(!all.some((n) => /Sort/.test(n['Node Type'])), `a sort, where the index gives the order: ${text}`);
  if (e.noFullSort) assert.ok(!all.some((n) => n['Node Type'] === 'Sort'), `a sort, where the index gives the order: ${text}`);
  if (e.backward) assert.ok(all.some((n) => n['Scan Direction'] === 'Backward'), `newest first should read the index backward: ${text}`);
  if (e.cond) {
    const node = all.find((n) => n['Index Name'] === (required[0] ?? e.anyOf?.find((i) => used.includes(i))));
    for (const re of e.cond) assert.ok(re.test(node?.['Index Cond'] ?? ''), `Index Cond does not match ${re}: ${text}`);
  }
  for (const rel of e.notRead ?? []) assert.ok(!all.some((n) => n['Relation Name'] === rel), `reads ${rel}: ${text}`);
}

async function expectPlan(sql: string, params: unknown[], e: Expect, label: string, o: PlanOpts = {}) {
  assertPlan(await planOf(sql, params, { keep: [...(e.index === undefined ? [] : [e.index].flat()), ...(e.anyOf ?? [])], ...o }), e, label);
}

// ------------------------------------------------------------------ analytics' claims reads (hand-copied: another service's src)
/**
 * Copied by hand from choice-analytics-reporting-service/src/modules/claims/claims.service.ts (pageOnIndex, tagPageSql and
 * tagTotalsSql), which builds the Possible claims page over v_order_claims; that file is not in this repository, so it cannot be
 * imported. Without the invoice-date residual and the after-a-loss-line position, which change no index. Keep it in step.
 */
type Keyset = 'invoice_date' | 'tagged_at';
interface TagScope {
  by: Keyset;
  dir: 'ASC' | 'DESC';
  supplierId?: string;
  brandIds?: string[];
  from: string;
  to: string;
  position?: { value: string; key: string } | null;
  take?: number;
}
function tagPageSql(s: TagScope): { sql: string; params: unknown[] } {
  const values: unknown[] = [];
  const add = (v: unknown, cast?: string) => (values.push(v), cast ? `$${values.length}::${cast}` : `$${values.length}`);
  const cast = s.by === 'invoice_date' ? 'date' : 'timestamptz';
  const toInclusive = s.by === 'invoice_date';
  const cmp = s.dir === 'DESC' ? '<' : '>';
  const instant = (v: string) => (cast === 'date' ? v : new Date(v).toISOString());
  const start = s.position?.value;
  const startsLater = start !== undefined && s.dir === 'ASC' && instant(start) > instant(s.from);
  const endsEarlier = start !== undefined && s.dir === 'DESC' && instant(start) < instant(s.to);
  const company = add('CTL', 'text');
  const from = add(startsLater ? start : s.from, cast);
  const to = add(endsEarlier ? start : s.to, cast);
  const ids = s.brandIds ?? [];
  const supplier = s.supplierId ? add(s.supplierId, 'uuid') : null;
  const several = ids.length > 1;
  const list = several ? add(ids, 'uuid[]') : null;
  const brand = several ? 'b.id' : ids.length ? add(ids[0], 'uuid') : null;
  const at = s.position ? add(s.position.value, cast) : '';
  const keyAt = s.position ? add(s.position.key, 'text') : '';
  const row = (cols: string[], op: string, vals: string[]) => `(${cols.join(', ')}) ${op} (${vals.join(', ')})`;
  const toOp = toInclusive || endsEarlier ? '<=' : '<';
  let where: string[];
  let after: string | null = null;
  let order: string[];
  if (supplier && brand) {
    where = ['company_id = ' + company, `supplier_id = ${supplier}`, `brand_id = ${brand}`, `${s.by} >= ${from}`, `${s.by} ${toOp} ${to}`];
    if (s.position) after = row([s.by, 'claim_key'], cmp, [at, keyAt]);
    order = [s.by, 'claim_key'];
  } else {
    const lead: [string, string][] = [['company_id', company]];
    if (supplier) lead.push(['supplier_id', supplier]);
    else if (brand) lead.push(['brand_id', brand]);
    const cols = lead.map(([c]) => c);
    const vals = lead.map(([, v]) => v);
    if (several) {
      where = [row([...cols, s.by], '>=', [...vals, from]), row([...cols, s.by], toOp, [...vals, to])];
      if (s.position) after = row([...cols, s.by, 'claim_key'], cmp, [...vals, at, keyAt]);
    } else {
      where = [...lead.map(([c, v]) => `${c} = ${v}`), `${s.by} >= ${from}`, `${s.by} ${toOp} ${to}`];
      if (s.position) after = row([...cols, s.by, 'claim_key'], cmp, [...vals, at, keyAt]);
    }
    order = [...cols, s.by, 'claim_key'];
  }
  const zone = add(BUSINESS_ZONE, 'text');
  const take = Math.trunc(s.take ?? 100);
  const columns = `claim_key AS tag_key, order_id, order_item_id, invoice_no, invoice_date::text AS date, customer_id, customer_name, item_id, item_name, brand, brand_id,
         supplier_id, supplier_name, expected_amount, note, tagged_by, tagged_at, (tagged_at AT TIME ZONE ${zone})::date::text AS tagged_on`;
  const inner = `SELECT ${columns}
       FROM v_order_claims
       WHERE ${[...where, ...(after === null ? [] : [after])].join(' AND ')}
       ORDER BY ${order.map((c) => `${c} ${s.dir}`).join(', ')}
       LIMIT ${take}`;
  const outer = `${s.by === 'tagged_at' ? 'x.tagged_at' : 'x.date'} ${s.dir}, x.tag_key ${s.dir}`;
  return { sql: list === null ? inner : `SELECT x.* FROM unnest(${list}) AS b(id) CROSS JOIN LATERAL (${inner}) x\n       ORDER BY ${outer}\n       LIMIT ${take}`, params: values };
}
function tagTotalsSql(s: { by: Keyset; from: string; to: string; supplierId?: string; brandIds?: string[] }): { sql: string; params: unknown[] } {
  const values: unknown[] = [];
  const add = (v: unknown, cast: string) => (values.push(v), `$${values.length}::${cast}`);
  const where = [`company_id = ${add('CTL', 'text')}`];
  if (s.by === 'tagged_at') where.push(`tagged_at >= ${add(s.from, 'timestamptz')}`, `tagged_at < ${add(s.to, 'timestamptz')}`);
  else where.push(`invoice_date >= ${add(s.from, 'date')}`, `invoice_date <= ${add(s.to, 'date')}`);
  if (s.supplierId) where.push(`supplier_id = ${add(s.supplierId, 'uuid')}`);
  const ids = s.brandIds ?? [];
  if (ids.length === 1) where.push(`brand_id = ${add(ids[0], 'uuid')}`);
  else if (ids.length) where.push(`brand_id = ANY(${add(ids, 'uuid[]')})`);
  return { sql: `SELECT COUNT(*)::int AS tags, COALESCE(SUM(expected_amount), 0) AS expected FROM v_order_claims WHERE ${where.join(' AND ')}`, params: values };
}

// ------------------------------------------------------------------ the rows
const T0 = Date.parse('2026-01-05T04:00:00.000Z');
const hours = (h: number) => new Date(T0 + h * 3_600_000);
const ORDER = (g: number) => tid(`order-${g}`);
const ITEM = (g: number) => tid(`order-item-${g}`);
const DRV7 = tid('drv-7');
const DRV8 = tid('drv-8');
const CHK7 = tid('chk-7');
const CHK8 = tid('chk-8');
const SUP7 = tid('sup-7');
const SUP8 = tid('sup-8');
const BRAND7 = tid('brand-7');
const BRAND_NEW = tid('brand-new');
const BRAND_LATE = tid('brand-late');
const BRAND_NONE = tid('brand-none');

interface OrderSeed {
  g: number;
  company: 'CTL' | 'FS';
  status: string;
  channel: 'INSTITUTIONAL' | 'RETAIL' | 'LULU';
  priority?: 'URGENT' | 'STANDARD';
  pay?: string | null;
  delivery: boolean;
  invoiced: boolean;
  driver?: string | null; // delivered by
  tripDriver?: string | null;
  trip?: string | null;
  checker: string;
  receipt?: boolean;
  sister?: string | null;
  at: number; // creation, hours after T0
}
// Eight orders of CTL, two of FS; orders 1 and 2 share every moment (a tie broken by the id)
const ORDERS: OrderSeed[] = [
  { g: 1, company: 'CTL', status: 'DELIVERED', channel: 'RETAIL', pay: 'CREDIT', delivery: true, invoiced: true, driver: DRV7, trip: tid('trip-1'), checker: CHK7, sister: 'FS', at: 0 },
  { g: 2, company: 'CTL', status: 'DELIVERED', channel: 'LULU', priority: 'URGENT', pay: 'CREDIT', delivery: true, invoiced: true, driver: DRV7, trip: tid('trip-1'), checker: CHK7, at: 0 },
  { g: 3, company: 'CTL', status: 'DELIVERED', channel: 'RETAIL', pay: 'SPLIT', delivery: true, invoiced: true, driver: DRV7, trip: tid('trip-2'), checker: CHK8, sister: 'FS', at: 5 },
  { g: 4, company: 'CTL', status: 'COMPLETED_COUNTER', channel: 'LULU', pay: 'CASH', delivery: false, invoiced: true, checker: CHK7, receipt: true, sister: 'FS', at: 30 },
  { g: 5, company: 'CTL', status: 'COMPLETED_COUNTER', channel: 'LULU', pay: 'CASH', delivery: false, invoiced: true, checker: CHK8, receipt: true, at: 54 },
  { g: 6, company: 'CTL', status: 'OUT_FOR_DELIVERY', channel: 'INSTITUTIONAL', priority: 'URGENT', pay: 'CREDIT', delivery: true, invoiced: true, tripDriver: DRV7, trip: tid('trip-3'), checker: CHK7, at: 80 },
  { g: 7, company: 'CTL', status: 'CREDIT_HOLD', channel: 'INSTITUTIONAL', delivery: true, invoiced: false, checker: CHK8, at: 100 },
  { g: 8, company: 'CTL', status: 'CANCELLED', channel: 'INSTITUTIONAL', delivery: true, invoiced: false, checker: CHK7, at: 120 },
  { g: 9, company: 'FS', status: 'DELIVERED', channel: 'RETAIL', pay: 'CREDIT', delivery: true, invoiced: true, driver: DRV8, trip: tid('trip-9'), checker: CHK8, at: 10 },
  { g: 10, company: 'FS', status: 'DRAFT', channel: 'INSTITUTIONAL', delivery: true, invoiced: false, checker: CHK8, at: 140 },
];
// B4 (0.2.0 step 2a-1): the snapshot customer type, the credit status, the godown's issues and the biller, spread so each filter has a few
const CUSTOMER_TYPE = (g: number) => (g % 2 === 0 ? 'HORECA' : 'SUPERMARKET');
const CREDIT_STATUS = (g: number) => (['APPROVED', 'WARNED', 'BLOCKED'] as const)[g % 3];
const ISSUES = (g: number): string[] => (g === 3 ? ['DAMAGED', 'SHORTAGE'] : [2, 6, 9].includes(g) ? ['DAMAGED'] : []);
const BILLER = (g: number) => tid(g % 2 === 0 ? 'usr-bil' : 'usr-bil-2');

async function seed() {
  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  for (const o of ORDERS) {
    const at = hours(o.at);
    const invoicedAt = o.invoiced ? hours(o.at + 2) : null;
    const delivered = o.status === 'DELIVERED' ? hours(o.at + 24) : null;
    const completed = o.receipt ? hours(o.at + 1) : null;
    await pg.query(
      `INSERT INTO sales_orders (id, "companyId", "orderNo", "customerId", "customerName", "billingAgentId", "priceLevel", "placeOfSupply", subtotal, "cgstAmount", "sgstAmount", "igstAmount", "grandTotal",
                                 "createdAt", "updatedAt", status, channel, priority, "paymentMode", "deliveryRequired", "invoiceNo", "invoiceDate", "invoicedAt", "releasedAt", "deliveredAt",
                                 "deliveredByDriverId", "deliveryTripId", "tripDriverId", "inventoryCheckerId", "wantedBy", "completedAt", "receiptNo", "receiptId", "sisterCompany", "submittedAt", "verifiedAt",
                                 "customerType", "creditStatus", "discrepancyReasons", "deliveredLate")
       VALUES ($1, $2, $3, $4, $5, $6, 'INSTITUTIONAL', '32', 100, 2.5, 2.5, 0, 105, $7, now(), $8::"OrderStatus", $9::"SalesChannel", $10::"OrderPriority", $11, $12, $13,
               ($14::timestamptz AT TIME ZONE '${BUSINESS_ZONE}')::date, $14, $14, $15, $16, $17, $18, $19,
               CASE WHEN $28::boolean IS FALSE THEN ($15::timestamptz AT TIME ZONE '${BUSINESS_ZONE}')::date ELSE ($7::timestamptz)::date END,
               $20, $21, $22, $23, $7, $24, $25, $26::"CreditStatus", $27::"DiscrepancyReason"[], $28::boolean)`,
      [
        ORDER(o.g), o.company, `ORD-${String(o.g).padStart(4, '0')}`, tid(`customer-${o.g % 3}`), `Customer ${o.g % 3}`, BILLER(o.g), iso(at), o.status, o.channel, o.priority ?? 'STANDARD', o.pay ?? null, o.delivery,
        o.invoiced ? `INV-${o.g}` : null, iso(invoicedAt), iso(delivered), o.driver ?? null, o.trip ?? null, o.tripDriver ?? null, o.checker, iso(completed), o.receipt ? `R-${o.g}` : null, o.receipt ? tid(`receipt-${o.g}`) : null,
        o.sister ?? null, o.invoiced ? iso(hours(o.at + 0.5)) : null,
        CUSTOMER_TYPE(o.g), CREDIT_STATUS(o.g), ISSUES(o.g),
        // Late or on time, as the delivered event stores it (0.2.0 step 5-15, Q17): wanted by the day of creation, so a delivery the
        // next day is late; order 3 was wanted by its delivery day
        delivered ? o.g !== 3 : null,
      ],
    );
    await pg.query(
      `INSERT INTO order_items (id, "orderId", "itemId", sku, "itemName", uom, "godownId", "requestedQty", "unitPrice", "gstRate", "taxableAmount", "cgstAmount", "sgstAmount", "igstAmount", "lineTotal")
       VALUES ($1, $2, $3, 'S', 'Item', 'Nos', $4, 1, 50, 5, 50, 1.25, 1.25, 0, 52.5)`,
      [ITEM(o.g), ORDER(o.g), tid(`item-${o.g % 4}`), tid('gdn-1')],
    );
    await pg.query(`INSERT INTO order_checks (id, "userId", "companyId", "createdAt") VALUES ($1, $2, $3, $4)`, [ORDER(o.g), o.checker, o.company, iso(at)]);
    // As order-workflow writes them with discrepancyReasons (recordIssues)
    for (const reason of ISSUES(o.g)) await pg.query(`INSERT INTO order_issues (id, reason, "companyId", "createdAt") VALUES ($1, $2::"DiscrepancyReason", $3, $4)`, [ORDER(o.g), reason, o.company, iso(at)]);
  }
  // One order's trail: ten entries, two to each moment
  for (let i = 0; i < 10; i += 1) {
    await pg.query(
      `INSERT INTO order_audit_logs (id, "orderId", "fromStatus", "toStatus", "actorId", "actorRole", note, timestamp) VALUES ($1, $2, 'VERIFIED', 'VERIFIED', 'usr', 'BILLING', 'EDIT', $3)`,
      [tid(`audit-${i}`), ORDER(1), hours(200 + Math.floor(i / 2)).toISOString()],
    );
  }
  // Credit overrides of six orders
  const overrideStatus = ['PENDING', 'APPROVED', 'APPROVED', 'REJECTED', 'APPROVED', 'PENDING'];
  for (let g = 1; g <= 6; g += 1) {
    await pg.query(
      `INSERT INTO credit_overrides (id, "companyId", "orderId", "customerId", "orderAmount", reasons, "requestedBy", status, "createdAt", "decidedAt")
       VALUES ($1, 'CTL', $2, $3, 100, '[]', 'usr', $4::"OverrideStatus", $5, $5)`,
      [tid(`override-${g}`), ORDER(g), tid(`customer-${g % 3}`), overrideStatus[g - 1], hours(g === 2 ? 1 : g).toISOString()],
    );
  }
  // Allowances of six orders, and four uses
  const allowance = [['STANDING', 'ENDED'], ['TODAY', 'ENDED'], ['TODAY', 'REVOKED'], ['TODAY', 'ENDED'], ['STANDING', 'REVOKED'], ['TODAY', 'ENDED']];
  for (let g = 1; g <= 6; g += 1) {
    const at = hours(g === 2 ? 1 : g);
    await pg.query(
      `INSERT INTO credit_allowances (id, "companyId", "customerId", "customerName", kind, "amountPerDay", "startDate", "endDate", status, "sourceOrderId", "sourceOrderNo", "grantedBy", reason, "createdAt", "updatedAt")
       VALUES ($1, 'CTL', $2, 'C', $3::"CreditAllowanceKind", 100, $4::date, $4::date, $5::"CreditAllowanceStatus", $6, $7, 'usr', 'r', $8, now())`,
      [tid(`allowance-${g}`), tid(`customer-${g % 3}`), allowance[g - 1][0], at.toISOString().slice(0, 10), allowance[g - 1][1], ORDER(g), `ORD-${g}`, at.toISOString()],
    );
    if (g <= 4) {
      await pg.query(
        `INSERT INTO credit_allowance_uses (id, "allowanceId", "orderId", "businessDate", amount, kind, "actorId", at) VALUES ($1, $2, $3, $4::date, 10, 'USE', 'u', $5)`,
        [tid(`use-${g}`), tid(`allowance-${g}`), ORDER(g), at.toISOString().slice(0, 10), at.toISOString()],
      );
    }
  }
  // Ten claim tags of CTL: whole-sale tags of orders 1 to 5, and the lines of orders 1 to 5. Invoice dates in pairs, tag times
  // in pairs, so ties are broken by the key; brands and suppliers spread so each filter has a few
  const brands = [BRAND7, BRAND7, BRAND_NEW, BRAND_LATE, BRAND7, BRAND_NEW, BRAND7, BRAND_LATE, tid('brand-other'), BRAND7];
  for (let i = 0; i < 10; i += 1) {
    const g = 1 + (i % 5);
    const whole = i < 5;
    await pg.query(
      `INSERT INTO order_claims (id, "orderId", "orderItemId", "companyId", "invoiceDate", "brandId", brand, "supplierId", "supplierName", "expectedAmount", note, "taggedBy", "taggedAt")
       VALUES ($1, $2, $3, 'CTL', $4::date, $5, $6, $7, $8, $9, $10, 'usr-bil', $11)`,
      [whole ? `order:${ORDER(g)}` : ITEM(g), ORDER(g), whole ? null : ITEM(g), `2026-01-${String(10 + Math.floor(i / 2)).padStart(2, '0')}`, brands[i], `Brand ${i}`, i % 3 === 0 ? SUP7 : SUP8, 'Supplier', 100 + i, whole ? null : 'Scheme', hours(300 + Math.floor(i / 2) * 3).toISOString()],
    );
  }
  await pg.query('ANALYZE sales_orders, order_items, order_checks, order_audit_logs, credit_overrides, credit_allowances, credit_allowance_uses, order_claims, order_issues');
}

/** A whole-sale tag of an order, made now, as the tag route writes it. */
async function addWholeSaleTag(g: number, invoiceDate: string, taggedAt: string): Promise<string> {
  const id = `order:${ORDER(g)}`;
  await pg.query(
    `INSERT INTO order_claims (id, "orderId", "orderItemId", "companyId", "invoiceDate", "brandId", brand, "supplierId", "supplierName", "expectedAmount", "taggedBy", "taggedAt")
     VALUES ($1, $2, NULL, 'CTL', $3::date, $4, 'Brand 7', $5, 'Supplier', 250, 'usr-bil', $6)`,
    [id, ORDER(g), invoiceDate, BRAND7, SUP7, taggedAt],
  );
  return id;
}

async function main() {
  if (!url) {
    console.error('Set INDEX_PLANS_TEST_DATABASE_URL (or DATABASE_URL) to a throwaway PostgreSQL database (see the top of this file).');
    process.exit(2);
  }
  const target = new URL(url);
  const database = target.pathname.replace(/^\//, '');
  if ((target.port || '5432') === '5432' || !THROWAWAY.test(database)) {
    console.error(`Refused: "${database}" on port ${target.port || '5432'} does not look like a throwaway database (never port 5432; the name says throwaway, test, scratch, tmp or temp).`);
    process.exit(2);
  }
  pg = new Client({ connectionString: url.replace(/\?.*$/, '') });
  await pg.connect();
  const prisma = new PrismaClient({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
  const captured: { query: string; params: string }[] = [];
  (prisma as any).$on('query', (e: any) => captured.push({ query: e.query, params: e.params }));
  const bare = (cls: any, over: any = {}) => Object.assign(Object.create(cls.prototype), { prisma, staffReader: { namesOf: async () => new Map() }, logger: { warn() {} }, ...over });
  const orders = bare(OrdersService, { assertExists: async () => undefined });
  const workflow = bare(OrderWorkflowService);
  const allowances = bare(CreditAllowanceService, { now: () => new Date(), staffNames: async () => new Map(), usedOn: async () => new Map() });

  try {
    const { rows: existing } = await pg.query(`SELECT count(*)::int AS n FROM sales_orders`);
    if (existing[0].n > 0) throw new Error('This database already has orders: give the suite an empty throwaway database with the init and the views applied.');
    await seed();

    // ---------------------------------------------------------------- grants
    await check('Every contract view is read as the reader role, and no base table', async () => {
      const seen = await assertReaderReads(pg);
      assert.ok(seen.views > 10 && seen.tables > 5, JSON.stringify(seen));
    });

    // ---------------------------------------------------------------- tally-sync's scan of the invoices (0.2.0 piece 12)
    await check("v_tally_sales: tally-sync's scan by (changed_at, doc_id), 100 a page (owner-reader.service.ts headerPage), as the reader: sales_orders (\"companyId\", \"tallyChangedAt\", id), no sort, from the start and after a mark", async () => {
      const index = 'sales_orders_companyId_tallyChangedAt_id_idx';
      const sql = 'SELECT * FROM v_tally_sales WHERE company_id = $1 AND changed_at >= $2::timestamptz AND (changed_at, doc_id) > ($3::timestamptz, $4::uuid) ORDER BY changed_at, doc_id LIMIT 100';
      const mark = (await pg.query('SELECT changed_at, doc_id FROM v_tally_sales WHERE company_id = $1 ORDER BY changed_at, doc_id OFFSET 1 LIMIT 1', ['CTL'])).rows[0];
      assert.ok(mark, 'invoices to scan');
      for (const [label, after] of [['from the start', ['2020-01-01T00:00:00Z', '00000000-0000-0000-0000-000000000000']], ['after a mark', [mark.changed_at.toISOString(), mark.doc_id]]] as const) {
        const plan = await planOf(sql, ['CTL', '2020-01-01T00:00:00Z', ...after], { role: READER, bitmap: false, keep: [index] });
        assertPlan(plan, { index, noSort: true }, label);
      }
    });

    // ---------------------------------------------------------------- analytics' sale facts re-read changed invoices (0.2.0 step 2a-1, Q6)
    await check("v_analytics_orders.changed_at: analytics' CHANGES:<company> watermark by (changed_at, order_id), 100 a page (sale-facts.service.ts sourceReadSql), as the reader: sales_orders (\"companyId\", \"tallyChangedAt\", id), no sort, open and with an upper mark", async () => {
      const index = 'sales_orders_companyId_tallyChangedAt_id_idx';
      const open = 'SELECT order_id AS id, changed_at AS t FROM v_analytics_orders WHERE changed_at IS NOT NULL AND (changed_at, order_id) > ($1::timestamptz, $2::uuid) AND company_id = $3 ORDER BY changed_at, order_id LIMIT 100';
      const upTo = 'SELECT order_id AS id, changed_at AS t FROM v_analytics_orders WHERE changed_at IS NOT NULL AND (changed_at, order_id) > ($1::timestamptz, $2::uuid) AND (changed_at, order_id) <= ($3::timestamptz, $4::uuid) AND company_id = $5 ORDER BY changed_at, order_id LIMIT 100';
      const nil = '00000000-0000-0000-0000-000000000000';
      for (const [label, sql, params] of [
        ['open', open, ['2020-01-01T00:00:00Z', nil, 'CTL']],
        ['with an upper mark', upTo, ['2020-01-01T00:00:00Z', nil, '2999-01-01T00:00:00Z', nil, 'CTL']],
      ] as const) {
        const plan = await planOf(sql, [...params], { role: READER, bitmap: false, keep: [index] });
        assertPlan(plan, { index, noSort: true }, label);
      }
      const { rows } = await pg.query(open, ['2020-01-01T00:00:00Z', nil, 'CTL']);
      assert.strictEqual(rows.length, ORDERS.filter((o) => o.company === 'CTL').length, 'every order of the book, by its change');
    });

    await check('sales_orders "tallyChangedAt" (0.2.0 piece 12, the init\'s trigger): moves when an invoice is made ready, edited or cancelled where Tally sees it, never on a later delivery status', async () => {
      await pg.query('BEGIN');
      try {
        const o = (await pg.query(`SELECT id FROM sales_orders WHERE "invoicedAt" IS NOT NULL AND status = 'OUT_FOR_DELIVERY' LIMIT 1`)).rows[0];
        assert.ok(o, 'an invoice out for delivery');
        const old = new Date('2020-01-01T00:00:00Z');
        const at = async () => (await pg.query('SELECT "tallyChangedAt" AS t FROM sales_orders WHERE id = $1', [o.id])).rows[0].t as Date;
        // v_tally_sales version (0.2.0 piece 13): one more each time tallyChangedAt moves, by the same trigger
        const version = async () => Number((await pg.query('SELECT "tallyVersion" AS v FROM sales_orders WHERE id = $1', [o.id])).rows[0].v);
        const v0 = await version();
        const reset = () => pg.query('UPDATE sales_orders SET "tallyChangedAt" = $2 WHERE id = $1', [o.id, old]);
        await reset();
        assert.strictEqual((await at()).getTime(), old.getTime(), 'nothing Tally sees changed: left as it was');
        await pg.query(`UPDATE sales_orders SET status = 'DELIVERED' WHERE id = $1`, [o.id]);
        assert.strictEqual((await at()).getTime(), old.getTime(), 'delivered after it was ready: no change for Tally');
        await pg.query('UPDATE sales_orders SET "grandTotal" = "grandTotal" + 1 WHERE id = $1', [o.id]);
        assert.ok((await at()) > old, 'an amount on the voucher changed: moved');
        assert.strictEqual(await version(), v0 + 1, 'version: one more on the change Tally must hear, none on the delivery');
        await reset();
        await pg.query(`UPDATE sales_orders SET status = 'CANCELLED' WHERE id = $1`, [o.id]);
        assert.ok((await at()) > old, 'cancelled: moved');
        await reset();
        await pg.query(`UPDATE sales_orders SET status = 'VERIFIED', "releasedAt" = NULL WHERE id = $1`, [o.id]);
        await reset();
        await pg.query(`UPDATE sales_orders SET status = 'ASSIGNED_TO_VEHICLE' WHERE id = $1`, [o.id]);
        assert.ok((await at()) > old, 'made ready (dispatched): moved');
      } finally {
        await pg.query('ROLLBACK');
      }
    });

    // ---------------------------------------------------------------- the claims (analytics' Possible claims, through v_order_claims)
    const R = { role: READER };
    const ORDERED = { role: READER, bitmap: false };
    const DATES = { from: '2026-01-01', to: '2026-01-31' };
    const MOMENTS = { from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' };
    const mid = { invoice_date: { value: '2026-01-12', key: 'm' }, tagged_at: { value: hours(306).toISOString(), key: 'm' } };

    await check('The claims page by invoice date and by tag time, ascending and descending, first page and after a cursor: order_claims ("companyId", the date, id), no sort, newest first backward, each order and line by primary key', async () => {
      for (const by of ['invoice_date', 'tagged_at'] as const) {
        const index = by === 'invoice_date' ? 'order_claims_companyId_invoiceDate_id_idx' : 'order_claims_companyId_taggedAt_id_idx';
        const range = by === 'invoice_date' ? DATES : MOMENTS;
        for (const dir of ['ASC', 'DESC'] as const) for (const position of [null, mid[by]]) {
          const { sql, params } = tagPageSql({ by, dir, ...range, position });
          const plan = await planOf(sql, params, { ...ORDERED, keep: [index] });
          const label = `${by} ${dir}${position ? ' after a cursor' : ''}`;
          assertPlan(plan, { index, noSort: true, backward: dir === 'DESC', cond: position ? [/ROW\("companyId", "(invoiceDate|taggedAt)", id\) [<>] ROW\(/] : [/"companyId" = /] }, label);
          for (const table of ['sales_orders', 'order_items']) {
            assert.ok(nodesOf(plan).some((n) => n['Relation Name'] === table && /^(sales_orders|order_items)_pkey$/.test(n['Index Name'] ?? '')), `${label}: ${table} by primary key\n        ${describe(plan).join('\n        ')}`);
          }
        }
      }
    });

    await check('The claims page filtered by a supplier, or by one brand, by invoice date and by tag time, both directions, first and after a cursor: ("companyId", "supplierId" or "brandId", the date, id), the filter and the cursor in the Index Cond', async () => {
      for (const by of ['invoice_date', 'tagged_at'] as const) {
        const col = by === 'invoice_date' ? 'invoiceDate' : 'taggedAt';
        const range = by === 'invoice_date' ? DATES : MOMENTS;
        for (const [filter, scope] of [['supplier', { supplierId: SUP7 }], ['brand', { brandIds: [BRAND7] }]] as [string, Partial<TagScope>][]) {
          const key = filter === 'supplier' ? 'supplierId' : 'brandId';
          for (const dir of ['ASC', 'DESC'] as const) for (const position of [null, mid[by]]) {
            const { sql, params } = tagPageSql({ by, dir, ...range, ...scope, position });
            // The old suite allowed a sort of the filter's few rows by invoice date; by tag time it asked for none
            const ordered = by === 'tagged_at';
            await expectPlan(sql, params, {
              index: `order_claims_companyId_${key}_${col}_id_idx`,
              noSort: ordered,
              backward: ordered && dir === 'DESC',
              cond: [position ? new RegExp(`ROW\\("companyId", "${key}", "${col}", id\\) [<>] ROW\\(`) : new RegExp(`"${key}" = `)],
            }, `${by} ${filter} ${dir}${position ? ' after a cursor' : ''}`, ordered ? ORDERED : R);
          }
        }
      }
    });

    await check('A page by a brand and those merged into it (several ids), by invoice date and by tag time, both directions, first and after a cursor: a read per id on ("companyId", "brandId", the date, id), the whole key in the Index Cond, nothing filtered', async () => {
      for (const by of ['invoice_date', 'tagged_at'] as const) {
        const col = by === 'invoice_date' ? 'invoiceDate' : 'taggedAt';
        const index = `order_claims_companyId_brandId_${col}_id_idx`;
        const range = by === 'invoice_date' ? DATES : MOMENTS;
        for (const ids of [[BRAND7, BRAND_NEW], [BRAND7, BRAND_NEW, BRAND_LATE, BRAND_NONE]]) for (const dir of ['ASC', 'DESC'] as const) for (const position of [null, mid[by]]) {
          const { sql, params } = tagPageSql({ by, dir, ...range, brandIds: ids, position });
          const label = `${by} ${dir} ${ids.length} ids${position ? ' after a cursor' : ''}`;
          const plan = await planOf(sql, params, { ...ORDERED, keep: [index] });
          // The pages of the ids are merged by a sort of a page each at most
          assertPlan(plan, { index, cond: [new RegExp(`ROW\\("companyId", "brandId", "${col}"${position ? ', id' : ''}\\)`)] }, label);
          const tags = nodesOf(plan).filter((n) => n['Relation Name'] === 'order_claims');
          assert.deepStrictEqual(tags.map((n) => n['Index Name']), [index], `${label}\n        ${describe(plan).join('\n        ')}`);
          assert.ok(!tags[0].Filter, `${label}: nothing filtered after the index: ${tags[0].Filter}`);
        }
      }
    });

    await check('A supplier and a brand together (one id and several), by invoice date and by tag time, both ways, first and after a cursor: ("companyId", "supplierId", "brandId", the date, id)', async () => {
      for (const by of ['invoice_date', 'tagged_at'] as const) {
        const col = by === 'invoice_date' ? 'invoiceDate' : 'taggedAt';
        const range = by === 'invoice_date' ? DATES : MOMENTS;
        for (const ids of [[BRAND7], [BRAND7, BRAND_LATE]]) for (const dir of ['ASC', 'DESC'] as const) for (const position of [null, mid[by]]) {
          const { sql, params } = tagPageSql({ by, dir, ...range, supplierId: SUP7, brandIds: ids, position });
          await expectPlan(sql, params, { index: `order_claims_companyId_supplierId_brandId_${col}_id_idx` }, `${by} ${dir} ${ids.length} id(s)${position ? ' after a cursor' : ''}`, ORDERED);
        }
      }
    });

    await check('The claims totals (COUNT, SUM) under each filter, by invoice date and by tag time: the matching index, order_claims alone (both LEFT JOINs removed), and they agree with the table', async () => {
      for (const by of ['invoice_date', 'tagged_at'] as const) {
        const col = by === 'invoice_date' ? 'invoiceDate' : 'taggedAt';
        const range = by === 'invoice_date' ? DATES : MOMENTS;
        const cases: [string, { supplierId?: string; brandIds?: string[] }, string, string][] = [
          ['company and range', {}, `order_claims_companyId_${col}_id_idx`, ''],
          ['and supplier', { supplierId: SUP7 }, `order_claims_companyId_supplierId_${col}_id_idx`, ` AND "supplierId" = '${SUP7}'`],
          ['and brand', { brandIds: [BRAND7] }, `order_claims_companyId_brandId_${col}_id_idx`, ` AND "brandId" = '${BRAND7}'`],
          ['and a merged brand', { brandIds: [BRAND7, BRAND_NEW, BRAND_NONE] }, `order_claims_companyId_brandId_${col}_id_idx`, ` AND "brandId" IN ('${BRAND7}', '${BRAND_NEW}', '${BRAND_NONE}')`],
        ];
        for (const [label, scope, index, extra] of cases) {
          const { sql, params } = tagTotalsSql({ by, ...range, ...scope });
          await expectPlan(sql, params, { index, notRead: ['sales_orders', 'order_items'] }, `${by} totals, ${label}`, R);
          await pg.query(`SET ROLE ${READER}`);
          const [got] = (await pg.query(sql, params as any[]).finally(() => pg.query('RESET ROLE'))).rows;
          const window = by === 'invoice_date' ? `"invoiceDate" >= $1::date AND "invoiceDate" <= $2::date` : `"taggedAt" >= $1::timestamptz AND "taggedAt" < $2::timestamptz`;
          const [want] = (await pg.query(`SELECT COUNT(*)::int AS tags, COALESCE(SUM("expectedAmount"), 0) AS expected FROM order_claims WHERE "companyId" = 'CTL' AND ${window}${extra}`, [range.from, range.to])).rows;
          assert.deepStrictEqual(got, want, `${by} ${label}`);
          assert.ok(got.tags > 0, `${by} ${label}: some tags`);
        }
      }
    });

    await check('The tags of one order, as the order view reads them (prisma.orderClaim.findMany by orderId): order_claims ("orderId")', async () => {
      captured.length = 0;
      await prisma.orderClaim.findMany({ where: { orderId: ORDER(1) } });
      const sent = captured.find((c) => /FROM "public"."order_claims"/.test(c.query))!;
      await expectPlan(sent.query, JSON.parse(sent.params), { index: 'order_claims_orderId_idx' }, 'tags of an order');
    });

    /** A keyset walk of the claims as analytics pages them, `between` run after each page. */
    const walkTags = async (s: Omit<TagScope, 'position' | 'take'>, take: number, between: (page: number) => Promise<void>) => {
      const seen: string[] = [];
      let position: { value: string; key: string } | null = null;
      for (let page = 0; page < 50; page += 1) {
        const { sql, params } = tagPageSql({ ...s, position, take });
        await pg.query(`SET ROLE ${READER}`);
        const { rows } = await pg.query(sql, params as any[]).finally(() => pg.query('RESET ROLE'));
        if (rows.length === 0) break;
        seen.push(...rows.map((r) => r.tag_key as string));
        const last = rows[rows.length - 1];
        position = { value: s.by === 'invoice_date' ? last.date : (last.tagged_at as Date).toISOString(), key: last.tag_key };
        await between(page);
      }
      return seen;
    };
    const keysOf = async (by: Keyset, dir: 'ASC' | 'DESC', range: { from: string; to: string }, brandIds?: string[]) => {
      const col = by === 'invoice_date' ? 'invoiceDate' : 'taggedAt';
      const upper = by === 'invoice_date' ? '<=' : '<';
      return (await pg.query(`SELECT id FROM order_claims WHERE "companyId" = 'CTL' AND "${col}" >= $1 AND "${col}" ${upper} $2${brandIds ? ' AND "brandId" = ANY($3::uuid[])' : ''} ORDER BY "${col}" ${dir}, id ${dir}`, brandIds ? [range.from, range.to, brandIds] : [range.from, range.to])).rows.map((r) => r.id as string);
    };

    await check('The pages by a brand and those merged into it, walked to the end two at a time by invoice date and by tag time, both directions, are exactly its tags in order', async () => {
      const ids = [BRAND7, BRAND_NEW, BRAND_LATE];
      for (const by of ['invoice_date', 'tagged_at'] as const) for (const dir of ['ASC', 'DESC'] as const) {
        const range = by === 'invoice_date' ? DATES : MOMENTS;
        const seen = await walkTags({ by, dir, ...range, brandIds: ids }, 2, async () => undefined);
        const whole = await keysOf(by, dir, range, ids);
        assert.ok(whole.length > 2, `${whole.length} tags`);
        assert.deepStrictEqual(seen, whole, `${by} ${dir}`);
      }
    });

    for (const by of ['invoice_date', 'tagged_at'] as const) {
      await check(`Claims walks by ${by}, oldest first and newest first, two at a time: a tag made ahead of the cursor is read, one behind it waits for the next walk, an untagged one never shows; no repeat, no skip, in keyset order`, async () => {
        const range = by === 'invoice_date' ? DATES : MOMENTS;
        // The seed's tags lie on 10 to 14 Jan (invoice) and from hour 300 (tag time); orders 6 to 8 have no tag yet
        const ahead = { ASC: by === 'invoice_date' ? '2026-01-20' : hours(400).toISOString(), DESC: by === 'invoice_date' ? '2026-01-02' : hours(250).toISOString() };
        const behind = { ASC: by === 'invoice_date' ? '2026-01-02' : hours(250).toISOString(), DESC: by === 'invoice_date' ? '2026-01-20' : hours(400).toISOString() };
        for (const dir of ['ASC', 'DESC'] as const) {
          const start = await keysOf(by, dir, range);
          const removed = start[start.length - 1];
          let made: string[] = [];
          const seen = await walkTags({ by, dir, ...range }, 2, async (page) => {
            if (page !== 0) return;
            const date = (v: string) => (by === 'invoice_date' ? v : '2026-01-15');
            const time = (v: string) => (by === 'tagged_at' ? v : hours(310).toISOString());
            made = [await addWholeSaleTag(6, date(ahead[dir]), time(ahead[dir])), await addWholeSaleTag(7, date(behind[dir]), time(behind[dir]))];
            await pg.query('DELETE FROM order_claims WHERE id = $1', [removed]);
          });
          const [aheadKey, behindKey] = made;
          assert.strictEqual(new Set(seen).size, seen.length, `${dir}: no tag read twice`);
          assert.deepStrictEqual([...seen].sort(), [...start.filter((k) => k !== removed), aheadKey].sort(), `${dir}: every tag that stood or arrived ahead, the untagged one gone`);
          assert.ok(!seen.includes(behindKey), `${dir}: a tag behind the cursor waits for the next walk`);
          assert.deepStrictEqual(seen, (await keysOf(by, dir, range)).filter((k) => seen.includes(k)), `${dir}: in keyset order`);
          // As it was, for the next direction
          await pg.query('DELETE FROM order_claims WHERE id = ANY($1::text[])', [made]);
          const g = ORDERS.find((o) => removed === `order:${ORDER(o.g)}` || removed === ITEM(o.g))!.g;
          const i = removed.startsWith('order:') ? g - 1 : g + 4;
          const brands = [BRAND7, BRAND7, BRAND_NEW, BRAND_LATE, BRAND7, BRAND_NEW, BRAND7, BRAND_LATE, tid('brand-other'), BRAND7];
          const whole = removed.startsWith('order:');
          await pg.query(
            `INSERT INTO order_claims (id, "orderId", "orderItemId", "companyId", "invoiceDate", "brandId", brand, "supplierId", "supplierName", "expectedAmount", note, "taggedBy", "taggedAt")
             VALUES ($1, $2, $3, 'CTL', $4::date, $5, $6, $7, 'Supplier', $8, $9, 'usr-bil', $10)`,
            [removed, ORDER(g), whole ? null : ITEM(g), `2026-01-${String(10 + Math.floor(i / 2)).padStart(2, '0')}`, brands[i], `Brand ${i}`, i % 3 === 0 ? SUP7 : SUP8, 100 + i, whole ? null : 'Scheme', hours(300 + Math.floor(i / 2) * 3).toISOString()],
          );
        }
      });
    }

    // ---------------------------------------------------------------- the order lists (statements captured from the real services)
    const LIMIT = 3;
    const q = (over: any) => ({ page: 1, limit: LIMIT, skip: 0, ...over });
    /** The SELECTs a call sent on `table`, but the read of a page's rows by their ids (primary key). */
    const sentOn = (table: string) => captured.filter((c) => /^\s*SELECT/i.test(c.query) && c.query.includes(`"public"."${table}"`) && !/\."id" IN \(/.test(c.query));
    interface ListCase {
      label: string;
      call: (over: any) => Promise<any>;
      query: any;
      table: string;
      /** Each statement names one of these; each of them is named by some statement. */
      indexes: string[];
      /** A trip's orders are few and read on their own: their sort is allowed. */
      sortAllowed?: boolean;
      /** The indexes are alternatives: each statement names one, not every one need be named. */
      either?: boolean;
      /** The statements of the case that may sort (the rest may not). */
      sortAllowedFor?: RegExp;
    }
    const listOrders = (over: any) => orders.listOrders('CTL', over);
    const overrides = (over: any) => workflow.listCreditOverrides('CTL', over);
    const given = (over: any) => allowances.list('CTL', over);
    const audit = (over: any) => orders.getAudit('CTL', ORDER(1), over);
    const so = (name: string) => `sales_orders_${name}`;
    const created = so('companyId_createdAt_id_idx');
    const byStatus = so('companyId_status_createdAt_id_idx');
    // Sorted by invoice time, the null rows and the dated ones are read as statements of their own: either invoicedAt index serves each
    const INVOICED = [so('companyId_invoicedAt_id_idx'), so('companyId_invoicedAt_nulls_last_id_idx')];
    const CASES: ListCase[] = [
      ...([
        ['no filter', {}, [created]],
        ['status CANCELLED', { status: ['CANCELLED'] }, [byStatus]],
        ['status RETURNED (none)', { status: ['RETURNED_TO_DEPOT'] }, [byStatus]],
        ['two statuses', { status: ['PENDING_INVENTORY', 'CREDIT_HOLD'] }, [byStatus]],
        ['three statuses', { status: ['DELIVERED', 'CANCELLED', 'DRAFT'] }, [byStatus]],
        ['customer', { customerId: tid('customer-1') }, [so('companyId_customerId_createdAt_id_idx')]],
        ['channel LULU', { channel: 'LULU' }, [so('companyId_channel_createdAt_id_idx')]],
        ['priority URGENT', { priority: 'URGENT' }, [so('companyId_priority_createdAt_id_idx')]],
        ['paymentMode SPLIT', { paymentMode: 'SPLIT' }, [so('companyId_paymentMode_createdAt_id_idx')]],
        ['delivery false', { deliveryRequired: false }, [so('companyId_deliveryRequired_createdAt_id_idx')]],
        ['delivery true', { deliveryRequired: true }, [so('companyId_deliveryRequired_createdAt_id_idx')]],
        ['delivery true, two statuses', { deliveryRequired: true, status: ['DELIVERED', 'CANCELLED'] }, [so('companyId_deliveryRequired_status_createdAt_id_idx')]],
        ['customerType HORECA', { customerType: 'HORECA' }, [so('companyId_customerType_createdAt_id_idx')]],
        ['customerType WALKIN (none)', { customerType: 'WALKIN' }, [so('companyId_customerType_createdAt_id_idx')]],
        ['creditStatus BLOCKED', { creditStatus: 'BLOCKED' }, [so('companyId_creditStatus_createdAt_id_idx')]],
        ['billing agent', { billingAgentId: tid('usr-bil-2') }, [so('companyId_billingAgentId_createdAt_id_idx')]],
        ['deleted in Tally', { tally: 'REMOVED' }, [so('companyId_tallyGone_createdAt_id_idx')]],
        ['in Tally', { tally: 'IN_TALLY' }, [created]],
        ['driver', { driverId: DRV7 }, [so('companyId_deliveredByDriverId_createdAt_id_idx'), so('companyId_tripDriverId_createdAt_id_open_idx')]],
        ['driver (none)', { driverId: tid('drv-x') }, [so('companyId_deliveredByDriverId_createdAt_id_idx'), so('companyId_tripDriverId_createdAt_id_open_idx')]],
        ['creation month', { from: '2026-01-01', to: '2026-01-31' }, [created]],
      ] as [string, any, string[]][]).map(([label, f, indexes]) => ({ label: `GET /orders by creation, ${label}`, call: listOrders, query: { ...f, sortBy: 'createdAt' }, table: 'sales_orders', indexes })),
      { label: 'GET /orders by creation, trip', call: listOrders, query: { tripId: tid('trip-1'), sortBy: 'createdAt' }, table: 'sales_orders', indexes: [so('companyId_deliveryTripId_idx')], sortAllowed: true },
      { label: 'GET /orders by creation, checker', call: listOrders, query: { checkedBy: CHK7, sortBy: 'createdAt' }, table: 'order_checks', indexes: ['order_checks_companyId_userId_createdAt_id_idx'] },
      { label: 'GET /orders by creation, checker (none)', call: listOrders, query: { checkedBy: tid('chk-x'), sortBy: 'createdAt' }, table: 'order_checks', indexes: ['order_checks_companyId_userId_createdAt_id_idx'] },
      { label: 'GET /orders by creation, issue', call: listOrders, query: { issue: 'DAMAGED', sortBy: 'createdAt' }, table: 'order_issues', indexes: ['order_issues_companyId_reason_createdAt_id_idx'] },
      { label: 'GET /orders by creation, issue (none)', call: listOrders, query: { issue: 'EXPIRED', sortBy: 'createdAt' }, table: 'order_issues', indexes: ['order_issues_companyId_reason_createdAt_id_idx'] },
      ...([
        ['invoicedAt', {}, INVOICED],
        ['deliveredAt', {}, [so('companyId_deliveredAt_id_idx')]],
        ['deliveredAt', { status: ['DELIVERED'] }, [so('companyId_status_deliveredAt_id_idx')]],
        ['deliveredAt', { status: ['DELIVERED', 'CANCELLED'] }, [so('companyId_status_deliveredAt_id_idx')]],
        ['deliveredAt', { driverId: DRV7 }, [so('companyId_deliveredByDriverId_deliveredAt_id_idx')]],
        ['orderNo', {}, [so('companyId_orderNo_key')]],
        ['invoicedAt', { invoiceFrom: '2026-01-01', invoiceTo: '2026-01-31' }, INVOICED],
        ['deliveredAt', { deliveredFrom: '2026-01-01', deliveredTo: '2026-01-31' }, [so('companyId_deliveredAt_id_idx')]],
        ['createdAt', { invoiceFrom: '2026-01-01', invoiceTo: '2026-01-31' }, INVOICED],
        ['createdAt', { deliveredFrom: '2026-01-01', deliveredTo: '2026-01-31' }, [so('companyId_deliveredAt_id_idx')]],
        // Late or on time (0.2.0 step 5-15, Q17): the stored deliveredLate, one range of its index in delivery order, alone, with
        // delivery dates or with statuses (before, one deliveredAt range per delivery day)
        ['createdAt', { late: true }, [so('companyId_deliveredLate_deliveredAt_id_idx')]],
        ['deliveredAt', { late: false }, [so('companyId_deliveredLate_deliveredAt_id_idx')]],
        ['deliveredAt', { late: true, status: ['DELIVERED', 'CANCELLED'] }, [so('companyId_deliveredLate_deliveredAt_id_idx')]],
        ['createdAt', { late: true, deliveredFrom: '2026-01-01', deliveredTo: '2026-01-31' }, [so('companyId_deliveredLate_deliveredAt_id_idx')]],
      ] as [string, any, string[]][]).map(([sortBy, f, indexes]) => ({
        label: `GET /orders by ${sortBy} ${JSON.stringify(f)}`, call: listOrders, query: { ...f, sortBy }, table: 'sales_orders', indexes, either: indexes === INVOICED,
        // By delivery, a driver's second branch (on their trip, not delivered by anyone) cannot meet a delivered order: no index orders
        // it by deliveredAt, and its rows (none) are sorted. The old suite allowed it (a driver's pages read up to 1,700 rows)
        // By order number, a cursor's same-number statement (orderNo = $n AND id past $m) has one row at most (the number is unique in
        // the book) and sorts it: the unique index (companyId, orderNo) has no id to end with. The old suite allowed it (a page's rows)
        sortAllowedFor: f.driverId ? /"deliveredByDriverId" IS NULL/ : sortBy === 'orderNo' ? /"orderNo" = / : undefined,
      })),
      ...([
        ['PENDING', { status: ['PENDING'] }, 'credit_overrides_companyId_status_createdAt_id_idx'],
        ['APPROVED', { status: ['APPROVED'] }, 'credit_overrides_companyId_status_createdAt_id_idx'],
        ['decided', { status: ['APPROVED', 'REJECTED'] }, 'credit_overrides_companyId_status_createdAt_id_idx'],
        ['WITHDRAWN (none)', { status: ['WITHDRAWN'] }, 'credit_overrides_companyId_status_createdAt_id_idx'],
        ['customer', { status: ['APPROVED'], customerId: tid('customer-1') }, 'credit_overrides_companyId_customerId_createdAt_id_idx'],
        ['order', { status: ['APPROVED'], orderId: ORDER(2) }, 'credit_overrides_orderId_idx'],
      ] as [string, any, string][]).map(([label, f, index]) => ({ label: `GET /orders/credit-overrides, ${label}`, call: overrides, query: { ...f, sortBy: 'createdAt' }, table: 'credit_overrides', indexes: [index], sortAllowed: !!f.orderId })),
      ...([
        ['no filter', {}, 'createdAt_id'],
        ['customer', { customerId: tid('customer-1') }, 'customerId_createdAt_id'],
        ['ACTIVE (none)', { status: ['ACTIVE'] }, 'status_createdAt_id'],
        ['ENDED', { status: ['ENDED'] }, 'status_createdAt_id'],
        ['two statuses', { status: ['ENDED', 'REVOKED'] }, 'status_createdAt_id'],
        ['STANDING', { kind: ['STANDING'] }, 'kind_createdAt_id'],
        ['both kinds', { kind: ['TODAY', 'STANDING'] }, 'createdAt_id'],
      ] as [string, any, string][]).map(([label, f, cols]) => ({ label: `GET /orders/credit-allowances, ${label}`, call: given, query: { ...f, sortBy: 'createdAt' }, table: 'credit_allowances', indexes: [`credit_allowances_companyId_${cols}_idx`] })),
      { label: 'GET /orders/:id/audit', call: audit, query: { sortBy: 'timestamp' }, table: 'order_audit_logs', indexes: ['order_audit_logs_orderId_timestamp_id_idx'] },
    ];

    for (const c of CASES) {
      await check(`${c.label}: first page, page 2 and a cursor page, both ways, custom and generic plans, each statement on ${c.indexes.join(' / ')}${c.sortAllowed ? '' : ', no sort'}`, async () => {
        for (const sortOrder of ['desc', 'asc'] as const) {
          const base = { ...c.query, sortOrder };
          captured.length = 0;
          const first = await c.call(q(base));
          const pages: [string, any][] = [['first', base], ['page 2', { ...base, page: 2, skip: LIMIT }]];
          if (first.nextCursor) pages.push(['a cursor page', { ...base, cursor: first.nextCursor }]);
          const named = new Set<string>();
          for (const [position, over] of pages) {
            captured.length = 0;
            await c.call(q(over));
            const sent = sentOn(c.table);
            assert.ok(sent.length > 0, `${sortOrder} ${position}: sent nothing on ${c.table}`);
            for (const s of sent) {
              for (const generic of [false, true]) {
                const plan = await planOf(s.query, JSON.parse(s.params), { bitmap: false, generic, keep: c.indexes });
                const used = nodesOf(plan).map((n) => n['Index Name']).filter(Boolean) as string[];
                used.filter((u) => c.indexes.includes(u)).forEach((u) => named.add(u));
                assertPlan(plan, { anyOf: c.indexes, noFullSort: !c.sortAllowed && !c.sortAllowedFor?.test(s.query) }, `${sortOrder} ${position} (${generic ? 'generic' : 'custom'} plan)\n        ${s.query.replace(/\s+/g, ' ').slice(0, 700)}\n        ${s.params.slice(0, 300)}`);
              }
            }
          }
          if (!c.either) for (const index of c.indexes) assert.ok(named.has(index), `${sortOrder}: no statement read ${index}`);
        }
      });
    }

    await check('Each list page is the table\'s own rows in order (first page, page 2, after a cursor), nextCursor ends at the last, the first page counts', async () => {
      const ids = async (where: string, order: string) => (await pg.query(`SELECT id FROM sales_orders WHERE "companyId" = 'CTL' AND ${where} ORDER BY ${order}`)).rows.map((r) => r.id as string);
      for (const dir of ['desc', 'asc'] as const) {
        const D = dir.toUpperCase();
        for (const [f, where, order] of [
          [{ sortBy: 'createdAt' }, 'TRUE', `"createdAt" ${D}, id ${D}`],
          [{ sortBy: 'createdAt', status: ['DELIVERED', 'CANCELLED'] }, `status IN ('DELIVERED', 'CANCELLED')`, `"createdAt" ${D}, id ${D}`],
          [{ sortBy: 'invoicedAt' }, 'TRUE', `"invoicedAt" ${D} NULLS LAST, id ${D}`],
          [{ sortBy: 'orderNo' }, 'TRUE', `"orderNo" ${D}, id ${D}`],
        ] as [any, string, string][]) {
          const whole = await ids(where, order);
          const first = await listOrders(q({ ...f, sortOrder: dir }));
          assert.deepStrictEqual(first.items.map((i: any) => i.id), whole.slice(0, LIMIT), `${JSON.stringify(f)} ${dir}: first page`);
          assert.strictEqual(first.pagination.totalItems, whole.length, `${JSON.stringify(f)} ${dir}: total`);
          const second = await listOrders(q({ ...f, sortOrder: dir, page: 2, skip: LIMIT }));
          assert.deepStrictEqual(second.items.map((i: any) => i.id), whole.slice(LIMIT, 2 * LIMIT), `${JSON.stringify(f)} ${dir}: page 2`);
          const next = await listOrders(q({ ...f, sortOrder: dir, cursor: first.nextCursor }));
          assert.deepStrictEqual(next.items.map((i: any) => i.id), whole.slice(LIMIT, 2 * LIMIT), `${JSON.stringify(f)} ${dir}: after the cursor`);
          assert.strictEqual(next.pagination.totalItems, null, 'the cursor path has no total');
          assert.strictEqual(next.nextCursor === null, 2 * LIMIT >= whole.length, `${JSON.stringify(f)} ${dir}: nextCursor`);
        }
      }
    });

    await check('Walks by cursor neither repeat nor skip: a channel, two statuses, a driver (delivered and on a trip), a driver by delivery, a checker, a month of invoices and of deliveries; and from the last invoice into the orders not invoiced yet', async () => {
      const walk = async (l: (o: any) => Promise<any>, filter: any, limit: number, cursor?: string) => {
        const seen: string[] = [];
        for (;;) {
          const page: any = await l({ page: 1, limit, skip: 0, ...filter, cursor });
          seen.push(...page.items.map((i: any) => i.orderId ?? i.id));
          if (!page.nextCursor) return seen;
          cursor = page.nextCursor;
        }
      };
      const ids = async (where: string, order: string) => (await pg.query(`SELECT id FROM sales_orders WHERE "companyId" = 'CTL' AND ${where} ORDER BY ${order}`)).rows.map((r) => r.id as string);
      const day = (col: string) => `("${col}" AT TIME ZONE '${BUSINESS_ZONE}')::date BETWEEN '2026-01-01' AND '2026-01-31'`;
      for (const dir of ['desc', 'asc'] as const) {
        const D = dir.toUpperCase();
        for (const [filter, sortBy, where, order, limit] of [
          [{ channel: 'LULU' }, 'createdAt', `channel = 'LULU'`, `"createdAt" ${D}, id ${D}`, 2],
          [{ status: ['DELIVERED', 'CANCELLED'] }, 'createdAt', `status IN ('DELIVERED', 'CANCELLED')`, `"createdAt" ${D}, id ${D}`, 2],
          [{ driverId: DRV7 }, 'createdAt', `("deliveredByDriverId" = '${DRV7}' OR ("deliveredByDriverId" IS NULL AND "tripDriverId" = '${DRV7}'))`, `"createdAt" ${D}, id ${D}`, 2],
          [{ driverId: DRV7 }, 'deliveredAt', `"deliveredByDriverId" = '${DRV7}'`, `"deliveredAt" ${D}, id ${D}`, 2],
          [{ checkedBy: CHK7 }, 'createdAt', `"inventoryCheckerId" = '${CHK7}'`, `"createdAt" ${D}, id ${D}`, 2],
          // B4 (0.2.0 step 2a-1): the snapshot customer type, the credit status, the biller, delivery alone, and an issue (read on order_issues)
          [{ customerType: 'HORECA' }, 'createdAt', `"customerType" = 'HORECA'`, `"createdAt" ${D}, id ${D}`, 2],
          [{ creditStatus: 'APPROVED' }, 'createdAt', `"creditStatus" = 'APPROVED'`, `"createdAt" ${D}, id ${D}`, 1],
          [{ billingAgentId: tid('usr-bil-2') }, 'createdAt', `"billingAgentId" = '${tid('usr-bil-2')}'`, `"createdAt" ${D}, id ${D}`, 2],
          [{ deliveryRequired: true }, 'createdAt', `"deliveryRequired"`, `"createdAt" ${D}, id ${D}`, 2],
          [{ issue: 'DAMAGED' }, 'createdAt', `'DAMAGED' = ANY("discrepancyReasons")`, `"createdAt" ${D}, id ${D}`, 2],
          [{ issue: 'DAMAGED', status: ['DELIVERED'] }, 'createdAt', `'DAMAGED' = ANY("discrepancyReasons") AND status = 'DELIVERED'`, `"createdAt" ${D}, id ${D}`, 1],
          [{ invoiceFrom: '2026-01-01', invoiceTo: '2026-01-31' }, 'createdAt', day('invoicedAt'), `"invoicedAt" ${D}, id ${D}`, 2],
          [{ deliveredFrom: '2026-01-01', deliveredTo: '2026-01-31', channel: 'RETAIL' }, 'createdAt', `${day('deliveredAt')} AND channel = 'RETAIL'`, `"deliveredAt" ${D}, id ${D}`, 1],
          [{ late: true }, 'createdAt', `"deliveredLate"`, `"deliveredAt" ${D}, id ${D}`, 1],
        ] as [any, string, string, string, number][]) {
          const whole = await ids(where, order);
          assert.ok(whole.length > limit, `${JSON.stringify(filter)}: ${whole.length} rows, a walk of ${limit} a page must cross pages`);
          assert.deepStrictEqual(await walk(listOrders, { ...filter, sortBy, sortOrder: dir }, limit), whole, `${JSON.stringify(filter)} by ${sortBy} ${dir}`);
        }
      }
      // From the oldest invoice, newest first, into the orders not invoiced yet
      const all = await ids('TRUE', `"invoicedAt" DESC NULLS LAST, id DESC`);
      const { rows: oldest } = await pg.query(`SELECT id, "invoicedAt" AS at FROM sales_orders WHERE "companyId" = 'CTL' AND "invoicedAt" IS NOT NULL ORDER BY "invoicedAt", id LIMIT 1`);
      const first = await listOrders(q({ sortBy: 'invoicedAt', sortOrder: 'desc', limit: all.indexOf(oldest[0].id) + 1 }));
      assert.strictEqual(first.items[first.items.length - 1].id, oldest[0].id);
      const tail = await walk(listOrders, { sortBy: 'invoicedAt', sortOrder: 'desc' }, 1, first.nextCursor);
      assert.deepStrictEqual(tail, all.slice(all.indexOf(oldest[0].id) + 1));
      assert.ok(tail.length >= 2, `${tail.length} orders not invoiced`);
    });

    await check('The overview: each status counted by (companyId, status, createdAt, id), today by its own dates, the latest entries by (timestamp, id); the counts equal the table, and the latest entries come newest first', async () => {
      const desk = bare(OrdersService, { customerReader: { receivablesSummary: async () => ({}), collectionsBetween: async () => ({}) }, logisticsReader: { tripStatusCounts: async () => new Map() } });
      captured.length = 0;
      const out = await desk.getOverview('CTL');
      const sent = captured.filter((c) => /^\s*SELECT/i.test(c.query));
      const reads: [RegExp, Expect, string][] = [
        [/unnest\(enum_range/, { index: byStatus }, 'each status counted'],
        [/FROM "public"."sales_orders".*"deliveredAt" >= /s, { index: so('companyId_status_deliveredAt_id_idx') }, 'delivered today'],
        [/FROM "public"."sales_orders".*"createdAt" >= /s, { index: created }, 'ordered today'],
        [/FROM "public"."sales_orders".*"invoicedAt" >= /s, { anyOf: [so('companyId_invoicedAt_id_idx'), so('companyId_invoicedAt_nulls_last_id_idx')] }, 'invoiced today'],
        [/FROM order_audit_logs a ORDER BY/, { index: 'order_audit_logs_timestamp_id_idx', walk: true, noSort: true }, 'the latest entries'],
      ];
      for (const [re, e, label] of reads) {
        const s = sent.find((c) => re.test(c.query));
        assert.ok(s, `${label}: not sent`);
        await expectPlan(s!.query, JSON.parse(s!.params), e, label);
      }
      const { rows } = await pg.query(`SELECT status::text AS status, count(*)::int AS n FROM sales_orders WHERE "companyId" = 'CTL' GROUP BY 1`);
      assert.deepStrictEqual(out.byStatus, Object.fromEntries(rows.map((r) => [r.status, r.n])));
      assert.deepStrictEqual(out.byStatusCapped, []);
      assert.strictEqual(out.recent.length, 8);
      const times = out.recent.map((r: any) => Date.parse(r.timestamp ?? r.at));
      assert.ok(times.every((t: number, i: number) => i === 0 || Number.isNaN(t) || t <= times[i - 1]), 'newest first');
    });

    // ---------------------------------------------------------------- other services' reads of this one's views (hand-copied)
    await check("Analytics as the reader role: the orders verified, and released, in a month, and the allowance uses of a month, each by its own index", async () => {
      // Copied by hand from the old paging suite, as analytics' reports read these views
      for (const [sql, index] of [
        ["SELECT order_id, submitted_at, verified_at FROM v_analytics_orders WHERE company_id = 'CTL' AND verified_at >= '2026-01-01T00:00:00Z' AND verified_at < '2026-02-01T00:00:00Z'", so('companyId_verifiedAt_id_idx')],
        ["SELECT order_id, verified_at, released_at FROM v_analytics_orders WHERE company_id = 'CTL' AND delivery_required AND released_at >= '2026-01-01T00:00:00Z' AND released_at < '2026-02-01T00:00:00Z'", so('companyId_releasedAt_id_idx')],
        ["SELECT use_id, amount FROM v_analytics_credit_allowance_uses WHERE business_date >= '2026-01-01'::date AND business_date <= '2026-01-31'::date", 'credit_allowance_uses_businessDate_id_idx'],
      ] as [string, string][]) {
        await expectPlan(sql, [], { index }, index, R);
      }
    });

    await check('Q16 (0.2.0 step 5-15): the analytics views carry the raw enum keys; a filter on channel_key or status_key is a range of its index, the ::text column is not', async () => {
      const month = `invoiced_at >= '2026-01-01T00:00:00Z' AND invoiced_at < '2026-02-01T00:00:00Z'`;
      const byChannel = so('companyId_channel_invoicedAt_idx');
      for (const [sql, e] of [
        [`SELECT order_id FROM v_analytics_orders WHERE company_id = 'CTL' AND channel_key = 'RETAIL' AND ${month}`, { index: byChannel, cond: [/channel = /] }],
        [`SELECT order_id FROM v_analytics_orders WHERE company_id = 'CTL' AND channel_key = ANY($1) AND ${month}`, { index: byChannel, cond: [/channel = ANY/] }],
        [`SELECT line_id FROM v_analytics_order_lines WHERE company_id = 'CTL' AND channel_key = 'RETAIL' AND ${month}`, { index: [byChannel, 'order_items_orderId_idx'], cond: [/channel = /] }],
        [`SELECT override_id FROM v_analytics_credit_overrides WHERE company_id = 'CTL' AND status_key = 'APPROVED' AND decided_at >= '2026-01-01T00:00:00Z'`, { index: ['credit_overrides_companyId_status_decidedAt_idx', so('pkey')], cond: [/status = /] }],
        [`SELECT entry_id FROM v_analytics_order_trail WHERE company_id = 'CTL' AND to_status_key = 'VERIFIED' AND at >= '2026-01-01T00:00:00Z'`, { index: ['order_audit_logs_timestamp_id_idx', so('pkey')] }],
      ] as [string, Expect][]) {
        await expectPlan(sql, sql.includes('$1') ? [['RETAIL', 'LULU']] : [], e, sql, R);
      }
      // The text column, as before: the same index is no range on the channel
      const text = await planOf(`SELECT order_id FROM v_analytics_orders WHERE company_id = 'CTL' AND channel = 'RETAIL' AND ${month}`, [], { keep: [byChannel], ...R });
      assert.ok(!nodesOf(text).some((n) => /channel/.test(n['Index Cond'] ?? '')), `the ::text column is a range of the channel: ${describe(text).join(' | ')}`);
      // The keys are the rows the text names
      const { rows } = await pg.query(`SELECT count(*) FILTER (WHERE channel_key::text = channel AND status_key::text = status)::int AS same, count(*)::int AS n FROM v_analytics_orders`);
      assert.deepStrictEqual([rows[0].same, rows[0].n > 0], [rows[0].n, true]);
    });

    // Copied by hand from choice-procurement-payables-service/src/infrastructure/readers/sister-invoice-reader.service.ts (listHeaders
    // and countUpTo; whereOf is to_company_id = $1 with no other filter here), which is not in this repository
    const sisterInbox = async (after: boolean) => {
      const { rows: inbox } = await pg.query(`SELECT invoice_id, invoice_date::text AS d FROM v_sister_invoices WHERE to_company_id = 'FS' ORDER BY invoice_date DESC, invoice_id DESC`);
      assert.ok(inbox.length >= 3, `${inbox.length} invoices to FS`);
      for (const dir of ['DESC', 'ASC'] as const) {
        const params: unknown[] = ['FS'];
        let keyset = '';
        if (after) {
          params.push(inbox[1].d, inbox[1].invoice_id);
          keyset = ` AND (invoice_date, invoice_id) ${dir === 'ASC' ? '>' : '<'} ($${params.length - 1}::date, $${params.length}::uuid)`;
        }
        const sql = `SELECT invoice_id, invoice_no FROM v_sister_invoices WHERE to_company_id = $1${keyset} ORDER BY invoice_date ${dir}, invoice_id ${dir} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        const plan = await planOf(sql, [...params, 26, 0], { ...ORDERED, keep: [so('sisterCompany_invoiceDate_id_idx')] });
        const label = `${dir}${after ? ' after a cursor' : ''}`;
        assertPlan(plan, { index: so('sisterCompany_invoiceDate_id_idx'), noSort: true }, label);
        assert.deepStrictEqual(nodesOf(plan).filter((n) => n['Relation Name']).map((n) => n['Index Name']), [so('sisterCompany_invoiceDate_id_idx')], `${label}: one index read\n        ${describe(plan).join('\n        ')}`);
      }
    };
    await check("The sister company's inbox (procurement's listHeaders and countUpTo over v_sister_invoices, as the reader role): the first page both ways, and the count: sales_orders (sisterCompany, invoiceDate, id) only, no sort", async () => {
      await sisterInbox(false);
      await expectPlan(`SELECT COUNT(*)::int AS total FROM (SELECT 1 FROM v_sister_invoices WHERE to_company_id = $1 ORDER BY invoice_date DESC, invoice_id DESC LIMIT $2) x`, ['FS', 1001], { index: so('sisterCompany_invoiceDate_id_idx'), noSort: true }, 'count', ORDERED);
    });
    await check("The sister company's inbox after a cursor (procurement's keyset (invoice_date, invoice_id) past ($n::date, $n::uuid)), both ways: the same index, no sort", () => sisterInbox(true));
    // 0.2.0 step 4-3: OrderWorkflowService.handleReceiptNumbered, Tally's number of a counter receipt (its find and its compare-and-set)
    await check('A counter receipt\'s number from Tally (handleReceiptNumbered): the order waiting for it by its receipt id, on sales_orders_receipt_pending_idx, custom and generic plans', async () => {
      const receipt = '0190a000-0000-7000-8000-00000000beef';
      for (const generic of [false, true]) {
        await expectPlan(`SELECT id FROM sales_orders WHERE "companyId" = $1 AND "receiptId" = $2::uuid AND "receiptNo" IS NULL LIMIT 1`, ['CTL', receipt], { index: so('receipt_pending_idx'), cond: [/receiptId/] }, `find${generic ? ' (generic)' : ''}`, { generic, keep: [so('receipt_pending_idx')] });
        await expectPlan(`UPDATE sales_orders SET "receiptNo" = $3 WHERE id = $1::uuid AND "receiptId" = $2::uuid AND "receiptNo" IS NULL`, [receipt, receipt, '17'], { index: 'sales_orders_pkey' }, `compare-and-set${generic ? ' (generic)' : ''}`, { generic });
      }
    });
    // 0.2.0 step 5-1: an invoice number is unique per company and financial year (sales_orders_companyId_invoiceNo_invoiceFy_key over the
    // generated invoiceFy). TallyBringInService.assertNumberFree reads by number within the voucher's financial year (Prisma's findFirst)
    await check('Step 5-1: the invoice number key per financial year (sales_orders_companyId_invoiceNo_invoiceFy_key): invoiceFy follows invoiceDate (31 Mar and 1 Apr), one number twice in a year refused, in two years taken; the bring-in look-up by number and year a range of the key', async () => {
      const { rows: fys } = await pg.query(`SELECT "invoiceDate"::text AS d, "invoiceFy" AS fy FROM sales_orders WHERE "invoiceDate" IS NOT NULL`);
      assert.ok(fys.length > 0, 'no invoiced order seeded');
      for (const r of fys) assert.equal(r.fy, financialYearStartOf(r.d), `invoiceFy of ${r.d}`);
      const { rows: ids } = await pg.query(`SELECT id FROM sales_orders ORDER BY id LIMIT 3`);
      assert.equal(ids.length, 3);
      await pg.query('BEGIN');
      try {
        const stamp = (i: number, day: string) => pg.query(`UPDATE sales_orders SET "companyId" = 'CTL', "invoiceNo" = 'FY-KEY-1', "invoiceDate" = $2::date WHERE id = $1 RETURNING "invoiceFy" AS fy`, [ids[i].id, day]);
        assert.equal((await stamp(0, '2027-03-31')).rows[0].fy, 2026);
        assert.equal((await stamp(1, '2027-04-01')).rows[0].fy, 2027);
        await pg.query('SAVEPOINT clash');
        await assert.rejects(stamp(2, '2026-04-01'), /sales_orders_companyId_invoiceNo_invoiceFy_key/);
        await pg.query('ROLLBACK TO SAVEPOINT clash');
      } finally {
        await pg.query('ROLLBACK');
      }
      for (const generic of [false, true]) {
        await expectPlan(
          `SELECT id, "orderNo" FROM sales_orders WHERE "companyId" = $1 AND "invoiceNo" = $2 AND "tallyGone" IS NULL AND "invoiceDate" >= $3::date AND "invoiceDate" < $4::date LIMIT 1`,
          ['CTL', 'INV-1', '2026-04-01', '2027-04-01'],
          { index: so('companyId_invoiceNo_invoiceFy_key'), cond: [/companyId/, /invoiceNo/] },
          `bring-in look-up${generic ? ' (generic)' : ''}`,
          { generic },
        );
      }
    });
    // Copied by hand from choice-customer-receivables-service/src/infrastructure/readers/order-reader.service.ts creditableInvoiceByNo
    // (0.2.0 step 5-3b): a credit note keyed in Tally names its invoice by number with no year, so receivables takes the customer's
    // latest invoice of that number invoiced before the end of the note's day. The number is a range of the key (a row a year), sorted
    // there; the lines by the order (order_items_orderId_idx). Never a walk of the customer's invoices. Keep it in step
    await check("Step 5-3b: receivables' credit note keyed in Tally finds its invoice by number on or before the note's day (v_creditable_invoices then v_creditable_invoice_lines, as the reader role): sales_orders_companyId_invoiceNo_invoiceFy_key, then order_items_orderId_idx", async () => {
      const COLUMNS = `company_id, order_id, order_no, invoice_no, invoiced_at, customer_id, customer_name, status, creditable, place_of_supply, is_inter_state, subtotal, discount_amount, grand_total, credit_amount, line_id, item_id, sku, item_name, uom, hsn_code, godown_id, batch_id, qty, unit_price, gst_rate, taxable_amount`;
      for (const generic of [false, true]) {
        await expectPlan(
          `SELECT ${COLUMNS} FROM v_creditable_invoice_lines
            WHERE order_id = (SELECT order_id FROM v_creditable_invoices
                               WHERE company_id = $1 AND customer_id = $2 AND invoice_no = $3 AND tally_gone IS NULL AND invoiced_at < $4::timestamptz
                               ORDER BY invoiced_at DESC, order_id DESC LIMIT 1)`,
          ['CTL', '0190a000-0000-7000-8000-00000000c0de', 'CW-1/26-27', '2027-04-01T18:30:00.000Z'],
          { index: [so('companyId_invoiceNo_invoiceFy_key'), 'order_items_orderId_idx'], cond: [/companyId/, /invoiceNo/] },
          `credit note's invoice by number${generic ? ' (generic)' : ''}`,
          { role: READER, generic, keep: [so('companyId_invoiceNo_invoiceFy_key'), 'sales_orders_pkey', 'order_items_orderId_idx'] },
        );
      }
    });
    // 0.2.0 step 5-19a: each figure GET /metrics reads from this database (src/modules/health/metric-gauges.ts), explained with
    // sequential scans off and alone on its tables (the other indexes that are not unique dropped in the rolled-back transaction, so
    // a tie at ten rows cannot hide a misfit): the plan uses the indexes the figure names, by an index condition or a partial
    // index's predicate, and reads no table whole; then run as the controller sends it
    for (const gauge of DB_GAUGES) {
      const names = gauge.indexes.map((c) => c.split('|').join(' or ')).join(' and ');
      await check(`index: GET /metrics ${gauge.name} reads ${names} (alone), and runs`, async () => {
        await pg.query('BEGIN');
        try {
          await pg.query(`SET LOCAL lock_timeout = '5s'`);
          const tables = [...new Set([...gauge.sql.matchAll(/FROM (\w+) WHERE/g)].map((m) => m[1]))];
          const keep = gauge.indexes.flatMap((c) => c.split('|'));
          const { rows: indexes } = await pg.query(
            `SELECT c.relname AS name, i.indpred IS NOT NULL AS partial FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
              WHERE i.indrelid = ANY($1::regclass[]) AND NOT i.indisunique AND NOT i.indisprimary`,
            [tables],
          );
          for (const { name } of indexes) if (!keep.includes(name)) await pg.query(`DROP INDEX "${name}"`);
          await pg.query('SET LOCAL enable_seqscan = off');
          const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) ${gauge.sql}`, [COUNT_CAP]);
          const plan = JSON.stringify(rows[0]['QUERY PLAN']);
          for (const choice of gauge.indexes) {
            const used = choice.split('|').filter((index) => plan.includes(`"Index Name":"${index}"`));
            assert.ok(used.length > 0, `${choice} not used: ${plan}`);
            const partial = used.every((index) => indexes.find((i) => i.name === index)?.partial);
            assert.ok(partial || plan.includes('"Index Cond"'), `${choice}: no index condition: ${plan}`);
          }
          assert.ok(!plan.includes('"Node Type":"Seq Scan"'), `a table read whole: ${plan}`);
          const statement = gaugeStatement(gauge); // as the controller sends it: the cap bound at each $n
          const { rows: got } = await pg.query(statement.text, statement.values);
          assert.ok(Number.isInteger(got[0]?.n) && got[0].n >= 0, `not a count: ${JSON.stringify(got)}`);
        } finally {
          await pg.query('ROLLBACK');
        }
      });
    }
    await check('GET /metrics: an outbox event not yet published, 100 s old, is counted and aged (rolled back)', async () => {
      const figure = async (suffix: string) => {
        const gauge = DB_GAUGES.find((g) => g.name.endsWith(suffix))!;
        const statement = gaugeStatement(gauge);
        return (await pg.query(statement.text, statement.values)).rows[0].n as number;
      };
      await pg.query('BEGIN');
      try {
        await pg.query(`INSERT INTO outbox_events (id, topic, key, value, "createdAt") VALUES (gen_random_uuid(), 'test.metrics', 'metrics', '{}', now() - interval '100 seconds')`);
        assert.ok((await figure('_outbox_unpublished')) >= 1);
        assert.ok((await figure('_outbox_oldest_seconds')) >= 99);
      } finally {
        await pg.query('ROLLBACK');
      }
    });

    // Copied by hand from choice-customer-receivables-service/src/infrastructure/readers/order-reader.service.ts (ledgerInvoicesLater with
    // SETTLED, AFTER and AT_OR_AFTER; 0.2.0 step 2a-1, Q2): the settled invoices after a ledger position, summed for a balance. Keep it in step
    await check("Receivables' ledger balance (ledgerInvoicesLater over v_customer_invoices, as the reader role): one customer's invoices from a position on, a range of sales_orders (companyId, customerId, invoicedAt)", async () => {
      const SETTLED = `amount_received + credit_amount >= grand_total - 0.005`;
      const customer = '0190a000-0000-7000-8000-00000000c0de';
      const at = '2026-10-01T00:00:00.000Z';
      for (const [label, bound, params] of [
        ['after a position', `invoiced_at >= $3::timestamptz AND (invoiced_at > $3::timestamptz OR 'INVOICE' COLLATE "C" > $4 OR ('INVOICE' = $4 AND order_id::text COLLATE "C" > $5))`, ['CTL', customer, at, 'INVOICE', customer]],
        ['at or after a position', `invoiced_at >= $3::timestamptz AND (invoiced_at > $3::timestamptz OR 'INVOICE' COLLATE "C" > $4 OR ('INVOICE' = $4 AND order_id::text COLLATE "C" >= $5))`, ['CTL', customer, at, 'RECEIPT', customer]],
        ['from a date', `invoiced_at >= $3::timestamptz`, ['CTL', customer, at]],
      ] as [string, string, unknown[]][]) {
        await expectPlan(
          `SELECT COALESCE(SUM(grand_total), 0) AS total FROM v_customer_invoices WHERE company_id = $1 AND customer_id = $2 AND ${SETTLED} AND ${bound}`,
          params,
          { index: so('customer_invoices_idx'), cond: [/companyId/, /customerId/, /invoicedAt/] },
          label,
          R,
        );
      }
    });
  } finally {
    await prisma.$disconnect();
    await pg.end();
  }

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

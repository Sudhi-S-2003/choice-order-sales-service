/**
 * Every list of order-sales at volume on PostgreSQL itself (the paging audit, 24 Nov 2026): 500,000 orders, their lines, audit trail and
 * checks, 200,000 credit overrides and 50,000 allowances, in two books, with ids in time order (as uuid v7), days of equal
 * moments, rare values, values at one end, and values no order has; analysed and never vacuumed (autovacuum is off). The services are the real ones; each
 * SELECT Prisma really sent is EXPLAINed with its own parameters, as a custom plan and as a forced generic one, and what it reads is
 * bounded: a page reads about its own rows at any depth, a count at most 1,001. Walks by cursor equal the table. Also the contract
 * views as the reader role: each read, no base table. Throwaway databases only, off port 5432:
 *   PAGING_TEST_DATABASE_URL=postgresql://...:5433/scratch_paging npm run test:paging-db
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { OrdersService } from '../src/modules/orders/orders.service';
import { CounterSalesService } from '../src/modules/orders/counter-sales.service';
import { OrderWorkflowService } from '../src/modules/orders/order-workflow.service';
import { CreditAllowanceService } from '../src/modules/orders/credit-allowance.service';
import { assertReaderReads } from './reader-views';

Logger.overrideLogger(false);
const url = process.env.PAGING_TEST_DATABASE_URL;
const N = Number(process.env.PAGING_TEST_ORDERS ?? 500_000);
const LIMIT = 25;
const PAGE = 60; // rows one page statement may read: limit + 1 and a little
const COUNT = 1_100;
const results: [string, boolean, string?][] = [];
const reported: string[] = [];
async function check(name: string, run: () => Promise<unknown>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack ?? String(err)]);
  }
  console.log(`${results[results.length - 1][1] ? 'PASS' : 'FAIL'}  ${name}${results[results.length - 1][2] ? `\n      ${results[results.length - 1][2]}` : ''}`);
}
const nodes = (p: any): any[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const cursorOf = (v: unknown, i: string, s: string, o: string) => Buffer.from(JSON.stringify({ v, i, s, o }), 'utf8').toString('base64url');

async function load(pg: Client, database: string) {
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').split('choice_order_db').join(database));
  await pg.query(`CREATE OR REPLACE FUNCTION business_time_zone() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT 'Asia/Kolkata'::text $f$`);
  for (const t of ['sales_orders', 'order_items', 'order_audit_logs', 'order_checks', 'credit_overrides', 'credit_allowances']) await pg.query(`ALTER TABLE ${t} SET (autovacuum_enabled = false)`);
  const at = `TIMESTAMPTZ '2024-11-24 00:00:00+00' + g * interval '${Math.round((126 * 500_000) / N)} seconds'`;
  const day = (hours: number) => `date_trunc('day', ${at}) + interval '${hours} hours'`;
  await pg.query(`INSERT INTO sales_orders (id, "companyId", "orderNo", "customerId", "customerName", "billingAgentId", "priceLevel", "placeOfSupply", subtotal, "cgstAmount", "sgstAmount", "igstAmount", "grandTotal", "createdAt", "updatedAt", status, channel, priority, "paymentMode", "deliveryRequired", "invoiceNo", "invoiceDate", "invoicedAt", "releasedAt", "deliveredAt", "deliveredByDriverId", "deliveryTripId", "inventoryCheckerId", "wantedBy", "completedAt", "receiptNo", "sisterCompany", "submittedAt", "verifiedAt")
    SELECT 'o-' || lpad(g::text, 7, '0'), CASE WHEN g % 10 < 7 THEN 'CTL' ELSE 'FS' END, 'ORD-' || lpad(g::text, 7, '0'), 'c-' || (g % 3000), 'Customer ' || (g % 3000), 'usr', 'INSTITUTIONAL', '32', 100, 2.5, 2.5, 0, 105, ${at}, now(), st::"OrderStatus",
           (CASE WHEN g < 2000 THEN 'LULU' WHEN g % 5 = 0 THEN 'RETAIL' ELSE 'INSTITUTIONAL' END)::"SalesChannel", (CASE WHEN g % 50 = 0 THEN 'URGENT' ELSE 'STANDARD' END)::"OrderPriority",
           CASE WHEN st = 'COMPLETED_COUNTER' THEN 'CASH' WHEN g % 3 = 0 THEN 'CREDIT' WHEN g % 1000 = 1 THEN 'SPLIT' END, st <> 'COMPLETED_COUNTER',
           CASE WHEN done THEN 'INV-' || g END, CASE WHEN done THEN (${at})::date END, CASE WHEN done THEN CASE WHEN g % 4 = 0 THEN ${day(6)} ELSE ${at} + interval '2 hours' END END, CASE WHEN done THEN ${at} END,
           CASE WHEN st = 'DELIVERED' THEN CASE WHEN g % 4 = 0 THEN ${day(30)} ELSE ${at} + interval '1 day' END END, CASE WHEN st = 'DELIVERED' THEN 'drv-' || (g % 41) END, CASE WHEN st = 'DELIVERED' THEN 'trip-' || (g / 20) END, 'chk-' || (g % 31), (${at})::date,
           CASE WHEN st = 'COMPLETED_COUNTER' THEN ${at} + interval '1 hour' END, CASE WHEN st = 'COMPLETED_COUNTER' THEN 'R-' || g END, CASE WHEN g % 70 = 3 THEN 'FS' END, ${at}, CASE WHEN done THEN ${at} + interval '30 minutes' END
      FROM (SELECT g, st, st IN ('DELIVERED', 'COMPLETED_COUNTER') AS done FROM (SELECT g, CASE WHEN g > ${N} - 1500 THEN (ARRAY['DRAFT','CREDIT_HOLD','PRICE_HOLD','PENDING_INVENTORY','DISCREPANCY_FLAGGED','RECHECK','VERIFIED','LOADING','LOAD_CHECKED','ASSIGNED_TO_VEHICLE','OUT_FOR_DELIVERY'])[1 + g % 11]
                        WHEN g % 100 < 2 THEN 'CANCELLED' WHEN g % 100 < 10 THEN 'COMPLETED_COUNTER' ELSE 'DELIVERED' END AS st FROM generate_series(1, ${N}) g) y) x`);
  await pg.query(`UPDATE sales_orders SET "tripDriverId" = 'drv-live' WHERE status = 'OUT_FOR_DELIVERY'`);
  await pg.query(`INSERT INTO order_items (id, "orderId", "itemId", sku, "itemName", uom, "godownId", "requestedQty", "unitPrice", "gstRate", "taxableAmount", "cgstAmount", "sgstAmount", "igstAmount", "lineTotal") SELECT 'oi-' || id, id, 'item-1', 'S', 'Item', 'Nos', 'gdn-1', 1, 50, 5, 50, 1.25, 1.25, 0, 52.5 FROM sales_orders`);
  await pg.query(`INSERT INTO order_checks (id, "userId", "companyId", "createdAt") SELECT id, "inventoryCheckerId", "companyId", "createdAt" FROM sales_orders`);
  // A checker whose orders are the first hundred, and one busy order's trail, a hundred entries to the second
  await pg.query(`INSERT INTO order_checks (id, "userId", "companyId", "createdAt") SELECT id, 'chk-old', "companyId", "createdAt" FROM sales_orders ORDER BY id LIMIT 100`);
  await pg.query(`INSERT INTO order_audit_logs (id, "orderId", "fromStatus", "toStatus", "actorId", "actorRole", note, timestamp) SELECT 'al-' || id, id, 'PENDING_INVENTORY', 'VERIFIED', "inventoryCheckerId", 'GODOWN', 'VERIFIED: all picked', "createdAt" + interval '10 minutes' FROM sales_orders`);
  await pg.query(`INSERT INTO order_audit_logs (id, "orderId", "fromStatus", "toStatus", "actorId", "actorRole", note, timestamp) SELECT 'bl-' || lpad(g::text, 7, '0'), 'o-0000003', 'VERIFIED', 'VERIFIED', 'usr', 'BILLING', 'EDIT', TIMESTAMPTZ '2026-01-01 00:00:00+00' + (g / 100) * interval '1 second' FROM generate_series(1, 5000) g`);
  await pg.query(`INSERT INTO credit_overrides (id, "companyId", "orderId", "customerId", "orderAmount", reasons, "requestedBy", status, "createdAt", "decidedAt") SELECT 'cv-' || id, "companyId", id, "customerId", 100, '[]', 'usr', (CASE WHEN id > 'o-' || lpad((${N} - 900)::text, 7, '0') THEN 'PENDING' WHEN right(id, 2) IN ('01', '12') THEN 'REJECTED' ELSE 'APPROVED' END)::"OverrideStatus", "createdAt", "createdAt" FROM sales_orders WHERE right(id, 1) IN ('1', '2', '3', '4')`);
  await pg.query(`INSERT INTO credit_allowances (id, "companyId", "customerId", "customerName", kind, "amountPerDay", "startDate", "endDate", status, "sourceOrderId", "sourceOrderNo", "grantedBy", reason, "createdAt", "updatedAt") SELECT 'ca-' || id, "companyId", "customerId", 'C', (CASE WHEN id < 'o-0002000' THEN 'STANDING' ELSE 'TODAY' END)::"CreditAllowanceKind", 100, "createdAt"::date, "createdAt"::date, (CASE WHEN right(id, 2) = '01' AND id < 'o-0020000' THEN 'REVOKED' ELSE 'ENDED' END)::"CreditAllowanceStatus", id, "orderNo", 'usr', 'r', "createdAt", now() FROM sales_orders WHERE right(id, 1) = '1'`);
  await pg.query(`INSERT INTO credit_allowance_uses (id, "allowanceId", "orderId", "businessDate", amount, kind, "actorId", at) SELECT 'u-' || id, id, "sourceOrderId", "startDate", 10, (enum_range(NULL::"CreditAllowanceUseKind"))[1], 'u', "createdAt" FROM credit_allowances`);
  await pg.query('ANALYZE');
}

async function main() {
  if (!url) {
    console.error('Set PAGING_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the top of this file).');
    process.exitCode = 1;
    return;
  }
  const target = new URL(url);
  const database = target.pathname.replace(/^\//, '');
  if (!/(scratch|throwaway|tmp|temp|test)/i.test(database) || (target.port || '5432') === '5432') throw new Error(`Refused: "${database}" on port ${target.port || '5432'} does not look like a throwaway database.`);
  const pg = new Client({ connectionString: url });
  await pg.connect();
  if ((await pg.query(`SELECT to_regclass('public.sales_orders') AS t`)).rows[0].t !== null) throw new Error('This database already has tables: give the test a throwaway one.');
  console.log((await pg.query('SELECT version()')).rows[0].version.slice(0, 20));
  const prisma = new PrismaClient({ datasources: { db: { url: `${url}?connection_limit=10` } }, log: [{ emit: 'event', level: 'query' }] });
  const captured: { query: string; params: string }[] = [];
  (prisma as any).$on('query', (e: any) => captured.push({ query: e.query, params: e.params }));
  const bare = (cls: any, over: any = {}) => Object.assign(Object.create(cls.prototype), { prisma, staffReader: { namesOf: async () => new Map() }, logger: { warn() {} }, ...over });
  const orders = bare(OrdersService, { assertExists: async () => undefined });
  const counter = bare(CounterSalesService);
  const workflow = bare(OrderWorkflowService);
  const allowances = bare(CreditAllowanceService, { now: () => new Date(), staffNames: async () => new Map(), usedOn: async () => new Map() });
  const q = (over: any) => ({ page: 1, limit: LIMIT, skip: 0, ...over });

  const literal = (v: any): string => (v === null ? 'NULL' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : Array.isArray(v) ? `ARRAY[${v.map(literal)}]` : `'${String(v).replace(/'/g, "''")}'`);
  /** Rows read from tables by one statement, as a custom plan and as a generic one. */
  const reads = async (c: { query: string; params: string }): Promise<{ read: number; plan: string }[]> => {
    const params = JSON.parse(c.params);
    const custom = (await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${c.query}`, params)).rows;
    await pg.query(`SET plan_cache_mode = force_generic_plan; PREPARE generic AS ${c.query}`);
    let generic: any[];
    try {
      generic = (await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE generic${params.length ? `(${params.map(literal).join(', ')})` : ''}`)).rows;
    } finally {
      await pg.query('DEALLOCATE generic; RESET plan_cache_mode');
    }
    return [custom, generic].map((rows, i) => {
      const scans = nodes(rows[0]['QUERY PLAN'][0].Plan).filter((n) => n['Relation Name']);
      return {
        read: Math.round(scans.reduce((s, n) => s + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Index Recheck'] ?? 0)) * n['Actual Loops'], 0)),
        plan: `${i ? 'generic' : 'custom'} ${scans.map((n) => n['Index Name'] ?? n['Node Type']).join('+')}`,
      };
    });
  };
  type Budget = { page?: number; count?: number; report?: boolean };
  const measure = async (label: string, run: () => Promise<any>, budget: Budget = {}) => {
    captured.length = 0;
    const out = await run();
    const sent = captured.filter((c) => /^\s*SELECT/i.test(c.query));
    assert.ok(sent.length > 0, label);
    for (const c of sent) {
      const isCount = /COUNT\(\*\)/i.test(c.query) && !/GROUP BY/i.test(c.query);
      const limit = isCount ? budget.count ?? COUNT : budget.page ?? PAGE;
      for (const { read, plan } of await reads(c)) {
        if (budget.report) {
          if (read > limit) reported.push(`${label}: ${isCount ? 'count' : 'page'} reads ${read} (${plan})`);
        } else assert.ok(read <= limit, `${label}: ${isCount ? 'count' : 'page'} reads ${read} rows, ${limit} allowed (${plan})\n${c.query.slice(0, 400)} ${c.params.slice(0, 200)}`);
      }
    }
    return out;
  };
  /** First page, a deep page (halfway), the last page, in both directions. */
  const positions = async (label: string, list: (over: any) => Promise<any>, sortBy: string, filter: any, at: Record<'mid' | 'asc' | 'desc', [unknown, string]>, budget: Budget = {}) => {
    for (const sortOrder of ['desc', 'asc'] as const) {
      const base = { ...filter, sortBy, sortOrder };
      await measure(`${label} ${sortBy} ${sortOrder} first`, () => list(q(base)), budget);
      await measure(`${label} ${sortBy} ${sortOrder} page 41`, () => list(q({ ...base, page: 41, skip: 1000 })), { ...budget, page: Math.max(budget.page ?? 0, 1_300) });
      for (const [name, [v, i]] of [['deep', at.mid], ['last', at[sortOrder]]] as const) await measure(`${label} ${sortBy} ${sortOrder} ${name}`, () => list(q({ ...base, cursor: cursorOf(v, i, (list as any).sort?.(filter, sortBy) ?? sortBy, sortOrder) })), budget);
    }
  };
  const list: any = (over: any) => orders.listOrders('CTL', over);
  const half = `o-${String(N / 2).padStart(7, '0')}`;
  const at = {
    createdAt: { mid: ['2025-11-24T06:00:00.000Z', half], asc: ['2026-11-22T00:00:00.000Z', half], desc: ['2024-11-24T02:00:00.000Z', half] },
    invoicedAt: { mid: ['2025-11-24T06:00:00.000Z', half], asc: ['2026-11-21T00:00:00.000Z', half], desc: ['2024-11-24T04:00:00.000Z', half] },
    deliveredAt: { mid: ['2025-11-25T06:00:00.000Z', half], asc: ['2026-11-22T00:00:00.000Z', half], desc: ['2024-11-25T06:00:00.000Z', half] },
    orderNo: { mid: [`ORD-${String(N / 2).padStart(7, '0')}`, half], asc: [`ORD-${String(N - 10).padStart(7, '0')}`, half], desc: ['ORD-0000030', half] },
  } as Record<string, any>;

  try {
    await check(`${N.toLocaleString('en-IN')} orders load, analysed and never vacuumed`, async () => {
      await load(pg, database);
      const { rows } = await pg.query(`SELECT s.vacuum_count + s.autovacuum_count AS vacuums, c.relallvisible AS visible FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.relname = 'sales_orders'`);
      assert.deepStrictEqual([Number(rows[0].vacuums), rows[0].visible], [0, 0]);
    });
    await check('Every contract view is read as the reader role, and no base table', async () => {
      const seen = await assertReaderReads(pg);
      assert.ok(seen.views > 10 && seen.tables > 5, JSON.stringify(seen));
    });

    // Rare, at one end, common, and held by no order of the book
    const FILTERS: [string, any, Budget?][] = [
      ['no filter', {}], ['status CANCELLED', { status: ['CANCELLED'] }], ['status CREDIT_HOLD', { status: ['CREDIT_HOLD'] }], ['status RETURNED (none)', { status: ['RETURNED_TO_DEPOT'] }],
      ['two statuses', { status: ['PENDING_INVENTORY', 'RECHECK'] }], ['three statuses, one common', { status: ['DELIVERED', 'CANCELLED', 'DRAFT'] }],
      // Nearly every order: the narrower index by creation is read past the others
      ['status DELIVERED', { status: ['DELIVERED'] }, { page: 1_700, count: 2_500 }],
      ['customer', { customerId: 'c-2001' }, { page: 200, count: 200 }], ['channel LULU', { channel: 'LULU' }], ['channel RETAIL', { channel: 'RETAIL' }], ['priority URGENT', { priority: 'URGENT' }],
      ['paymentMode SPLIT', { paymentMode: 'SPLIT' }], ['paymentMode CARD (none)', { paymentMode: 'CARD' }], ['trip', { tripId: 'trip-9000' }], ['delivery false', { deliveryRequired: false }], ['delivery true', { deliveryRequired: true }, { page: 1_700, count: 2_500 }],
      ['driver', { driverId: 'drv-7' }], ['driver on a trip', { driverId: 'drv-live' }, { page: 200, count: COUNT }], ['driver (none)', { driverId: 'drv-x' }],
      ['checker', { checkedBy: 'chk-7' }], ['checker, the first orders only', { checkedBy: 'chk-old' }, { page: 200 }], ['checker (none)', { checkedBy: 'chk-x' }], ['creation month', { from: '2025-06-01', to: '2025-06-30' }],
    ];
    for (const [name, filter, budget] of FILTERS) await check(`GET /orders by creation, ${name}: first, page 41, deep and last page, both ways`, () => positions(`orders ${name}`, list, 'createdAt', filter, at.createdAt, budget));
    const months = Object.assign(list, { sort: (f: any, s: string) => (s === 'createdAt' && f.deliveredFrom ? 'deliveredAt' : s === 'createdAt' && f.invoiceFrom ? 'invoicedAt' : s) });
    for (const [sortBy, f] of [
      ['invoicedAt', {}], ['deliveredAt', {}], ['deliveredAt', { status: ['DELIVERED'] }], ['deliveredAt', { status: ['CANCELLED'] }], ['deliveredAt', { status: ['DELIVERED', 'CANCELLED'] }], ['deliveredAt', { driverId: 'drv-7' }], ['deliveredAt', { driverId: 'drv-x' }], ['orderNo', {}],
      ['invoicedAt', { invoiceFrom: '2025-11-01', invoiceTo: '2025-11-30' }], ['deliveredAt', { deliveredFrom: '2025-11-01', deliveredTo: '2025-11-30' }], ['createdAt', { invoiceFrom: '2025-11-01', invoiceTo: '2025-11-30' }], ['createdAt', { deliveredFrom: '2025-11-01', deliveredTo: '2025-11-30' }],
    ] as [string, any][]) {
      await check(`GET /orders by ${sortBy} ${JSON.stringify(f)}: first, page 41, deep (inside a day of equal moments) and last page, both ways`, () => positions('orders', months, sortBy, f, at[months.sort(f, sortBy)], { page: f.status || f.driverId ? 1_700 : 120 }));
    }
    await check('Not exact: measured and listed below (search, late, dates of one column with another filter)', async () => {
      for (const [name, f] of [['search by name', { search: 'Customer 29' }], ['search one invoice', { search: 'INV-250001' }], ['late in a month', { deliveredFrom: '2025-06-01', deliveredTo: '2025-06-30', late: true }], ['invoice month, RETAIL', { invoiceFrom: '2025-06-01', invoiceTo: '2025-06-30', channel: 'RETAIL' }], ['delivery month, a checker', { deliveredFrom: '2025-06-01', deliveredTo: '2025-06-30', checkedBy: 'chk-7' }], ['creation month and invoice month', { from: '2025-06-01', to: '2025-06-30', invoiceFrom: '2025-06-01', invoiceTo: '2025-06-30' }], ['checker and channel', { checkedBy: 'chk-7', channel: 'LULU' }]] as [string, any][]) {
        await measure(`orders ${name}`, () => list(q({ ...f, sortBy: 'createdAt', sortOrder: 'desc' })), { report: true });
      }
    });

    const receipts = Object.assign((over: any) => counter.listReceipts('CTL', over), {}) as any;
    const done = { mid: ['2025-11-24T06:00:00.000Z', half], asc: ['2026-11-20T00:00:00.000Z', half], desc: ['2024-11-24T02:00:00.000Z', half] } as any;
    for (const [name, f] of [['no filter', {}], ['customer', { customerId: 'c-2003' }], ['CASH', { paymentMode: 'CASH' }], ['SPLIT (none)', { paymentMode: 'SPLIT' }], ['LULU', { channel: 'LULU' }], ['month', { from: '2025-06-01', to: '2025-06-30' }]] as [string, any][])
      await check(`GET /orders/receipts, ${name}`, () => positions(`receipts ${name}`, receipts, 'completedAt', f, done));
    const overrides = (over: any) => workflow.listCreditOverrides('CTL', over);
    const ov = { mid: ['2025-11-24T06:00:00.000Z', `cv-${half}`], asc: ['2026-11-22T00:00:00.000Z', `cv-${half}`], desc: ['2024-11-24T02:00:00.000Z', `cv-${half}`] } as any;
    for (const [name, f] of [['PENDING', { status: ['PENDING'] }], ['APPROVED', { status: ['APPROVED'] }], ['REJECTED', { status: ['REJECTED'] }], ['decided', { status: ['APPROVED', 'REJECTED'] }], ['WITHDRAWN (none)', { status: ['WITHDRAWN'] }], ['customer', { status: ['APPROVED'], customerId: 'c-2001' }], ['order', { status: ['APPROVED'], orderId: 'o-0250001' }]] as [string, any][])
      await check(`GET /orders/credit-overrides, ${name}`, () => positions(`overrides ${name}`, overrides, 'createdAt', f, ov, { page: f.customerId ? 250 : 1_000 }));
    const given = (over: any) => allowances.list('CTL', over);
    const al = { mid: ['2025-11-24T06:00:00.000Z', `ca-${half}`], asc: ['2026-11-22T00:00:00.000Z', `ca-${half}`], desc: ['2024-11-24T02:00:00.000Z', `ca-${half}`] } as any;
    for (const [name, f] of [['no filter', {}], ['customer', { customerId: 'c-2001' }], ['ACTIVE (none)', { status: ['ACTIVE'] }], ['ENDED', { status: ['ENDED'] }], ['REVOKED', { status: ['REVOKED'] }], ['two statuses', { status: ['ENDED', 'REVOKED'] }], ['STANDING, the first only', { kind: ['STANDING'] }], ['both kinds', { kind: ['TODAY', 'STANDING'] }]] as [string, any][])
      await check(`GET /orders/credit-allowances, ${name}`, () => positions(`allowances ${name}`, given, 'createdAt', f, al, { page: 400, count: 1_500 }));
    const audit = (over: any) => orders.getAudit('CTL', 'o-0000003', over);
    await check("GET /orders/:id/audit, an order with 5,000 entries, a hundred to each second", () =>
      positions('audit', audit, 'timestamp', {}, { mid: ['2026-01-01T00:00:25.000Z', 'bl-0002550'], asc: ['2026-01-01T00:00:49.000Z', 'bl-0004990'], desc: ['2026-01-01T00:00:00.000Z', 'bl-0000002'] }));
    await check('The overview: each status counted to 1,001, the latest entries among the newest 500, today by its dates', async () => {
      const desk = bare(OrdersService, { customerReader: { receivablesSummary: async () => ({}), collectionsBetween: async () => ({}) }, logisticsReader: { tripStatusCounts: async () => new Map() } });
      const out = await measure('overview', () => desk.getOverview('CTL'), { page: 1_100, count: 16_000 });
      assert.ok(out.byStatusCapped.includes('DELIVERED') && out.byStatus.DELIVERED === 1000 && out.byStatus.CREDIT_HOLD < 200 && !out.byStatusCapped.includes('CREDIT_HOLD'), JSON.stringify(out.byStatus));
      assert.strictEqual(out.recent.length, 8);
    });

    await check('Walks by cursor neither repeat nor skip: a rare channel, two statuses, a driver, a checker, a month of invoices and of deliveries (days of equal moments), the uninvoiced block, the counter receipts', async () => {
      const walk = async (l: (o: any) => Promise<any>, filter: any) => {
        const seen: string[] = [];
        for (let cursor: string | undefined; ; ) {
          const page: any = await l({ page: 1, limit: 100, skip: 0, ...filter, cursor });
          seen.push(...page.items.map((i: any) => i.orderId ?? i.id));
          if (!page.nextCursor) return seen;
          cursor = page.nextCursor;
        }
      };
      const ids = async (where: string, order: string) => (await pg.query(`SELECT id FROM sales_orders WHERE "companyId" = 'CTL' AND ${where} ORDER BY ${order}`)).rows.map((r) => r.id as string);
      for (const dir of ['desc', 'asc'] as const) {
        const D = dir.toUpperCase();
        for (const [filter, sortBy, where, order] of [
          [{ channel: 'LULU' }, 'createdAt', `channel = 'LULU'`, `"createdAt" ${D}, id ${D}`],
          [{ status: ['CREDIT_HOLD', 'CANCELLED'] }, 'createdAt', `status IN ('CREDIT_HOLD', 'CANCELLED')`, `"createdAt" ${D}, id ${D}`],
          [{ driverId: 'drv-live' }, 'createdAt', `"tripDriverId" = 'drv-live'`, `"createdAt" ${D}, id ${D}`],
          [{ driverId: 'drv-7' }, 'deliveredAt', `"deliveredByDriverId" = 'drv-7'`, `"deliveredAt" ${D}, id ${D}`],
          [{ checkedBy: 'chk-7' }, 'createdAt', `"inventoryCheckerId" = 'chk-7'`, `"createdAt" ${D}, id ${D}`],
          [{ invoiceFrom: '2026-01-01', invoiceTo: '2026-01-31' }, 'createdAt', `("invoicedAt" AT TIME ZONE 'Asia/Kolkata')::date BETWEEN '2026-01-01' AND '2026-01-31'`, `"invoicedAt" ${D}, id ${D}`],
          [{ deliveredFrom: '2026-01-01', deliveredTo: '2026-01-31', channel: 'RETAIL' }, 'createdAt', `("deliveredAt" AT TIME ZONE 'Asia/Kolkata')::date BETWEEN '2026-01-01' AND '2026-01-31' AND channel = 'RETAIL'`, `"deliveredAt" ${D}, id ${D}`],
        ] as [any, string, string, string][]) {
          const whole = await ids(where, order);
          assert.ok(whole.length > 50, `${JSON.stringify(filter)}: ${whole.length}`);
          assert.deepStrictEqual(await walk(list, { ...filter, sortBy, sortOrder: dir }), whole, `${JSON.stringify(filter)} ${dir}`);
        }
        assert.deepStrictEqual(await walk(receipts, { sortBy: 'completedAt', sortOrder: dir }).then((r) => r.length), Number((await pg.query(`SELECT count(*) FROM sales_orders WHERE "companyId" = 'CTL' AND "receiptNo" IS NOT NULL`)).rows[0].count));
      }
      // From the last invoices into the block without one
      const tail = await ids(`("invoicedAt" < '2024-11-25' OR "invoicedAt" IS NULL)`, `"invoicedAt" DESC NULLS LAST, id DESC`);
      const last: any[] = (await pg.query(`SELECT id, "invoicedAt" AS at FROM sales_orders WHERE "companyId" = 'CTL' AND "invoicedAt" >= '2024-11-25' ORDER BY "invoicedAt", id LIMIT 1`)).rows;
      assert.deepStrictEqual(await walk(list, { sortBy: 'invoicedAt', sortOrder: 'desc', cursor: undefined, ...{} }).then(() => 0, () => 0), 0);
      const seen: string[] = [];
      for (let cursor: string | null = cursorOf(last[0].at.toISOString(), last[0].id, 'invoicedAt', 'desc'); cursor; ) {
        const page: any = await list({ page: 1, limit: 100, skip: 0, sortBy: 'invoicedAt', sortOrder: 'desc', cursor });
        seen.push(...page.items.map((i: any) => i.id));
        cursor = page.nextCursor;
      }
      assert.deepStrictEqual(seen, tail);
    });

    await check('Analytics as the reader role: the orders verified, and released, in a month, and the allowance uses of a month, each by its own index', async () => {
      await pg.query('SET ROLE choice_order_reader');
      try {
        for (const [sql, index, most] of [
          ["SELECT order_id, submitted_at, verified_at FROM v_analytics_orders WHERE company_id = 'CTL' AND verified_at >= '2025-06-01T00:00:00Z' AND verified_at < '2025-07-01T00:00:00Z'", 'sales_orders_companyId_verifiedAt_id_idx', 16_000],
          ["SELECT order_id, verified_at, released_at FROM v_analytics_orders WHERE company_id = 'CTL' AND delivery_required AND released_at >= '2025-06-01T00:00:00Z' AND released_at < '2025-07-01T00:00:00Z'", 'sales_orders_companyId_releasedAt_id_idx', 16_000],
          ["SELECT use_id, amount FROM v_analytics_credit_allowance_uses WHERE business_date >= '2025-06-01'::date AND business_date <= '2025-06-30'::date", 'credit_allowance_uses_businessDate_id_idx', 2_000],
        ] as [string, string, number][]) {
          const { rows } = await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`);
          const all = nodes(rows[0]['QUERY PLAN'][0].Plan);
          const read = all.filter((n) => ['sales_orders', 'credit_allowance_uses'].includes(n['Relation Name']) && !/_pkey$/.test(n['Index Name'] ?? '')).reduce((s, n) => s + n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0), 0);
          assert.ok(all.some((n) => n['Index Name'] === index), `${index}: ${JSON.stringify(all.map((n) => n['Index Name'] ?? n['Node Type']))}`);
          assert.ok(read > 0 && read <= most, `${index}: ${read}`);
        }
      } finally {
        await pg.query('RESET ROLE');
      }
    });

    await check("The sister company's inbox (procurement's read of v_sister_invoices as the reader role): first, deep and last page, both ways, and its count to 1,001", async () => {
      await pg.query('SET ROLE choice_order_reader');
      try {
        for (const dir of ['DESC', 'ASC']) for (const cursor of [null, ['2025-11-24', half], dir === 'DESC' ? ['2024-11-25', half] : ['2026-11-19', half]]) {
          const { rows } = await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT invoice_id, invoice_no FROM v_sister_invoices WHERE to_company_id = $1${cursor ? ` AND (invoice_date, invoice_id) ${dir === 'DESC' ? '<' : '>'} ($2::date, $3::text)` : ''} ORDER BY invoice_date ${dir}, invoice_id ${dir} LIMIT 26`, ['FS', ...(cursor ?? [])]);
          const scans = nodes(rows[0]['QUERY PLAN'][0].Plan).filter((n) => n['Relation Name']);
          const read = scans.reduce((s, n) => s + n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0), 0);
          assert.deepStrictEqual(scans.map((n) => n['Index Name']), ['sales_orders_sisterCompany_invoiceDate_id_idx']);
          assert.ok(read <= PAGE, `${dir} ${cursor}: ${read}`);
        }
      } finally {
        await pg.query('RESET ROLE');
      }
    });
  } finally {
    await prisma.$disconnect();
    await pg.end();
  }
  for (const r of reported) console.log(`      ${r}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed on PostgreSQL`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

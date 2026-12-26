/**
 * In-process exercise of what runs without PostgreSQL, Redis or Kafka: the possible-duplicate warning on a new order and a
 * counter sale, and the price rules' SETTINGS_CHANGED audit, both with a fake Prisma. Runs on staging or in CI, not on a
 * developer machine.
 *
 *   npx ts-node test/exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { DUPLICATE_SCAN_LIMIT, duplicateWarnings, itemSetKey, POSSIBLE_DUPLICATE } from '../src/modules/orders/duplicate-check';
import { pricingDefaults, pricingSettingChanges, pricingSettingsDetail, pricingSettingValues } from '../src/modules/orders/price-check';
import { OrdersService } from '../src/modules/orders/orders.service';
import { OrderPriceHoldService } from '../src/modules/orders/order-price-hold.service';
import { OrdersController } from '../src/modules/orders/orders.controller';
import { PERMISSIONS } from '../src/common/constants/permissions.constant';
import { GST_RATES } from '../src/common/constants/business.constants';
import { BASE_LEVELS, NO_PRICES } from './price-kit';
import { lineAmounts, orderTotals } from '../src/common/utils/gst-calc.util';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { holdsAnyPermission } from '../src/common/guards/permissions.guard';
import { SafeIdPipe } from '../src/common/pipes/safe-id.pipe';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';

Logger.overrideLogger(false);

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err.message]);
  }
}

const NOW = new Date('2026-11-09T10:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const candidate = (id: string, h: number, itemIds: string[], status: OrderStatus = OrderStatus.PENDING_INVENTORY) => ({
  id,
  orderNo: `ORD-2026-${id}`,
  status,
  createdAt: hoursAgo(h),
  items: itemIds.map((itemId) => ({ itemId })),
});

async function main() {
  // --- Path ids (test review, 12 Dec 2026: this service alone answered the code "Bad Request") ------------------------------

  await check('A path id of the wrong shape answers 400 INVALID_ID through the filter, as in every service; a good id passes', () => {
    const pipe = new SafeIdPipe();
    for (const good of ['01a2684e-4863-7de3-aae6-bd3ec819b30e', 'cust-002', 'a.b_c:d-1', 'x'.repeat(64)]) assert.strictEqual(pipe.transform(good), good);
    const sent: { status?: number; body?: any } = {};
    const reply = { status: (s: number) => ((sent.status = s), reply), send: (b: unknown) => ((sent.body = b), reply) };
    const host = { switchToHttp: () => ({ getResponse: () => reply, getRequest: () => ({ method: 'GET', url: '/orders/x', routeOptions: { url: '/orders/:id' }, headers: {} }) }) } as any;
    const filter = new HttpExceptionFilter();
    (filter as any).logger = { warn: () => undefined, error: () => undefined };
    for (const bad of ['x'.repeat(65), '', 'a b', "1'; DROP", 'id\u0000', 'ü-1', 'a/b']) {
      let thrown: unknown;
      try { pipe.transform(bad); } catch (e) { thrown = e; }
      assert.ok(thrown, `refused: ${JSON.stringify(bad)}`);
      filter.catch(thrown, host);
      assert.strictEqual(sent.status, 400);
      assert.strictEqual(sent.body?.error?.code, 'INVALID_ID', `code for ${JSON.stringify(bad)}`);
      assert.strictEqual(sent.body?.error?.message, 'id contains invalid characters');
    }
    assert.throws(() => pipe.transform(undefined as unknown as string));
  });

  // --- Possible duplicate (demo OrderEntry.tsx, Module B) -------------------------------------------------------------

  await check('The item set compares as the demo does: distinct ids, sorted, quantities and godowns aside', () => {
    assert.strictEqual(itemSetKey(['b', 'a', 'b']), 'a,b');
    assert.strictEqual(itemSetKey(['a', 'b']), itemSetKey(['b', 'a', 'a']));
  });

  await check('Same customer, same items within 24 hours: one POSSIBLE_DUPLICATE naming the newest such order', () => {
    const warnings = duplicateWarnings({ id: 'new', itemIds: ['i1', 'i2'] }, [candidate('0001', 20, ['i2', 'i1']), candidate('0002', 3, ['i1', 'i2', 'i1'])], NOW);
    assert.deepStrictEqual(warnings, [{ code: POSSIBLE_DUPLICATE, orderId: '0002', orderNo: 'ORD-2026-0002', status: OrderStatus.PENDING_INVENTORY, at: hoursAgo(3).toISOString() }]);
  });

  await check('No warning for other items, a cancelled order, the order itself, or one older than 24 hours', () => {
    const none = duplicateWarnings(
      { id: 'new', itemIds: ['i1', 'i2'] },
      [candidate('0001', 2, ['i1']), candidate('0002', 2, ['i1', 'i2', 'i3']), candidate('0003', 2, ['i1', 'i2'], OrderStatus.CANCELLED), candidate('new', 0, ['i1', 'i2']), candidate('0004', 24, ['i1', 'i2'])],
      NOW,
    );
    assert.deepStrictEqual(none, []);
  });

  await check('The service reads a bounded, indexed slice and never fails the order', async () => {
    let args: any;
    const prisma = { salesOrder: { findMany: async (a: any) => { args = a; return [{ ...candidate('0002', 0, ['i1', 'i2']), createdAt: new Date(Date.now() - 3_600_000) }]; } } };
    const service = new OrdersService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const warnings = await service.duplicateWarnings('CTL', { id: 'new', customerId: 'cust-1', items: [{ itemId: 'i2' }, { itemId: 'i1' }] });
    assert.strictEqual(warnings.length, 1);
    assert.strictEqual(warnings[0].code, POSSIBLE_DUPLICATE);
    assert.strictEqual(args.take, DUPLICATE_SCAN_LIMIT);
    assert.strictEqual(args.where.companyId, 'CTL');
    assert.strictEqual(args.where.customerId, 'cust-1');
    assert.deepStrictEqual(args.where.id, { not: 'new' });
    assert.deepStrictEqual(args.where.status, { not: OrderStatus.CANCELLED });
    assert.deepStrictEqual(args.where.items, { some: { itemId: 'i1' } });
    assert.deepStrictEqual(args.orderBy, { createdAt: 'desc' });
    assert.ok(args.where.createdAt.gt instanceof Date);

    const broken = new OrdersService({ salesOrder: { findMany: async () => { throw new Error('down'); } } } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    assert.deepStrictEqual(await broken.duplicateWarnings('CTL', { id: 'new', customerId: 'cust-1', items: [{ itemId: 'i1' }] }), []);
  });

  await check('POST /orders answers with warnings whatever the order became', async () => {
    let args: any;
    const prisma = { salesOrder: { findMany: async (a: any) => { args = a; return [{ ...candidate('0002', 0, ['i1']), createdAt: new Date(Date.now() - 5 * 3_600_000) }]; } } };
    const service = new OrdersService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    (service as any).intake = async () => ({ id: 'o1', status: OrderStatus.DRAFT });
    const saved: any = await service.createOrder({ id: 'u1', role: 'BILLING' }, 't', 'CTL', { customerId: 'cust-1', items: [{ itemId: 'i1' }] } as any);
    assert.strictEqual(saved.status, OrderStatus.DRAFT);
    assert.deepStrictEqual(saved.warnings.map((w: any) => w.orderNo), ['ORD-2026-0002']);
    assert.deepStrictEqual(args.where.id, { not: 'o1' }, 'the saved order is not compared with itself');
  });

  // --- Price rules' audit (demo settings.ts updateSettings) -----------------------------------------------------------

  await check('Only what really changed is audited, each field with its old and new value', () => {
    const before = pricingSettingValues(pricingDefaults('CTL'));
    const after = { ...before, rateCutHoldPct: 4, discountLedger: 'Discount Allowed' };
    const changes = pricingSettingChanges(before, after);
    assert.deepStrictEqual(changes, [
      { field: 'rateCutHoldPct', from: 5, to: 4 },
      { field: 'discountLedger', from: 'Trade Discount', to: 'Discount Allowed' },
    ]);
    assert.strictEqual(pricingSettingsDetail(changes), 'rateCutHoldPct: 5 → 4, discountLedger: Trade Discount → Discount Allowed');
    // 5 and 5.00 are the same value
    assert.deepStrictEqual(pricingSettingChanges(before, pricingSettingValues({ ...pricingDefaults('CTL'), rateCutHoldPct: new Prisma.Decimal('5.00') })), []);
  });

  function priceHold(existing: Record<string, any> | null) {
    const audits: any[] = [];
    let row = existing;
    let inTx = false;
    const tx = {
      pricingSettings: {
        findUnique: async () => row,
        upsert: async (a: any) => {
          row = row ? { ...row, ...a.update } : { ...a.create };
          for (const k of ['rateCutHoldPct', 'minMarginPct', 'discountLimitAmount', 'discountLimitPct']) row![k] = new Prisma.Decimal(row![k]);
          return row;
        },
      },
      settingsAuditLog: { create: async (a: any) => { assert.ok(inTx, 'the audit is written inside the transaction'); audits.push(a.data); return a.data; } },
    };
    const prisma = { $transaction: async (fn: any) => { inTx = true; try { return await fn(tx); } finally { inTx = false; } } };
    const pricing = { settings: async () => ({ ...pricingDefaults('CTL'), ...(row ?? {}), updatedBy: row?.updatedBy ?? null, updatedAt: null }) };
    const service = new OrderPriceHoldService(prisma as any, {} as any, pricing as any, {} as any, {} as any, {} as any, {} as any);
    return { service, audits };
  }

  await check('PUT /orders/price-settings writes one SETTINGS_CHANGED entry in the same transaction, with before and after', async () => {
    const { service, audits } = priceHold(null);
    await service.updateSettings({ id: 'usr-sup', role: 'SUPERVISOR' }, 'CTL', { rateCutHoldPct: 4, minMarginPct: 3, freightLedger: ' Freight Out ' } as any);
    assert.strictEqual(audits.length, 1);
    const a = audits[0];
    assert.strictEqual(a.action, 'SETTINGS_CHANGED');
    assert.strictEqual(a.companyId, 'CTL');
    assert.strictEqual(a.actorId, 'usr-sup');
    assert.strictEqual(a.actorRole, 'SUPERVISOR');
    // minMarginPct was sent unchanged, so it is not named
    assert.strictEqual(a.detail, 'rateCutHoldPct: 5 → 4, freightLedger: CARRIAGE OUTWARDS → Freight Out');
    assert.deepStrictEqual(a.details.fields, ['rateCutHoldPct', 'freightLedger']);
    assert.ok(!/cost/i.test(JSON.stringify(a)), 'no cost in the entry');
  });

  await check('A save that changes nothing writes no audit entry', async () => {
    const { service, audits } = priceHold({ companyId: 'CTL', ...pricingDefaults('CTL'), updatedBy: 'usr-sup' });
    await service.updateSettings({ id: 'usr-sup', role: 'SUPERVISOR' }, 'CTL', { rateCutHoldPct: 5, discountLedger: 'Trade Discount' } as any);
    assert.strictEqual(audits.length, 0);
  });

  // --- Keyset pagination beside page (AGENT.md §3.3) -------------------------------------------------------------------

  const D0 = new Prisma.Decimal(0);
  const orderRow = (id: string, createdAt: string) => ({ id, createdAt: new Date(createdAt), updatedAt: new Date(createdAt), invoicedAt: null, wantedBy: null, discountAmount: D0, grandTotal: D0, amountReceived: D0, creditAmount: D0, subtotal: D0, cgstAmount: D0, sgstAmount: D0, igstAmount: D0, extraCharges: D0, roundOff: D0, priceHoldReasons: [], _count: { items: 1 } });
  const orderPrisma = (rows: any[], calls: any[]) => ({
    salesOrder: {
      findMany: async (a: any) => { calls.push(a); return rows.slice(0, a.take); },
      count: async (a: any) => { calls.push('count'); calls.push({ counted: a }); return 30; },
    },
    // The page's lines, counted by a read of their own (never Prisma's relation _count)
    orderItem: { groupBy: async (a: any) => a.where.orderId.in.map((orderId: string) => ({ orderId, _count: { _all: 2 } })) },
  });

  await check('GET /orders page 1: a total, limit + 1 rows read, and the nextCursor that continues after the last row', async () => {
    const calls: any[] = [];
    const rows = [orderRow('o3', '2026-11-09T03:00:00Z'), orderRow('o2', '2026-11-09T02:00:00Z'), orderRow('o1', '2026-11-09T01:00:00Z')];
    const service = new OrdersService(orderPrisma(rows, calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const res: any = await service.listOrders('CTL', { page: 1, limit: 2, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' } as any);
    assert.strictEqual(res.items.length, 2);
    assert.deepStrictEqual([res.pagination.totalItems, res.pagination.totalCapped], [30, false]);
    // Counted in the list's own order, and no further than 1,001
    const counted = calls.find((c) => c.counted).counted;
    assert.deepStrictEqual([counted.take, counted.orderBy], [1001, [{ createdAt: 'desc' }, { id: 'desc' }]]);
    assert.ok(calls.every((c) => !c.include), 'no relation count beside the rows');
    assert.deepStrictEqual(res.items.map((i: any) => i.itemCount), [2, 2]);
    assert.strictEqual(calls[0].take, 3);
    assert.deepStrictEqual(calls[0].orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
    const decoded = JSON.parse(Buffer.from(res.nextCursor, 'base64url').toString('utf8'));
    assert.deepStrictEqual(decoded, { v: '2026-11-09T02:00:00.000Z', i: 'o2', s: 'createdAt', o: 'desc' });
  });

  await check('GET /orders?cursor=: keyset where after (createdAt, id), no COUNT, totalItems null, nextCursor null at the end', async () => {
    const calls: any[] = [];
    const service = new OrdersService(orderPrisma([orderRow('o1', '2026-11-09T01:00:00Z')], calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const cursor = Buffer.from(JSON.stringify({ v: '2026-11-09T02:00:00.000Z', i: 'o2', s: 'createdAt', o: 'desc' })).toString('base64url');
    const res: any = await service.listOrders('CTL', { page: 1, limit: 2, skip: 0, cursor, sortBy: 'createdAt', sortOrder: 'desc' } as any);
    assert.ok(!calls.includes('count'), 'no COUNT on the cursor path');
    assert.strictEqual(res.pagination.totalItems, null);
    assert.strictEqual(res.nextCursor, null);
    // Two exact ranges, one statement each: the same moment past the id, then past the moment (no OR, which is only a filter)
    assert.deepStrictEqual(calls.map((c) => c.where.AND), [
      [{ companyId: 'CTL' }, { createdAt: new Date('2026-11-09T02:00:00.000Z'), id: { lt: 'o2' } }],
      [{ companyId: 'CTL' }, { createdAt: { lt: new Date('2026-11-09T02:00:00.000Z') } }],
    ]);
  });

  await check('A cursor made for another sort is 400 INVALID_CURSOR; page and cursor together are 400 CURSOR_WITH_PAGE', async () => {
    const service = new OrdersService(orderPrisma([], []) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const cursor = Buffer.from(JSON.stringify({ v: 'ORD-1', i: 'o2', s: 'orderNo', o: 'desc' })).toString('base64url');
    await assert.rejects(service.listOrders('CTL', { page: 1, limit: 2, skip: 0, cursor, sortBy: 'createdAt', sortOrder: 'desc' } as any), (e: any) => e.response?.error === 'INVALID_CURSOR');
    const { plainToInstance } = await import('class-transformer');
    const { ListOrdersQueryDto } = await import('../src/modules/orders/dto/order.dto');
    assert.throws(() => plainToInstance(ListOrdersQueryDto, { page: '2', cursor }), (e: any) => e.response?.error === 'CURSOR_WITH_PAGE');
  });

  await check('GET /orders: a cursor whose date is not a date is 400 INVALID_CURSOR, not a 500; a page past the first 1,000 rows is 400 USE_CURSOR and reads nothing; past 1,000 rows the total is "at least"', async () => {
    const calls: any[] = [];
    const service = (count = 30) => {
      const prisma = orderPrisma([orderRow('o3', '2026-11-09T03:00:00Z'), orderRow('o2', '2026-11-09T02:00:00Z'), orderRow('o1', '2026-11-09T01:00:00Z')], calls);
      return new OrdersService({ ...prisma, salesOrder: { ...prisma.salesOrder, count: async () => count } } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    };
    const bad = (v: unknown) => Buffer.from(JSON.stringify({ v, i: 'o2', s: 'createdAt', o: 'desc' })).toString('base64url');
    for (const v of ['not-a-date', 12]) {
      await assert.rejects(service().listOrders('CTL', { page: 1, limit: 2, skip: 0, cursor: bad(v), sortBy: 'createdAt', sortOrder: 'desc' } as any), (e: any) => e.getStatus?.() === 400 && e.getResponse().error === 'INVALID_CURSOR');
    }
    await assert.rejects(service().listOrders('CTL', { page: 42, limit: 25, skip: 1025, sortBy: 'createdAt', sortOrder: 'desc' } as any), (e: any) => e.getStatus?.() === 400 && e.getResponse().error === 'USE_CURSOR');
    assert.deepStrictEqual(calls, [], 'refused before any read');
    const first: any = await service(1001).listOrders('CTL', { page: 1, limit: 2, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' } as any);
    assert.deepStrictEqual([first.pagination.totalItems, first.pagination.totalCapped, first.pagination.totalPages], [1000, true, 500]);
    const later: any = await service(1001).listOrders('CTL', { page: 2, limit: 2, skip: 2, sortBy: 'createdAt', sortOrder: 'desc' } as any);
    assert.deepStrictEqual([later.pagination.totalItems, later.pagination.totalCapped, later.pagination.hasNextPage], [5, true, true], 'a later page counts nothing: the rows seen so far, at least');
  });

  await check('GET /orders with one status sends that status; several are one range each, merged newest first, the rows then read by id', async () => {
    const one: any[] = [];
    const query = { page: 1, limit: 2, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' };
    await new OrdersService(orderPrisma([], one) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { ...query, status: ['CREDIT_HOLD'] } as any);
    assert.deepStrictEqual(one[0].where, { AND: [{ companyId: 'CTL', status: 'CREDIT_HOLD' }, { status: 'CREDIT_HOLD' }] }, 'never a list without its filter');
    const calls: any[] = [];
    const rows: Record<string, any[]> = {
      PENDING_INVENTORY: [orderRow('o5', '2026-11-09T05:00:00Z'), orderRow('o2', '2026-11-09T02:00:00Z')],
      RECHECK: [orderRow('o4', '2026-11-09T04:00:00Z'), orderRow('o1', '2026-11-09T01:00:00Z')],
    };
    const prisma = {
      salesOrder: {
        findMany: async (a: any) => {
          calls.push(a);
          // The page over the gathered ids: ordered, offset and limited as the database does (createdAt desc, id desc)
          if (a.where.id?.in) {
            assert.deepStrictEqual([a.orderBy, a.skip, a.take], [[{ createdAt: 'desc' }, { id: 'desc' }], 0, 3], 'ORDER BY, OFFSET and LIMIT in the statement');
            const picked = Object.values(rows).flat().filter((r) => a.where.id.in.includes(r.id));
            return picked.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime() || (x.id < y.id ? 1 : -1)).slice(a.skip, a.skip + a.take);
          }
          return rows[a.where.AND[1].status];
        },
        count: async (a: any) => (a.where.AND[1].status === 'RECHECK' ? 40 : 1001),
      },
      orderItem: { groupBy: async () => [] },
    };
    const res: any = await new OrdersService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { ...query, status: ['PENDING_INVENTORY', 'RECHECK'] } as any);
    assert.deepStrictEqual(res.items.map((i: any) => i.id), ['o5', 'o4']);
    assert.deepStrictEqual([res.pagination.totalItems, res.pagination.totalCapped], [1000, true]);
    assert.deepStrictEqual(JSON.parse(Buffer.from(res.nextCursor, 'base64url').toString('utf8')).i, 'o4');
    assert.deepStrictEqual(calls[2].where, { id: { in: ['o5', 'o2', 'o4', 'o1'] } }, 'every key the branches gathered; the database picks the page');
    assert.ok(calls[0].select && !calls[2].select, 'keys first, then the page');
  });

  await check('GET /orders: the sort an index serves with the filters, else 400 SORT_NOT_SUPPORTED saying what it goes with; creation order with invoice or delivery dates is those dates\' order', async () => {
    const { orderListPlan } = await import('../src/modules/orders/order-list-plan');
    const plan = (q: any) => orderListPlan({ sortBy: 'createdAt', sortOrder: 'desc', ...q });
    assert.deepStrictEqual(plan({}), { sortBy: 'createdAt', branches: [] });
    assert.deepStrictEqual(plan({ invoiceFrom: '2026-11-01' }).sortBy, 'invoicedAt');
    assert.deepStrictEqual(plan({ deliveredFrom: '2026-11-01', invoiceFrom: '2026-11-01', status: ['DELIVERED'] }).sortBy, 'deliveredAt');
    assert.deepStrictEqual(plan({ from: '2026-11-01', invoiceFrom: '2026-11-01' }).sortBy, 'createdAt', 'creation dates are its own range');
    const refused = (q: any, filters: string[]) => assert.throws(() => plan(q), (e: any) => e.getStatus() === 400 && e.getResponse().error === 'SORT_NOT_SUPPORTED' && assert.deepStrictEqual(e.getResponse().details, { sortBy: q.sortBy, filters }) === undefined);
    refused({ sortBy: 'orderNo', status: ['DELIVERED'] }, ['status']);
    refused({ sortBy: 'orderNo', invoiceFrom: '2026-11-01' }, ['invoiceFrom']);
    refused({ sortBy: 'invoicedAt', customerId: 'c1', channel: 'RETAIL' }, ['customerId', 'channel']);
    refused({ sortBy: 'deliveredAt', paymentMode: 'CASH' }, ['paymentMode']);
    refused({ sortBy: 'deliveredAt', deliveryRequired: false }, ['deliveryRequired']);
    for (const ok of [{ sortBy: 'orderNo', search: 'CW' }, { sortBy: 'invoicedAt', invoiceFrom: '2026-11-01', status: ['DELIVERED'] }, { sortBy: 'deliveredAt', status: ['DELIVERED'], driverId: 'd' }, { sortBy: 'deliveredAt', deliveredTo: '2026-11-01', channel: 'RETAIL' }]) assert.strictEqual(plan(ok).sortBy, ok.sortBy);
    // Branches share no row and together are the filter
    assert.deepStrictEqual(plan({ driverId: 'd' }).branches, [{ deliveredByDriverId: 'd' }, { deliveredByDriverId: null, tripDriverId: 'd' }]);
    assert.deepStrictEqual(plan({ checkedBy: 'c', driverId: 'd', status: ['DRAFT', 'RECHECK'] }).branches, [], "a checker's are read by their checks");
    refused({ sortBy: 'deliveredAt', checkedBy: 'c' }, ['checkedBy']);
    assert.deepStrictEqual(plan({ status: ['DRAFT', 'RECHECK', 'DRAFT'] }).branches, [{ status: 'DRAFT' }, { status: 'RECHECK' }]);
    assert.deepStrictEqual(plan({ status: ['DRAFT', 'RECHECK'], customerId: 'c1' }).branches, [], "a customer's orders are read on their own");
    // B4 (0.2.0 step 2a-1): deliveryRequired alone is one range of (companyId, deliveryRequired, createdAt, id); with statuses a branch
    // each on (companyId, deliveryRequired, status, createdAt, id); an issue is read on order_issues, in creation order only
    assert.deepStrictEqual(plan({ deliveryRequired: false }).branches, []);
    assert.deepStrictEqual(plan({ deliveryRequired: true, status: ['DRAFT', 'RECHECK'] }).branches, [{ status: 'DRAFT' }, { status: 'RECHECK' }]);
    assert.deepStrictEqual(plan({ issue: 'DAMAGED', status: ['DRAFT', 'RECHECK'] }).branches, [], "an issue's are read by order_issues");
    refused({ sortBy: 'deliveredAt', issue: 'DAMAGED', customerType: 'HORECA' }, ['customerType', 'issue']);
    refused({ sortBy: 'invoicedAt', creditStatus: 'BLOCKED', billingAgentId: 'b' }, ['creditStatus', 'billingAgentId']);
    assert.deepStrictEqual(plan({ customerType: 'HORECA', creditStatus: 'BLOCKED', billingAgentId: 'b' }), { sortBy: 'createdAt', branches: [] });
  });

  // --- B2: who checked or delivered an order, the delivery dates and late delivery on GET /orders ---------------------

  const { checkedByWhere, deliveredLateWhere, driverWhere } = await import('../src/modules/orders/order-list-filters');
  const { isDeliveredLate, deliveredLateOf } = await import('../src/modules/orders/order-view.mapper');
  const at = (iso: string) => new Date(iso);
  const day = (date: string) => new Date(`${date}T00:00:00.000Z`);

  await check('Late is delivered on a later IST day than wantedBy; no wantedBy is on time; not delivered is null', () => {
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-09T18:29:59.999Z'), wantedBy: day('2026-11-09'), deliveredLate: null }), false, '23:59 IST on the wanted day');
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-09T18:30:00.000Z'), wantedBy: day('2026-11-09'), deliveredLate: null }), true, '00:00 IST the day after');
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-08T20:00:00.000Z'), wantedBy: day('2026-11-09'), deliveredLate: null }), false, '01:30 IST on the wanted day, 8 Nov in UTC');
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-12T05:00:00.000Z'), wantedBy: null, deliveredLate: null }), false);
    assert.strictEqual(isDeliveredLate({ deliveredAt: null, wantedBy: day('2026-11-01'), deliveredLate: null }), null);
  });

  await check('GET /orders?late= reads the deliveredLate stored with the delivery (Q17), with or without delivery dates, in delivery order', async () => {
    const { orderListPlan } = await import('../src/modules/orders/order-list-plan');
    const plan = (q: any) => orderListPlan({ sortBy: 'createdAt', sortOrder: 'desc', ...q });
    assert.deepStrictEqual(deliveredLateWhere(true), { deliveredLate: true });
    assert.deepStrictEqual(deliveredLateWhere(false), { deliveredLate: false });
    // The stored value wins; an order delivered before it was stored is worked out as before
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-12T05:00:00.000Z'), wantedBy: day('2026-11-01'), deliveredLate: false }), false);
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-12T05:00:00.000Z'), wantedBy: day('2026-11-01'), deliveredLate: null }), true);
    assert.strictEqual(deliveredLateOf(at('2026-11-09T18:30:00.000Z'), day('2026-11-09')), true, '00:00 IST the day after');
    assert.strictEqual(deliveredLateOf(at('2026-11-09T18:29:59.999Z'), day('2026-11-09')), false, '23:59 IST on the wanted day');
    assert.strictEqual(deliveredLateOf(at('2026-11-09T18:30:00.000Z'), null), false, 'no wanted-by date is on time');
    // Late alone is in delivery order, one range of (companyId, deliveredLate, deliveredAt, id); with creation dates, in creation order
    assert.deepStrictEqual(plan({ late: true }), { sortBy: 'deliveredAt', branches: [] });
    assert.deepStrictEqual(plan({ late: false, status: ['DELIVERED', 'COMPLETED_COUNTER'] }), { sortBy: 'deliveredAt', branches: [] });
    assert.deepStrictEqual(plan({ late: true, from: '2026-11-01', to: '2026-11-03' }).sortBy, 'createdAt');
    assert.deepStrictEqual(plan({ late: true, deliveredFrom: '2026-11-01', deliveredTo: '2026-11-03', channel: ['RETAIL'] }), { sortBy: 'deliveredAt', branches: [] });
    assert.throws(() => plan({ late: true, channel: ['RETAIL'] }), (e: any) => e.response?.error === 'SORT_NOT_SUPPORTED' && /give delivery dates/.test(e.response.message));
  });

  await check('GET /orders filters checkedBy, driverId, deliveredFrom/To and late in the database, beside the search', async () => {
    const calls: any[] = [];
    const service = new OrdersService(orderPrisma([], calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await service.listOrders('CTL', {
      page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc',
      search: 'ORD', checkedBy: 'usr-god', driverId: 'usr-drv', deliveredFrom: '2026-11-01', deliveredTo: '2026-11-03', late: true,
    } as any);
    // With delivery dates the list is in deliveredAt order, inside them
    assert.deepStrictEqual(calls.filter((c) => c.where).map((c) => c.orderBy), [[{ deliveredAt: 'desc' }, { id: 'desc' }]]);
    assert.deepStrictEqual(driverWhere('usr-drv'), { OR: [{ deliveredByDriverId: 'usr-drv' }, { deliveredByDriverId: null, tripDriverId: 'usr-drv' }] });
    const where = calls[0].where;
    assert.strictEqual(where.companyId, 'CTL');
    assert.deepStrictEqual(where.deliveredAt, { gte: at('2026-10-31T18:30:00.000Z'), lt: at('2026-11-03T18:30:00.000Z') });
    assert.strictEqual(where.OR.length, 3, 'the search keeps its own OR');
    assert.deepStrictEqual(where.AND, [checkedByWhere('usr-god'), driverWhere('usr-drv'), deliveredLateWhere(true)]);
    assert.deepStrictEqual(checkedByWhere('usr-god'), { checks: { some: { userId: 'usr-god' } } });
    // A driver alone is two ranges; a checker alone is a page of their checks, then those orders
    const driver: any[] = [];
    const page = { page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' };
    await new OrdersService(orderPrisma([], driver) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { ...page, driverId: 'usr-drv' } as any);
    assert.deepStrictEqual(driver.map((c) => c.where.AND[1]), [{ deliveredByDriverId: 'usr-drv' }, { deliveredByDriverId: null, tripDriverId: 'usr-drv' }]);
    const checks: any[] = [];
    const checked = { ...orderPrisma([orderRow('o2', '2026-11-09T02:00:00Z'), orderRow('o1', '2026-11-09T01:00:00Z')], []), orderCheck: { findMany: async (a: any) => { checks.push(a); return [{ id: 'o1', createdAt: at('2026-11-09T01:00:00.000Z') }, { id: 'o2', createdAt: at('2026-11-09T00:00:00.000Z') }]; } } };
    const mine: any = await new OrdersService(checked as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { ...page, checkedBy: 'usr-god', channel: 'RETAIL', from: '2026-11-09', to: '2026-11-09' } as any);
    assert.deepStrictEqual(checks[0].where, { companyId: 'CTL', userId: 'usr-god', createdAt: { gte: at('2026-11-08T18:30:00.000Z'), lt: at('2026-11-09T18:30:00.000Z') }, order: { is: { channel: 'RETAIL' } } });
    assert.deepStrictEqual(mine.items.map((i: any) => i.id), ['o1', 'o2'], "in the checks' order");
    assert.ok(!calls.includes('count'), 'a page that shows the end counts nothing');

    const plain: any[] = [];
    await new OrdersService(orderPrisma([], plain) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' } as any);
    assert.deepStrictEqual(plain[0].where, { companyId: 'CTL' }, 'no new filter, no new condition');
  });

  await check('GET /orders rows carry the checker, the trip driver, the delivering driver, deliveredAt and deliveredLate; names in one read; no names, still a list', async () => {
    const { ServiceUnavailableException } = await import('@nestjs/common');
    const rows = [
      { ...orderRow('o2', '2026-11-09T02:00:00Z'), inventoryCheckerId: 'usr-god', tripDriverId: 'usr-drv', deliveredByDriverId: 'usr-drv', deliveredAt: at('2026-11-10T18:30:00.000Z'), wantedBy: day('2026-11-10') },
      { ...orderRow('o1', '2026-11-09T01:00:00Z'), inventoryCheckerId: 'usr-god', tripDriverId: 'usr-drv2', deliveredByDriverId: null, deliveredAt: null },
    ];
    const reads: string[][] = [];
    const staff = { namesOf: async (ids: string[]) => { reads.push(ids); return new Map([['usr-god', 'Test Checker (Godown)'], ['usr-drv2', 'Test Driver (Driver)']]); } };
    const query = { page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' } as any;
    const res: any = await new OrdersService(orderPrisma(rows, []) as any, {} as any, {} as any, staff as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', query);
    assert.deepStrictEqual(reads, [['usr-god', 'usr-drv', 'usr-drv2']], 'one read for the page, each id once');
    const [first, second] = res.items;
    assert.strictEqual(first.inventoryCheckerId, 'usr-god');
    assert.deepStrictEqual(first.inventoryChecker, { id: 'usr-god', fullName: 'Test Checker (Godown)' });
    assert.strictEqual(first.tripDriverId, 'usr-drv');
    assert.strictEqual(first.tripDriver, null, 'a driver the staff directory does not name');
    assert.strictEqual(first.deliveredByDriverId, 'usr-drv');
    assert.strictEqual(first.deliveredByDriver, null);
    assert.strictEqual(first.deliveredAt, '2026-11-10T18:30:00.000Z');
    assert.strictEqual(first.deliveredLate, true);
    assert.strictEqual(second.tripDriverId, 'usr-drv2');
    assert.deepStrictEqual(second.tripDriver, { id: 'usr-drv2', fullName: 'Test Driver (Driver)' });
    assert.strictEqual(second.deliveredByDriverId, null);
    assert.strictEqual(second.deliveredByDriver, null);
    assert.strictEqual(second.deliveredAt, null);
    assert.strictEqual(second.deliveredLate, null);

    const down = { namesOf: async () => { throw new ServiceUnavailableException({ error: 'DOWNSTREAM_UNAVAILABLE', message: 'Staff data is temporarily unavailable' }); } };
    const degraded: any = await new OrdersService(orderPrisma(rows, []) as any, {} as any, {} as any, down as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', query);
    assert.strictEqual(degraded.items.length, 2);
    assert.strictEqual(degraded.items[0].inventoryCheckerId, 'usr-god');
    assert.strictEqual(degraded.items[0].inventoryChecker, null);
  });

  await check('The query takes checkedBy, driverId, deliveredFrom, deliveredTo and late=true|false, and refuses bad values', async () => {
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const { ListOrdersQueryDto } = await import('../src/modules/orders/dto/order.dto');
    const ok = plainToInstance(ListOrdersQueryDto, { checkedBy: 'usr-god', driverId: 'usr-drv', deliveredFrom: '2026-11-01', deliveredTo: '2026-11-30', late: 'false' });
    assert.deepStrictEqual(await validate(ok), []);
    assert.strictEqual(ok.late, false);
    assert.strictEqual(plainToInstance(ListOrdersQueryDto, { late: 'true' }).late, true);
    const bad = plainToInstance(ListOrdersQueryDto, { checkedBy: "x' OR 1=1", driverId: 'a b', deliveredFrom: '2026-02-30', deliveredTo: '1 Nov', late: '1' });
    assert.deepStrictEqual((await validate(bad)).map((e) => e.property).sort(), ['checkedBy', 'deliveredFrom', 'deliveredTo', 'driverId', 'late']);
  });

  await check("The godown's verified and discrepancy events and the delivered event store what checkedBy and driverId read", async () => {
    const { OrderWorkflowService } = await import('../src/modules/orders/order-workflow.service');
    const { OrderLifecycleService } = await import('../src/modules/orders/order-lifecycle.service');
    const audits: any[] = [];
    const updates: any[] = [];
    const order = (status: OrderStatus) => ({
      id: 'o1', orderNo: 'ORD-2026-0001', companyId: 'CTL', customerId: 'c1', status, deliveryTripId: null, tripNumber: null, recheckReason: null,
      discrepancyReasons: [], deliveryRequired: true, priority: 'STANDARD', grandTotal: new Prisma.Decimal(100),
      items: [{ id: 'l1', itemName: 'Sunflower Oil 1 L', requestedQty: new Prisma.Decimal(2), verifiedQty: null, isDiscrepancy: false }],
    });
    let current: any;
    const tx = {
      // The trail's stamps (verifiedAt) are updates of their own
      salesOrder: { updateMany: async (a: any) => { if (a.data.status) updates.push(a.data); return { count: 1 }; } },
      orderAuditLog: { create: async (a: any) => { audits.push(a.data); return a.data; } },
      orderItem: { update: async () => undefined },
      orderCheck: { upsert: async (a: any) => { checks.push(a); } },
      orderIssue: { createMany: async (a: any) => { issues.push(a); return { count: a.data.length }; } },
    };
    const checks: any[] = [];
    const issues: any[] = [];
    const prisma = { salesOrder: { findUnique: async () => current }, $transaction: async (fn: any) => fn(tx) };
    const workflow = new OrderWorkflowService(prisma as any, new OrderLifecycleService({ add: async () => undefined } as any), {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);

    current = order(OrderStatus.PENDING_INVENTORY);
    await workflow.handleInventoryVerified({ orderId: 'o1', verifiedBy: 'usr-god' });
    current = order(OrderStatus.PENDING_INVENTORY);
    await workflow.handleInventoryDiscrepancy({ orderId: 'o1', flaggedBy: 'usr-god2', discrepancies: [{ orderItemId: 'l1', verifiedQty: 1, reason: 'SHORTAGE' }] });
    current = order(OrderStatus.OUT_FOR_DELIVERY);
    await workflow.handleDelivered({ tripId: 't1', orderId: 'o1', deliveredByDriverId: 'usr-drv', deliveredAt: '2026-11-10T05:00:00.000Z' });

    assert.deepStrictEqual(audits.map((a) => a.actorId), ['usr-god', 'usr-god2', 'usr-drv']);
    current = { ...order(OrderStatus.PRICE_HOLD), createdAt: at('2026-11-09T01:00:00.000Z') };
    await workflow.handleInventoryVerified({ orderId: 'o1', verifiedBy: 'usr-god3' });
    // One row for each checker of the order, with its book and creation; a delivery is not a check
    assert.deepStrictEqual(checks.map((c) => c.where.id_userId), [{ id: 'o1', userId: 'usr-god' }, { id: 'o1', userId: 'usr-god2' }, { id: 'o1', userId: 'usr-god3' }]);
    assert.deepStrictEqual([checks[2].create, checks[2].update], [{ id: 'o1', userId: 'usr-god3', companyId: 'CTL', createdAt: at('2026-11-09T01:00:00.000Z') }, {}]);
    assert.deepStrictEqual([updates[0].inventoryCheckerId, updates[1].inventoryCheckerId], ['usr-god', 'usr-god2']);
    assert.strictEqual(updates[2].deliveredByDriverId, 'usr-drv');
    // B4 (0.2.0 step 2a-1): the flagged reasons, once each, with the order's book and creation, beside discrepancyReasons; a verify writes none
    assert.deepStrictEqual(issues, [{ data: [{ id: 'o1', reason: 'SHORTAGE', companyId: 'CTL', createdAt: undefined }], skipDuplicates: true }]);
    assert.deepStrictEqual(updates[2].deliveredAt, at('2026-11-10T05:00:00.000Z'));
  });

  // --- The trip's driver (tripDriverId) from logistics' dispatch events ------------------------------------------------

  const { OrderWorkflowService: Workflow, tripDriverFor } = await import('../src/modules/orders/order-workflow.service');
  const { OrderLifecycleService: Lifecycle } = await import('../src/modules/orders/order-lifecycle.service');
  const { KAFKA_EVENTS } = await import('../src/common/constants/business.constants');

  await check("tripDriverFor: the event's driverId wins, null included; without the field the order keeps its driver on the same trip, none on another", () => {
    const onT1 = { deliveryTripId: 't1', tripDriverId: 'usr-d1' };
    assert.strictEqual(tripDriverFor('t1', 'usr-d2', onT1), 'usr-d2');
    assert.strictEqual(tripDriverFor('t1', null, onT1), null);
    assert.strictEqual(tripDriverFor('t1', undefined, onT1), 'usr-d1');
    assert.strictEqual(tripDriverFor('t2', undefined, onT1), null);
    assert.strictEqual(tripDriverFor('t2', undefined, { deliveryTripId: null, tripDriverId: null }), null);
  });

  await check('The dispatch events store the trip driver: assigned, released, started, stop moved and added; older producers tolerated; off the trip clears it', async () => {
    const current: any = {
      id: 'o1', orderNo: 'ORD-2026-0001', companyId: 'CTL', customerId: 'c1', status: OrderStatus.VERIFIED, deliveryTripId: null, tripNumber: null,
      vehicleReg: null, tripStopPriority: null, tripDriverId: null, releasedAt: null, paymentMode: 'CASH', invoiceNo: null, invoicedAt: null,
      grandTotal: new Prisma.Decimal(100), einvoice: null, ewayBill: null, items: [],
    };
    const audits: any[] = [];
    const tx = {
      // The order under its lock (0.2.0 step 4-2: handleTripReleased reads its invoice again in the transaction)
      $queryRaw: async () => [],
      salesOrder: { updateMany: async (a: any) => { Object.assign(current, a.data); return { count: 1 }; }, findUniqueOrThrow: async () => ({ ...current }) },
      orderAuditLog: { create: async (a: any) => { audits.push(a.data); return a.data; } },
    };
    const prisma = {
      salesOrder: { findUnique: async () => ({ ...current }), findMany: async () => [{ ...current }] },
      orderItem: { updateMany: async () => undefined },
      $transaction: async (fn: any) => fn(tx),
    };
    const workflow = new Workflow(prisma as any, new Lifecycle({ add: async () => undefined } as any), {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    const seen: Array<[string, string, string | null, string | null]> = [];
    const after = (step: string) => seen.push([step, current.status, current.deliveryTripId, current.tripDriverId]);

    await workflow.handleTripAssigned({ tripId: 't1', tripNumber: 'TRIP-1', driverId: 'usr-d1', stops: [{ orderId: 'o1', priority: 1 }] });
    after('assigned');
    current.status = OrderStatus.LOAD_CHECKED;
    await workflow.handleTripReleased({ tripId: 't1', orders: [{ orderId: 'o1', invoiceNo: 'CW-1' }] }); // an older producer: no driverId
    after('released, no field');
    await workflow.handleTripStarted({ tripId: 't1', driverId: 'usr-d2', orderIds: ['o1'] });
    after('started');
    await workflow.handleStopMoved({ orderId: 'o1', toTripId: 't2', toTripStatus: 'OUT_FOR_DELIVERY', priority: 2, driverId: 'usr-d3' });
    after('moved');
    await workflow.handleStopRemoved({ orderId: 'o1', tripId: 't2' });
    after('removed');
    await workflow.handleStopAdded({ orderId: 'o1', tripId: 't3', tripStatus: 'OUT_FOR_DELIVERY', priority: 1, driverId: 'usr-d4' });
    after('added');
    await workflow.handleStopMoved({ orderId: 'o1', toTripId: 't4', toTripStatus: 'OUT_FOR_DELIVERY', priority: 1 }); // no driverId, a new trip
    after('moved, no field');
    Object.assign(current, { status: OrderStatus.ASSIGNED_TO_VEHICLE, tripDriverId: 'usr-d5' });
    await workflow.handleTripStarted({ tripId: 't4', driverId: 42, orderIds: ['o1'] } as any); // not a driver id: as if not sent
    after('started, bad field');

    assert.deepStrictEqual(seen, [
      ['assigned', OrderStatus.LOADING, 't1', 'usr-d1'],
      ['released, no field', OrderStatus.ASSIGNED_TO_VEHICLE, 't1', 'usr-d1'],
      ['started', OrderStatus.OUT_FOR_DELIVERY, 't1', 'usr-d2'],
      ['moved', OrderStatus.OUT_FOR_DELIVERY, 't2', 'usr-d3'],
      ['removed', OrderStatus.RETURNED_TO_DEPOT, null, null],
      ['added', OrderStatus.OUT_FOR_DELIVERY, 't3', 'usr-d4'],
      ['moved, no field', OrderStatus.OUT_FOR_DELIVERY, 't4', null],
      ['started, bad field', OrderStatus.OUT_FOR_DELIVERY, 't4', 'usr-d5'],
    ]);
    assert.strictEqual(audits.find((a) => a.toStatus === OrderStatus.OUT_FOR_DELIVERY)?.actorId, 'usr-d2', 'trip_started still names its driver in the trail');
  });

  await check('trip_driver_changed moves the orders still on that trip to the new driver, never a delivered one; no driverId, no write; the consumer routes it', async () => {
    const calls: any[] = [];
    const workflow = new Workflow({ salesOrder: { updateMany: async (a: any) => { calls.push(a); return { count: 2 }; } } } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    await workflow.handleTripDriverChanged({ tripId: 't1', driverId: 'usr-d9', orderIds: ['o1', 'o2', 'o1'] });
    await workflow.handleTripDriverChanged({ tripId: 't1', driverId: null, orderIds: ['o1'] });
    await workflow.handleTripDriverChanged({ tripId: 't1', orderIds: ['o1'] });
    await workflow.handleTripDriverChanged({ tripId: 't1', driverId: 'usr-d9', orderIds: [] });
    assert.deepStrictEqual(calls, [
      { where: { id: { in: ['o1', 'o2'] }, deliveryTripId: 't1', status: { not: OrderStatus.DELIVERED } }, data: { tripDriverId: 'usr-d9' } },
      { where: { id: { in: ['o1'] }, deliveryTripId: 't1', status: { not: OrderStatus.DELIVERED } }, data: { tripDriverId: null } },
    ]);

    const { OrderEventsConsumer } = await import('../src/modules/orders/order-events.consumer');
    const routed: any[] = [];
    const consumer = new OrderEventsConsumer({} as any, {} as any, { handleTripDriverChanged: async (v: any) => { routed.push(v); } } as any);
    const value = { eventType: KAFKA_EVENTS.TRIP_DRIVER_CHANGED, tripId: 't1', driverId: 'usr-d9', orderIds: ['o1'], timestamp: '2026-11-19T05:00:00.000Z' };
    await (consumer as any).handleMessage({ topic: 'logistics-trip-events', message: { value: Buffer.from(JSON.stringify(value)), headers: { eventType: Buffer.from(KAFKA_EVENTS.TRIP_DRIVER_CHANGED) } } });
    assert.strictEqual(KAFKA_EVENTS.TRIP_DRIVER_CHANGED, 'choice.logistics.trip_driver_changed');
    assert.deepStrictEqual(routed, [value]);
  });

  await check('Every place that takes an order off its trip clears tripDriverId with deliveryTripId', async () => {
    const { readdirSync } = await import('fs');
    const dir = join(process.cwd(), 'src', 'modules', 'orders');
    let places = 0;
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      for (const m of source.matchAll(/deliveryTripId: null/g)) {
        places += 1;
        assert.match(source.slice(m.index, m.index! + 200), /tripDriverId: null/, `${file}: deliveryTripId cleared without tripDriverId`);
      }
    }
    assert.strictEqual(places, 2, 'OFF_TRUCK (cancel, revoke, credit rejected, reservation failed, stop removed or unassigned) and the price rejection');
  });

  await check('GET /orders?sortBy=deliveredAt lists delivered orders by keyset on (deliveredAt, id), no block of nulls; a delivery range takes the place of the not-null', async () => {
    const calls: any[] = [];
    const rows = [
      { ...orderRow('o3', '2026-11-09T03:00:00Z'), deliveredAt: at('2026-11-10T06:00:00.000Z') },
      { ...orderRow('o2', '2026-11-09T02:00:00Z'), deliveredAt: at('2026-11-10T05:00:00.000Z') },
      { ...orderRow('o1', '2026-11-09T01:00:00Z'), deliveredAt: at('2026-11-10T04:00:00.000Z') },
    ];
    const service = new OrdersService(orderPrisma(rows, calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const res: any = await service.listOrders('CTL', { page: 1, limit: 2, skip: 0, sortBy: 'deliveredAt', sortOrder: 'desc' } as any);
    assert.deepStrictEqual(calls[0].where, { companyId: 'CTL', deliveredAt: { not: null } });
    assert.deepStrictEqual(calls[0].orderBy, [{ deliveredAt: 'desc' }, { id: 'desc' }]);
    assert.deepStrictEqual(JSON.parse(Buffer.from(res.nextCursor, 'base64url').toString('utf8')), { v: '2026-11-10T05:00:00.000Z', i: 'o2', s: 'deliveredAt', o: 'desc' });

    const next: any[] = [];
    await new OrdersService(orderPrisma([], next) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { page: 1, limit: 2, skip: 0, cursor: res.nextCursor, sortBy: 'deliveredAt', sortOrder: 'desc' } as any);
    assert.deepStrictEqual(next.map((c) => c.where.AND[1]), [{ deliveredAt: at('2026-11-10T05:00:00.000Z'), id: { lt: 'o2' } }, { deliveredAt: { lt: at('2026-11-10T05:00:00.000Z') } }], 'two ranges, no null block');

    const ranged: any[] = [];
    await new OrdersService(orderPrisma([], ranged) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { page: 1, limit: 2, skip: 0, sortBy: 'deliveredAt', sortOrder: 'asc', deliveredFrom: '2026-11-10', deliveredTo: '2026-11-10' } as any);
    assert.deepStrictEqual(ranged[0].where.deliveredAt, { gte: at('2026-11-09T18:30:00.000Z'), lt: at('2026-11-10T18:30:00.000Z') });
    assert.deepStrictEqual(ranged[0].orderBy, [{ deliveredAt: 'asc' }, { id: 'asc' }]);

    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const { ListOrdersQueryDto } = await import('../src/modules/orders/dto/order.dto');
    assert.deepStrictEqual(await validate(plainToInstance(ListOrdersQueryDto, { sortBy: 'deliveredAt' })), []);
    assert.deepStrictEqual((await validate(plainToInstance(ListOrdersQueryDto, { sortBy: 'wantedBy' }))).map((e) => e.property), ['sortBy']);
  });

  await check('One migration: its body is what Prisma generates from the schema now (tripDriverId, the new indexes), with the hand-kept header and the two hand-made indexes', async () => {
    const { readdirSync } = await import('fs');
    const { spawnSync } = await import('child_process');
    const migrations = join(process.cwd(), 'prisma', 'migrations');
    assert.deepStrictEqual(readdirSync(migrations, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name), ['20261105000000_init']);
    const sql = readFileSync(join(migrations, '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
    const start = sql.indexOf('-- CreateExtension');
    const handKept = sql.indexOf('-- ---------------------------------------------------------------------------------------------------------------\n-- Hand-kept');
    assert.ok(start > 0 && handKept > start, 'header, generated body, hand-kept part');
    const generated = spawnSync(process.execPath, [join('node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join('prisma', 'schema.prisma'), '--script'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    });
    assert.strictEqual(generated.status, 0, generated.stderr);
    assert.strictEqual(sql.slice(start, handKept).trim(), generated.stdout.replace(/\r/g, '').trim(), 'the migration drifted from the schema');
    for (const line of [
      '"tripDriverId" UUID,',
      'CREATE INDEX "sales_orders_companyId_deliveredAt_id_idx" ON "sales_orders"("companyId", "deliveredAt" DESC, "id" DESC);',
      'CREATE INDEX "sales_orders_companyId_deliveredByDriverId_deliveredAt_id_idx" ON "sales_orders"("companyId", "deliveredByDriverId", "deliveredAt" DESC, "id" DESC);',
      'CREATE INDEX "sales_orders_companyId_tripDriverId_idx" ON "sales_orders"("companyId", "tripDriverId");',
      'CREATE INDEX "order_audit_logs_actorId_timestamp_idx" ON "order_audit_logs"("actorId", "timestamp");',
    ]) assert.ok(sql.includes(line), line);
    assert.ok(!sql.includes('"sales_orders_companyId_deliveredAt_idx"'), 'the (companyId, deliveredAt) index became (companyId, deliveredAt, id)');
    assert.ok(
      sql.includes(
        'CREATE INDEX "outbox_events_unpublished_topic_key_seq_idx" ON "outbox_events"("topic", "key", "seq") WHERE "publishedAt" IS NULL;\n' +
          'CREATE INDEX "sales_orders_companyId_invoicedAt_nulls_last_id_idx" ON "sales_orders"("companyId", "invoicedAt" DESC NULLS LAST, "id" DESC);\n',
      ),
      'the hand-kept indexes are kept',
    );
    // P9: the database runs in UTC, the hand-kept part's last statement
    assert.ok(
      sql.trimEnd().endsWith("DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC'); END $$;"),
      'the database timezone line ends the hand-kept part',
    );
  });

  // --- Trip release reads its orders and credit terms once ----------------------------------------------------------

  await check('trip_released reads every stop order in one IN query and credit terms in one ANY read', async () => {
    const { OrderWorkflowService } = await import('../src/modules/orders/order-workflow.service');
    const finds: any[] = [];
    const creditReads: string[][] = [];
    const order = (id: string, customerId: string) => ({ id, orderNo: id, customerId, companyId: 'CTL', status: OrderStatus.LOAD_CHECKED, releasedAt: null, paymentMode: 'CREDIT', invoiceNo: null, invoicedAt: null, grandTotal: new Prisma.Decimal(100), items: [] });
    const prisma = {
      salesOrder: { findMany: async (a: any) => { finds.push(a); return [order('o1', 'c1'), order('o2', 'c2')]; }, findUnique: async () => { throw new Error('no per-stop read'); } },
      $transaction: async () => undefined,
    };
    const customers = {
      creditTermsOf: async (ids: string[]) => { creditReads.push(ids); return new Map([['c1', { creditDays: 15, creditCycle: null }], ['c2', { creditDays: 30, creditCycle: null }]]); },
      getCreditSnapshot: async () => { throw new Error('no per-stop read'); },
    };
    const lifecycle = { canTransition: () => true };
    const service = new OrderWorkflowService(prisma as any, lifecycle as any, {} as any, customers as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    await service.handleTripReleased({ tripId: 't1', orders: [{ orderId: 'o1', invoiceNo: 'CW-1' }, { orderId: 'o2', invoiceNo: 'CW-2' }] });
    assert.strictEqual(finds.length, 1);
    assert.deepStrictEqual(finds[0].where, { id: { in: ['o1', 'o2'] } });
    assert.deepStrictEqual(creditReads, [['c1', 'c2']]);
  });

  // --- The demo gaps of 25 Nov 2026: freight inside the rounding, cancelled papers, expired stock at the counter ------------

  await check('a released order takes its invoice\'s figures: the parts add up to the total with the freight, and the bill is charged the same', async () => {
    const { OrderWorkflowService } = await import('../src/modules/orders/order-workflow.service');
    const N = (v: string) => new Prisma.Decimal(v);
    // 1859.70 + freight 100.40 with its GST at 18% (9.04 + 9.04, D2-52) = 1978.18, so the invoice is 1978
    const order = { id: 'o1', orderNo: 'ORD-1', customerId: 'c1', companyId: 'CTL', status: OrderStatus.LOAD_CHECKED, releasedAt: null, paymentMode: 'CREDIT', invoiceNo: null, invoicedAt: null, grandTotal: N('1860'), roundOff: N('0.30'), extraCharges: N('0'), isInterState: false, items: [] };
    let moved: any;
    const charged: any[] = [];
    const lifecycle = { canTransition: () => true, transition: async (...a: any[]) => { moved = a[6] ?? a[5]; }, publishInvoiceRates: async () => undefined, publish: async (_tx: any, _t: string, _k: string, p: any) => void charged.push(p) };
    const prisma = { salesOrder: { findMany: async () => [order] }, $transaction: async (fn: any) => fn({ $queryRaw: async () => [], salesOrder: { findUniqueOrThrow: async () => order } }) };
    const customers = { creditTermsOf: async () => new Map([['c1', { creditDays: 15, creditCycle: null }]]) };
    const service = new OrderWorkflowService(prisma as any, lifecycle as any, {} as any, customers as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    await service.handleTripReleased({ tripId: 't1', orders: [{ orderId: 'o1', invoiceNo: 'CW-1', grandTotal: 1978, extraCharges: 100.4 }] });
    assert.deepStrictEqual([moved.grandTotal, moved.extraCharges, moved.roundOff, moved.creditAmount].map(Number), [1978, 100.4, -0.18, 1978]);
    assert.strictEqual(charged[0].amount, 1978);
  });

  await check('a cancelled IRN or e-Way Bill is marked on the order\'s copy, once, and only the one it holds', async () => {
    const { OrderWorkflowService } = await import('../src/modules/orders/order-workflow.service');
    const writes: any[] = [];
    const notes: string[] = [];
    const order = { id: 'o1', orderNo: 'ORD-1', status: OrderStatus.ASSIGNED_TO_VEHICLE, invoiceNo: 'CW-1', einvoice: { irn: 'I', ackNo: '1' }, ewayBill: { ewbNo: 'E', id: 'w1' }, items: [] };
    const prisma = { salesOrder: { findUnique: async () => order, updateMany: async (a: any) => void writes.push(a.data) }, orderAuditLog: { findFirst: async ({ where }: any) => (notes.includes(where.note) ? { id: 'a' } : null) }, $transaction: async (fn: any) => fn(prisma) };
    const service = new OrderWorkflowService(prisma as any, { audit: async (...a: any[]) => void notes.push(a[5]) } as any, {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    const at = '2026-11-25T04:00:00.000Z';
    const ewb = (ewbNo: string) => service.handleEwayBillCancelled({ eventType: 'x', payload: { orderId: 'o1', docType: 'INV', docNo: 'CW-1', ewbNo, reasonCode: '1', cancelledAt: at } });
    await ewb('E');
    await ewb('E');
    await ewb('OTHER');
    await service.handleEInvoiceCancelled({ eventType: 'x', payload: { orderId: 'o1', docType: 'INV', docNo: 'CW-1', irn: 'I', reasonCode: '1', cancelledAt: at } });
    assert.deepStrictEqual(writes, [{ ewayBill: { ewbNo: 'E', id: 'w1', status: 'CANCELLED', cancelledAt: at } }, { einvoice: { irn: 'I', ackNo: '1', cancelledAt: at } }]);
    assert.strictEqual(notes.length, 3, 'every cancellation is in the trail, a redelivery once');
  });

  await check('a counter pickup whose picked batch has expired is refused before its receipt; one already invoiced finishes', async () => {
    const { CounterSalesService: Sales } = await import('../src/modules/orders/counter-sales.service');
    let live: string[] = [];
    let receipts = 0;
    const pickup = { id: 'o1', orderNo: 'ORD-1', companyId: 'CTL', customerId: 'c1', status: OrderStatus.VERIFIED, deliveryRequired: false, paymentComponents: null, tallyMasterId: null, grandTotal: new Prisma.Decimal(100), items: [] };
    const sales = new Sales(
      {} as any,
      { recordCounterReceipt: async () => { receipts += 1; throw new Error('reached the receipt'); } } as any,
      {} as any,
      { getCreditSnapshot: async () => ({ companyId: 'CTL', customerId: 'c1', creditLimit: new Prisma.Decimal(0) }) } as any,
      {} as any,
      { expiredPick: async () => [{ itemName: 'Basmati Rice', batchNumber: 'B-12', lot: 1, expiryDate: '2026-11-24' }] } as any,
      { findOrThrow: async () => pickup } as any,
      { liveDocuments: async () => live } as any,
      {} as any,
    );
    const complete = () => sales.counterComplete({ id: 'u', role: 'B' }, 'tok', 'CTL', 'o1', { components: [{ mode: 'CASH', amount: 100 }] } as any);
    await assert.rejects(complete(), (e: any) => {
      const body = e.getResponse();
      assert.deepStrictEqual([e.getStatus(), body.error, body.details.batches[0].batchNumber], [409, 'BATCH_EXPIRED', 'B-12']);
      assert.match(body.message, /ORD-1: Basmati Rice, batch B-12, expiry 24 Nov 2026/);
      return true;
    });
    assert.strictEqual(receipts, 0);
    live = ['CR-1'];
    await assert.rejects(complete(), /reached the receipt/);
  });

  // --- Stage 3: bring-in from Tally (docs/architecture/tally-bring-in-contract.md; demo bringIn.ts bringInSale) -------------

  const { TallyBringInService, voucherInstant, priceCheckNote, onAccountPayment, BRING_IN_REASONS } = await import('../src/modules/orders/tally-bring-in.service');
  const { OrderPricingService } = await import('../src/modules/orders/order-pricing.service');
  const { addDays, businessToday } = await import('../src/common/utils/date.util');

  /** A fake world: one customer, one item at 100 a unit (5% GST), 50 available at Main Godown, nothing used yet. */
  const bringInWorld = (over: { stock?: number; billRef?: string | null; docNo?: string | null; stateCode?: string } = {}) => {
    const rows: any[] = [];
    const deleted: string[] = [];
    const audits: string[] = [];
    const mints: any[] = [];
    const completes: any[] = [];
    let created = 0;
    const tx: any = {
      salesOrder: {
        create: async ({ data }: any) => {
          const row = { id: `ord-${++created}`, invoiceNo: null, ...data, items: data.items.create };
          rows.push(row);
          return row;
        },
      },
    };
    const prisma: any = {
      salesOrder: {
        findUnique: async ({ where }: any) => {
          if (where.companyId_sourceRequestId) {
            const { companyId, sourceRequestId } = where.companyId_sourceRequestId;
            return rows.find((r) => r.companyId === companyId && r.sourceRequestId === sourceRequestId) ?? null;
          }
          return null;
        },
        // invoiceNo is unique per company and financial year (0.2.0 step 5-1), so the lookup carries the book and the year's dates
        findFirst: async ({ where }: any) => {
          const inYear = (r: any) => !r.invoiceDate || (r.invoiceDate >= where.invoiceDate.gte && r.invoiceDate < where.invoiceDate.lt);
          return rows.find((r) => r.companyId === where.companyId && r.invoiceNo === where.invoiceNo && inYear(r)) ?? null;
        },
        delete: async ({ where }: any) => {
          deleted.push(where.id);
          rows.splice(rows.findIndex((r) => r.id === where.id), 1);
        },
      },
      pricingSettings: { findUnique: async () => null },
      $transaction: async (fn: any) => fn(tx),
    };
    const customer = {
      customerId: 'cust-1', code: 'C1', name: 'Hotel Sea Pearl', customerType: 'HORECA', gstin: null, stateCode: over.stateCode ?? '32', priceLevelCode: null,
      creditDays: 30, creditLimit: new Prisma.Decimal(0), currentOutstanding: new Prisma.Decimal(0), overdueAmount: new Prisma.Decimal(0), oldestOverdueDueDate: null,
      oldestOverdueRef: null, companyId: 'CTL', channel: 'INSTITUTIONAL', seriesPrefix: 'CW', ownerId: null, sisterCompany: null,
    };
    const customerReader: any = {
      getCreditSnapshot: async (id: string) => {
        if (id !== 'cust-1') throw new (require('@nestjs/common').NotFoundException)({ error: 'CUSTOMER_NOT_FOUND' });
        return customer;
      },
      customerPrices: NO_PRICES,
      billWithRef: async (_c: string, ref: string) => (ref === over.billRef ? { billRef: ref, orderId: null, opening: true } : null),
    };
    const item = { id: 'itm-oil', sku: 'OIL1', name: 'Sunflower Oil 1L', primaryUom: 'Nos', hsnCode: '1512', gstRate: new Prisma.Decimal(5), dormant: false, mrp: new Prisma.Decimal(150), uomPrecision: 0 };
    const inventory: any = {
      findCatalogItems: async (ids: string[]) => new Map(ids.filter((i) => i === item.id).map((i) => [i, item])),
      godownNames: async (_c: string, ids: string[]) => new Map(ids.filter((g) => g === 'gdn-chk').map((g) => [g, 'Main Godown'])),
      godownsIn: async (_c: string, ids: string[]) => new Set(ids.filter((g) => g === 'gdn-chk')),
      availableStock: async () => new Map([['itm-oil|gdn-chk', new Prisma.Decimal(over.stock ?? 50)]]),
      priceLevels: async () => BASE_LEVELS,
      itemPrices: async () => new Map([['itm-oil', { INSTITUTIONAL: new Prisma.Decimal(100) }]]),
      itemCosts: async () => new Map([['itm-oil', new Prisma.Decimal(70)]]),
      // No batch with stock: the cost falls back to the item's (release 0.1.0 A6)
      batchCosts: async () => [],
    };
    const settings: any = {
      getSettings: async () => ({ companyStateCode: '32', warnPct: 80, overdueGraceDays: 0, ewayThreshold: 50000 }),
      invoiceDocument: async (_c: string, docNo: string) => (docNo === over.docNo ? { orderId: 'other', docNo } : null),
    };
    const pricing = new OrderPricingService(prisma, inventory, customerReader, { lastCosts: async () => null } as any);
    const lifecycle: any = {
      nextOrderNo: async () => 'ORD-2026-0099',
      audit: async (_tx: any, _id: string, _f: any, _t: any, _a: any, note: string) => audits.push(note),
    };
    const orders: any = {
      totalsData: (t: any) => ({ ...t }),
      itemData: (l: any) => ({ itemId: l.itemId, godownId: l.godownId, requestedQty: l.requestedQty, unitPrice: l.unitPrice }),
      auditRateOverrides: async () => undefined,
    };
    const state = { mintError: null as any };
    const counterSales: any = {
      mintInvoice: async (_t: string, companyId: string, order: any, issuedAt: Date, fromTally: any) => {
        mints.push({ companyId, orderId: order.id, issuedAt, fromTally });
        if (state.mintError) throw state.mintError;
        return { documentId: 'doc-1', orderId: order.id, docType: 'INV', invoiceNo: fromTally.invoiceNo, einvoice: null, ewayBill: null, einvoiceStatus: 'NOT_APPLICABLE', ewayBillStatus: 'NOT_APPLICABLE', isSandbox: true };
      },
      complete: async (order: any, actor: any, payment: any, receipt: any, invoice: any, issuedAt: Date, cust: any, action: string, tally: any) => {
        completes.push({ order, payment, receipt, issuedAt, action, tally });
        Object.assign(order, { status: OrderStatus.COMPLETED_COUNTER, invoiceNo: invoice.invoiceNo });
        return order;
      },
    };
    const service = new TallyBringInService(prisma, customerReader, inventory, settings, lifecycle, pricing, orders, counterSales);
    return { service, rows, deleted, audits, mints, completes, state };
  };
  const today = businessToday();
  const bringInDto = (over: Record<string, unknown> = {}): any => ({
    dryRun: false,
    sourceRequestId: 'tally-bring-in:diff-1:sale',
    tallyOrigin: { masterId: 4711, voucherNo: 'CW-07000/26-27', voucherDate: today },
    customerId: 'cust-1',
    channel: 'INSTITUTIONAL',
    invoiceNo: 'CW-07000/26-27',
    lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 10, rate: 100 }],
    tallyTotal: 1050,
    ...over,
  });
  const actor = { id: 'usr-sup', role: 'SUPERVISOR' };
  const refusedWith = async (run: Promise<unknown>, reason: string, text?: RegExp) => {
    await assert.rejects(run, (e: any) => {
      const body = e.getResponse?.();
      assert.strictEqual(e.getStatus?.(), 409, JSON.stringify(body));
      assert.strictEqual(body.error, 'BRING_IN_REFUSED');
      assert.strictEqual(body.details.reason, reason);
      if (text) assert.match(body.message, text);
      return true;
    });
  };

  await check('Bring-in dates: today keeps the current time, an earlier day is 12:00 IST; wholly on account; the price check note carries no cost', () => {
    const now = new Date('2026-11-09T10:00:00.000Z');
    assert.strictEqual(voucherInstant('2026-11-09', now), now);
    assert.strictEqual(voucherInstant('2026-11-01', now).toISOString(), '2026-11-01T06:30:00.000Z');
    const pay = onAccountPayment(new Prisma.Decimal(1050));
    assert.strictEqual(pay.paymentMode, 'CREDIT');
    assert.ok(pay.paid.isZero() && pay.credit.eq(1050) && pay.components.length === 0);
    assert.match(priceCheckNote({ needsApproval: true, holdReasons: ['Oil 20% below the price'], missing: [] }), /would have held it.*not held, as the sale already happened in Tally/);
    assert.strictEqual(priceCheckNote({ needsApproval: false, holdReasons: [], missing: [] }), 'the price check passed');
  });

  await check('Bring-in dryRun checks everything and writes nothing', async () => {
    const w = bringInWorld();
    assert.deepStrictEqual(await w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ dryRun: true })), { ok: true });
    assert.strictEqual(w.rows.length, 0);
    assert.strictEqual(w.mints.length, 0);
    assert.strictEqual(w.audits.length, 0);
  });

  await check('Bring-in: a COMPLETED_COUNTER order on account with Tally\'s number, through the counter sale\'s clients, origin kept and audited', async () => {
    const w = bringInWorld();
    const res: any = await w.service.bringIn(actor, 'tok', 'CTL', bringInDto());
    assert.strictEqual(res.docNo, 'CW-07000/26-27');
    assert.strictEqual(res.docId, w.rows[0].id);
    const draft = w.rows[0];
    assert.strictEqual(draft.sourceRequestId, 'tally-bring-in:diff-1:sale');
    assert.strictEqual(draft.tallyMasterId, 4711);
    assert.strictEqual(draft.tallyVoucherNo, 'CW-07000/26-27');
    assert.strictEqual(draft.tallyBroughtInBy, 'usr-sup');
    assert.strictEqual(draft.origin, 'TALLY', 'step 4-4 (D2-40): the bring-in makes the order TALLY');
    assert.strictEqual(draft.paymentMode, 'CREDIT');
    assert.strictEqual(draft.deliveryRequired, false);
    assert.strictEqual(draft.seriesPrefix, 'CW');
    assert.ok(draft.grandTotal.eq(1050));
    assert.deepStrictEqual(w.mints[0].fromTally, { invoiceNo: 'CW-07000/26-27' });
    assert.strictEqual(w.completes[0].action, 'BROUGHT_IN_FROM_TALLY');
    assert.strictEqual(w.completes[0].receipt, null, 'no receipt: wholly on account');
    assert.ok(w.completes[0].payment.credit.eq(1050));
    assert.deepStrictEqual(w.completes[0].tally, { masterId: 4711, voucherNo: 'CW-07000/26-27' });
    assert.ok(w.audits.some((n) => /^BROUGHT_IN_FROM_TALLY: .*Tally invoice CW-07000\/26-27.*no credit hold; the price check passed/.test(n)), w.audits.join(' | '));
  });

  await check('Bring-in: a rate the price rules would hold is not held (the sale happened in Tally), but the price check is audited', async () => {
    const w = bringInWorld();
    const res: any = await w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 10, rate: 80 }], tallyTotal: 840 }));
    assert.strictEqual(res.docNo, 'CW-07000/26-27');
    assert.ok(w.audits.some((n) => /would have held it for the supervisor/.test(n)), w.audits.join(' | '));
  });

  await check('Bring-in refusals: 409 BRING_IN_REFUSED in the demo\'s words, nothing written', async () => {
    const used = bringInWorld();
    used.rows.push({ id: 'ord-old', orderNo: 'ORD-2026-0007', invoiceNo: 'CW-07000/26-27', companyId: 'CTL' });
    await refusedWith(used.service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.NUMBER_USED, /already has invoice CW-07000\/26-27 \(ORD-2026-0007\)\. Two documents cannot share a number/);
    // invoiceNo is unique per book (release 0.1.0): the same number in the other book does not count as used
    const otherBook = bringInWorld();
    otherBook.rows.push({ id: 'ord-fs', orderNo: 'ORD-2026-0007', invoiceNo: 'CW-07000/26-27', companyId: 'FS' });
    const fine: any = await otherBook.service.bringIn(actor, 'tok', 'CTL', bringInDto());
    assert.strictEqual(fine.docNo, 'CW-07000/26-27', "an FS order's number does not block CTL");
    // 0.2.0 step 5-1: and per financial year: an order of a year before with the same number does not count as used
    const lastYear = bringInWorld();
    const yearBefore = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) >= 4 ? 1 : 2);
    lastYear.rows.push({ id: 'ord-ly', orderNo: 'ORD-2025-0007', invoiceNo: 'CW-07000/26-27', companyId: 'CTL', invoiceDate: new Date(`${yearBefore}-06-02T00:00:00.000Z`) });
    const again: any = await lastYear.service.bringIn(actor, 'tok', 'CTL', bringInDto());
    assert.strictEqual(again.docNo, 'CW-07000/26-27', "last year's order with the number does not block this year's");
    await refusedWith(bringInWorld({ docNo: 'CW-07000/26-27' }).service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.NUMBER_USED);
    await refusedWith(bringInWorld({ billRef: 'CW-07000/26-27' }).service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.NUMBER_USED, /opening bill/);
    const w = bringInWorld();
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ customerId: 'cust-x' })), BRING_IN_REASONS.UNKNOWN_PARTY, /is not a customer in the app\. Add the customer first/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-x', godownId: 'gdn-chk', qty: 1, rate: 100 }] })), BRING_IN_REASONS.UNKNOWN_ITEM, /is not a product in the app/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 0, rate: 100 }] })), BRING_IN_REASONS.NO_QUANTITY, /this line of the Tally sale has no quantity/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 3, rate: 33.33333 }] })), BRING_IN_REASONS.RATE_NOT_HELD, /is not quantity × a rate the app can hold/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 10, rate: 100, value: 1001 }] })), BRING_IN_REASONS.RATE_NOT_HELD);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ tallyTotal: 1049 })), BRING_IN_REASONS.TOTAL_DIFFERS, /The app's arithmetic gives .* Tally says .*the tax or round-off was changed there/);
    await refusedWith(bringInWorld({ stock: 4 }).service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.STOCK_SHORT, /Tally has 10 Nos, but only 4 Nos is available at Main Godown\. Sort the stock out first/);
    // No state on the customer: refused, never billed as intra-state on the company's own state (0.2.0 D2-48)
    await refusedWith(bringInWorld({ stateCode: '' }).service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.CUSTOMER_STATE_MISSING, /Hotel Sea Pearl has no state on the customer master.*nothing was created/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ tallyOrigin: { masterId: 1, voucherNo: null, voucherDate: '2999-01-01' } })), BRING_IN_REASONS.FUTURE_DATE);
    assert.strictEqual(w.rows.length, 0);
    assert.strictEqual(w.mints.length, 0);
  });

  await check('Bring-in compares Tally\'s value as tally-sync now sends it: 100 for 3 Nos is not 3 × 33.33, 1000 for 10 × 100 is', async () => {
    const w = bringInWorld();
    // tally-sync sends rate = round2(|amount| / qty) and value = round2(|amount|) on every sale line (demo bringInSale)
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 3, rate: 33.33, value: 100 }] })), BRING_IN_REASONS.RATE_NOT_HELD, /Tally's value .*100\.00 is not quantity × a rate the app can hold/);
    assert.deepStrictEqual(await w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ dryRun: true, lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 10, rate: 100, value: 1000 }] })), { ok: true });
    // A rate has up to 4 decimals: 100 for 3 Nos is 3 × 33.3333, and 105 with the GST
    assert.deepStrictEqual(await w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ dryRun: true, tallyTotal: 105, lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 3, rate: 33.3333, value: 100 }] })), { ok: true });
    assert.strictEqual(w.rows.length, 0);
  });

  await check('Keyset indexes: order list by invoicedAt has a NULLS LAST index; the counter receipts list and its own indexes are gone (0.2.0 step 5-14)', () => {
    // The one migration (18 Nov 2026): the hand-kept keyset index is at the end of init
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    assert.match(sql, /CREATE INDEX "sales_orders_companyId_invoicedAt_nulls_last_id_idx" ON "sales_orders"\("companyId", "invoicedAt" DESC NULLS LAST, "id" DESC\);/);
    assert.doesNotMatch(sql, /DROP INDEX/);
    // GET /orders/receipts was removed (API-CLEANUP section 2): nothing reads by receipt any more, so neither do its indexes
    assert.doesNotMatch(sql, /sales_orders_receipts_|sales_orders_receipt_no_trgm/);
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8');
    const sales = /CREATE OR REPLACE VIEW v_tally_sales AS([\s\S]*?);/.exec(views)![1];
    // due_date (release 0.1.0) is appended after tally_brought_in_by: checked with the S2 due dates below
    assert.match(sales, /o\."tallyMasterId"\s+AS tally_master_id,\s+--[^\n]*\n\s+o\."tallyBroughtInBy"\s+AS tally_brought_in_by,/);
  });

  await check('Bring-in is idempotent on sourceRequestId: a repeat returns the first result; a draft left by a timeout is finished', async () => {
    const w = bringInWorld();
    const first: any = await w.service.bringIn(actor, 'tok', 'CTL', bringInDto());
    const again: any = await w.service.bringIn(actor, 'tok', 'CTL', bringInDto());
    assert.deepStrictEqual(again, first);
    assert.strictEqual(w.rows.length, 1);
    assert.strictEqual(w.mints.length, 1);
    const dry: any = await w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ dryRun: true }));
    assert.strictEqual(dry.ok, true);

    // Compliance timed out: the draft stays; the same step finishes it without a second order
    const t = bringInWorld();
    const { ServiceUnavailableException, ConflictException } = require('@nestjs/common');
    t.state.mintError = new ServiceUnavailableException({ error: 'DOWNSTREAM_UNAVAILABLE' });
    await assert.rejects(t.service.bringIn(actor, 'tok', 'CTL', bringInDto()), (e: any) => e.getStatus() === 503);
    assert.strictEqual(t.rows.length, 1);
    assert.strictEqual(t.deleted.length, 0);
    assert.deepStrictEqual(await t.service.bringIn(actor, 'tok', 'CTL', bringInDto({ dryRun: true })), { ok: true, docId: t.rows[0].id });
    t.state.mintError = null;
    const resumed: any = await t.service.bringIn(actor, 'tok', 'CTL', bringInDto());
    assert.strictEqual(resumed.docNo, 'CW-07000/26-27');
    assert.strictEqual(t.rows.length, 1);
    assert.strictEqual(t.mints[1].issuedAt, t.mints[0].issuedAt, 'the same document date on every attempt');

    // Compliance refused for good: nothing remains, as a refused counter receipt leaves nothing
    const r = bringInWorld();
    r.state.mintError = new ConflictException({ error: 'BRING_IN_REFUSED', message: 'The app already has invoice CW-07000/26-27.', details: { reason: 'NUMBER_USED' } });
    await assert.rejects(r.service.bringIn(actor, 'tok', 'CTL', bringInDto()), (e: any) => e.getStatus() === 409);
    assert.strictEqual(r.rows.length, 0);
    assert.strictEqual(r.deleted.length, 1);
  });

  await check('A brought-in draft is finished only by the bring-in: counter-complete refuses it', async () => {
    const { CounterSalesService } = await import('../src/modules/orders/counter-sales.service');
    const orders: any = { findOrThrow: async () => ({ id: 'ord-1', orderNo: 'ORD-2026-0099', status: OrderStatus.DRAFT, deliveryRequired: false, paymentComponents: null, tallyMasterId: 4711, origin: 'TALLY' }) };
    const service = new CounterSalesService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, orders, {} as any, {} as any);
    await assert.rejects(service.counterComplete(actor, 'tok', 'CTL', 'ord-1', { components: [], creditAmount: 0 } as any), (e: any) => e.getResponse().error === 'BROUGHT_IN_FROM_TALLY');
  });

  await check('step 4-4 (D2-40): the completion\'s events say fromTally from the order\'s origin (TALLY), never for one made in the app; the order API shows origin, tallyOrigin only on TALLY', async () => {
    const { CounterSalesService } = await import('../src/modules/orders/counter-sales.service');
    const { toOrderView: view, toOrderSummary: summary } = await import('../src/modules/orders/order-view.mapper');
    const run = async (over: Record<string, unknown>, tally?: { masterId: number; voucherNo: string | null }) => {
      const published: { type: string; payload: any }[] = [];
      const stored: any[] = [];
      const order: any = {
        id: 'ord-44', orderNo: 'ORD-2026-0440', companyId: 'CTL', customerId: 'cust-1', customerName: 'Hotel Sea Pearl', status: OrderStatus.DRAFT, invoiceNo: null, receiptNo: null,
        grandTotal: new Prisma.Decimal(1050), creditAmount: new Prisma.Decimal(1050), billingOwnerId: 'usr-sup', items: [], origin: 'CHOICE_ERP', tallyMasterId: null, tallyVoucherNo: null, ...over,
      };
      const tx: any = { salesOrder: { findUniqueOrThrow: async ({ select }: any) => (select ? { invoicedAt: null, invoiceDate: null } : order) } };
      const lifecycle: any = {
        transition: async (_tx: any, o: any, next: string, _a: any, _note: string, data: any) => {
          stored.push(data);
          Object.assign(o, { status: next, ...data });
        },
        audit: async () => undefined,
        publish: async (_tx: any, type: string, _key: string, payload: any) => published.push({ type, payload }),
        publishInvoiceRates: async () => undefined,
      };
      const sales = new CounterSalesService({ $transaction: async (fn: any) => fn(tx) } as any, {} as any, {} as any, {} as any, lifecycle, {} as any, {} as any, {} as any, {} as any);
      const invoice: any = { invoiceNo: 'CW-07044/26-27', einvoice: null, ewayBill: null };
      const customer: any = { creditDays: 30, creditCycle: null };
      await sales.complete(order, actor, onAccountPayment(new Prisma.Decimal(1050)), null, invoice, new Date(), customer, tally ? 'BROUGHT_IN_FROM_TALLY' : 'COUNTER_SALE', tally);
      return { published, stored, order };
    };
    const brought = await run({ origin: 'TALLY', tallyMasterId: 4711, tallyVoucherNo: 'CW-07044/26-27' }, { masterId: 4711, voucherNo: 'CW-07044/26-27' });
    assert.deepStrictEqual(brought.published.map((p) => [p.payload.fromTally, p.payload.tallyMasterId]), [[true, 4711], [true, 4711]]);
    assert.ok(brought.stored[0].tallyBroughtInAt instanceof Date, 'tallyBroughtInAt stamped');
    const made = await run({});
    assert.deepStrictEqual(made.published.map((p) => ['fromTally' in p.payload, 'tallyMasterId' in p.payload]), [[false, false], [false, false]]);
    assert.strictEqual('tallyBroughtInAt' in made.stored[0], false);

    // The API: origin on the detail and the list; the tallyOrigin block from origin
    const row = (over: Record<string, unknown>): any => ({
      id: 'ord-v', companyId: 'CTL', orderNo: 'ORD-2026-0441', status: OrderStatus.COMPLETED_COUNTER, subtotal: new Prisma.Decimal(0), cgstAmount: new Prisma.Decimal(0), sgstAmount: new Prisma.Decimal(0),
      igstAmount: new Prisma.Decimal(0), extraCharges: new Prisma.Decimal(0), discountAmount: new Prisma.Decimal(0), roundOff: new Prisma.Decimal(0), grandTotal: new Prisma.Decimal(0),
      amountReceived: new Prisma.Decimal(0), creditAmount: new Prisma.Decimal(0), creditAllowanceAmount: new Prisma.Decimal(0), creditReasons: [], discrepancyReasons: [], priceHoldReasons: [],
      deliveryRequired: false, paymentMode: 'CREDIT', items: [], createdAt: new Date(), updatedAt: new Date(), tallyMasterId: null, tallyVoucherNo: null, tallyBroughtInAt: null, tallyBroughtInBy: null,
      origin: 'CHOICE_ERP', ...over,
    });
    const app = row({});
    assert.deepStrictEqual([(view(app) as any).origin, (view(app) as any).tallyOrigin, (summary(app) as any).origin], ['CHOICE_ERP', null, 'CHOICE_ERP']);
    const fromTally = row({ origin: 'TALLY', tallyMasterId: 4711, tallyVoucherNo: 'CW-07044/26-27', tallyBroughtInBy: 'usr-sup' });
    assert.deepStrictEqual([(view(fromTally) as any).origin, (summary(fromTally) as any).origin], ['TALLY', 'TALLY']);
    assert.deepStrictEqual((view(fromTally) as any).tallyOrigin, { masterId: 4711, voucherNo: 'CW-07044/26-27', broughtInAt: null, broughtInBy: 'usr-sup' });
  });

  await check('The compliance call for a brought-in sale carries fromTally and Tally\'s number; an ordinary one does not', async () => {
    const { ComplianceClient } = await import('../src/infrastructure/clients/compliance.client');
    const bodies: any[] = [];
    const realFetch = globalThis.fetch;
    (globalThis as any).fetch = async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ success: true, data: { invoiceNo: 'CW-07000/26-27' } }) };
    };
    try {
      const client = new ComplianceClient({ get: (_k: string, d: string) => d } as any);
      await client.generateInvoice('tok', 'CTL', { orderId: 'o1', issuedAt: '2026-11-09T06:30:00.000Z', fromTally: { invoiceNo: 'CW-07000/26-27' } });
      await client.generateInvoice('tok', 'CTL', { orderId: 'o2', issuedAt: '2026-11-09T06:30:00.000Z' });
    } finally {
      (globalThis as any).fetch = realFetch;
    }
    assert.deepStrictEqual(bodies[0], { orderId: 'o1', docType: 'INV', issuedAt: '2026-11-09T06:30:00.000Z', fromTally: true, invoiceNo: 'CW-07000/26-27' });
    assert.deepStrictEqual(bodies[1], { orderId: 'o2', docType: 'INV', issuedAt: '2026-11-09T06:30:00.000Z' });
  });

  await check('Forcing the billing duty to move needs staff:handover_force or the wildcard; admin:roles:manage no longer stands in', () => {
    assert.strictEqual(PERMISSIONS.HANDOVER_FORCE, 'staff:handover_force');
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, OrdersController.prototype.moveBillingOwner), [PERMISSIONS.STAFF_HANDOVER, PERMISSIONS.HANDOVER_FORCE]);
    // The controller hands the workflow canForce = holdsAnyPermission(permissions, [HANDOVER_FORCE])
    const canForce = (permissions: string[]) => holdsAnyPermission(permissions, [PERMISSIONS.HANDOVER_FORCE]);
    assert.strictEqual(canForce(['*']), true);
    assert.strictEqual(canForce(['*.*']), true);
    assert.strictEqual(canForce([PERMISSIONS.STAFF_HANDOVER, 'staff:handover_force']), true);
    assert.strictEqual(canForce([PERMISSIONS.STAFF_HANDOVER, 'admin:roles:manage']), false);
    assert.strictEqual(canForce([PERMISSIONS.STAFF_HANDOVER]), false);
    const source = readFileSync(join(process.cwd(), 'src', 'modules', 'orders', 'orders.controller.ts'), 'utf8');
    assert.match(source, /moveBillingOwner\(actorOf\(user\), companyId, id, dto, holdsAnyPermission\(user\.permissions, \[PERMISSIONS\.HANDOVER_FORCE\]\)\)/);
  });

  // Issue 28: the version is the released image's, never a fixed 0.0.1
  await check('The service reports its released version: APP_VERSION from the image, dev from source; Swagger, Dockerfile and the publish workflow agree', () => {
    const constantPath = require.resolve('../src/common/constants/service.constant');
    const versionWith = (value: string | undefined) => {
      const before = process.env.APP_VERSION;
      if (value === undefined) delete process.env.APP_VERSION;
      else process.env.APP_VERSION = value;
      delete require.cache[constantPath];
      try {
        return require(constantPath).SERVICE_METADATA.version;
      } finally {
        if (before === undefined) delete process.env.APP_VERSION;
        else process.env.APP_VERSION = before;
        delete require.cache[constantPath];
      }
    };
    assert.strictEqual(versionWith(' 0.0.3 '), '0.0.3');
    assert.strictEqual(versionWith(''), 'dev');
    assert.strictEqual(versionWith(undefined), 'dev');
    const main = readFileSync(join(process.cwd(), 'src', 'main.ts'), 'utf8');
    assert.match(main, /\.setVersion\(SERVICE_METADATA\.version\)/);
    assert.doesNotMatch(main, /setVersion\('/);
    const docker = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8');
    assert.match(docker, /USER node\r?\n(#[^\n]*\n)?ARG APP_VERSION=dev\r?\nENV APP_VERSION=\$\{APP_VERSION\}/);
    const workflow = readFileSync(join(process.cwd(), '.github', 'workflows', 'publish-image.yml'), 'utf8');
    assert.match(workflow, /build-args: \|\r?\n\s+APP_VERSION=\$\{\{ steps\.meta\.outputs\.version \}\}/);
    const health = readFileSync(join(process.cwd(), 'src', 'modules', 'health', 'health.controller.ts'), 'utf8');
    assert.doesNotMatch(health, /SERVICE_METADATA\.version/, 'the status and health routes never show the version');
  });

  // Every GST rate the business uses (the owner, 18 Nov 2026; 3% added 2 Dec 2026, D2-52), worked out by hand on one ₹10.10 line: half each as CGST and
  // SGST within the state, the whole as IGST across states, each rounded half up to the paisa
  await check('every GST rate, 0, 3, 5, 12, 18, 28 and 40%, splits into CGST and SGST or IGST to the paisa', () => {
    assert.deepStrictEqual(GST_RATES, [0, 3, 5, 12, 18, 28, 40]);
    const expected: Record<number, { half: string; igst: string }> = {
      0: { half: '0.00', igst: '0.00' },
      3: { half: '0.15', igst: '0.30' },
      5: { half: '0.25', igst: '0.51' },
      12: { half: '0.61', igst: '1.21' },
      18: { half: '0.91', igst: '1.82' },
      28: { half: '1.41', igst: '2.83' },
      40: { half: '2.02', igst: '4.04' },
    };
    for (const rate of GST_RATES) {
      const within = lineAmounts(1, '10.10', rate, false);
      assert.deepStrictEqual([within.taxableAmount.toFixed(2), within.cgstAmount.toFixed(2), within.sgstAmount.toFixed(2), within.igstAmount.toFixed(2)], ['10.10', expected[rate].half, expected[rate].half, '0.00'], `${rate}% within the state`);
      assert.strictEqual(within.lineTotal.toFixed(2), new Prisma.Decimal('10.10').plus(expected[rate].half).plus(expected[rate].half).toFixed(2));
      const across = lineAmounts(1, '10.10', rate, true);
      assert.deepStrictEqual([across.cgstAmount.toFixed(2), across.sgstAmount.toFixed(2), across.igstAmount.toFixed(2)], ['0.00', '0.00', expected[rate].igst], `${rate}% across states`);
    }
    // One order with a line at each rate adds up line by line
    const totals = orderTotals(GST_RATES.map((rate) => lineAmounts(1, '10.10', rate, false)), 0, 0, false);
    const tax = Object.values(expected).reduce((s, e) => s.plus(e.half).plus(e.half), new Prisma.Decimal(0));
    assert.strictEqual(totals.cgstAmount.plus(totals.sgstAmount).toFixed(2), tax.toFixed(2));
  });

  // --- S2 (release 0.1.0): due dates by credit terms, computed once at invoicing; deactivated customers (M3) ----------------
  // choice-doc plans/0.1.0/S2-BUILD-CONTRACT.md sections 1 and 3; S2-CREDIT.md 3.2 and 3.3; D-C1 (the base is the invoice date).
  // Run under TZ=UTC and TZ=America/Los_Angeles as well: the server's time zone must never move a day.

  const { dueDateFor, invoiceDueDate } = await import('../src/common/utils/due-date.util');
  const { createHash } = await import('crypto');
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  await check(`dueDateFor gives every due date of the golden file shared with customer-receivables (server time zone ${timeZone})`, () => {
    const golden = readFileSync(join(process.cwd(), 'test', 'fixtures', 'due-dates.golden.json'), 'utf8');
    // Byte-identical in the two repositories (SHA-256 starts c213ff2b13bf); carriage returns from a Windows checkout aside
    assert.ok(createHash('sha256').update(golden.replace(/\r/g, '')).digest('hex').startsWith('c213ff2b13bf'), 'the golden file is not the shared one');
    const { cases } = JSON.parse(golden) as { cases: Array<{ name: string; creditDays: number; creditCycle: any; billDate: string; dueDate: string }> };
    assert.deepStrictEqual([...new Set(cases.map((c) => c.creditCycle?.kind ?? 'DAYS'))].sort(), ['CUSTOM', 'DAYS', 'HALF_MONTHLY', 'MONTHLY', 'WEEKLY'], 'every kind');
    const wrong = cases
      .map((c) => ({ c, got: dueDateFor(c.creditDays, c.creditCycle, c.billDate) }))
      .filter(({ c, got }) => got !== c.dueDate)
      .map(({ c, got }) => `${c.name}: ${got}, expected ${c.dueDate}`);
    assert.deepStrictEqual(wrong, [], `${cases.length - wrong.length} of ${cases.length} cases`);
  });

  await check('invoiceDueDate runs from the Indian business date of the invoice, else of the release or completion, and stores a plain date', () => {
    const days21 = { creditDays: 21, creditCycle: null };
    // 00:30 IST on 22 Nov 2026 is still 21 Nov in UTC: the Indian date counts, and invoicedAt wins over the fallback
    assert.deepStrictEqual(invoiceDueDate(days21, new Date('2026-11-21T19:00:00.000Z'), new Date('2026-11-25T05:00:00.000Z')), {
      dueDate: '2026-12-13',
      dbDate: new Date('2026-12-13T00:00:00.000Z'),
    });
    assert.strictEqual(invoiceDueDate(days21, null, new Date('2026-11-21T19:00:00.000Z')).dueDate, '2026-12-13', 'no invoice date yet: the release time');
    assert.strictEqual(invoiceDueDate(days21, undefined, new Date('2026-11-21T18:29:59.999Z')).dueDate, '2026-12-12', '23:59 IST on 21 Nov');
    // 00:00 IST on 1 Feb 2027: due the 31st of the next month, March
    assert.strictEqual(invoiceDueDate({ creditDays: 0, creditCycle: { kind: 'MONTHLY', payDay: 31 } }, new Date('2027-01-31T18:30:00.000Z'), new Date()).dueDate, '2027-03-31');
  });

  await check('One place computes a due date: invoiceDueDate at the trip release and the counter completion (the Tally bring-in completes through the latter)', async () => {
    const { readdirSync } = await import('fs');
    const dir = join(process.cwd(), 'src', 'modules', 'orders');
    const uses: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      uses.push(...[...source.matchAll(/invoiceDueDate\(/g)].map(() => file));
      assert.doesNotMatch(source, /creditDays\s*\*|86_400_000|creditDaysOf/, `${file}: a due date worked out by hand`);
    }
    assert.deepStrictEqual(uses.sort(), ['counter-sales.service.ts', 'order-workflow.service.ts']);
    assert.match(readFileSync(join(dir, 'tally-bring-in.service.ts'), 'utf8'), /this\.counterSales\.complete\(/);
  });

  await check("Trip release: a credit order is due by its customer's cycle from the invoice date (monthly, weekly), stored, and sent in charged_to_account with orderNo", async () => {
    // A minted invoice has both: the moment and its business date (P9), as document_minted stored them
    const order = (id: string, customerId: string, paymentMode: string, invoiceNo: string | null, invoicedAt: string | null, invoiceDate: string | null = null) => ({
      id, orderNo: `ORD-2026-0${id.slice(1)}`, customerId, companyId: 'CTL', status: OrderStatus.LOAD_CHECKED, releasedAt: null, paymentMode,
      invoiceNo, invoicedAt: invoicedAt ? new Date(invoicedAt) : null, invoiceDate: invoiceDate ? new Date(`${invoiceDate}T00:00:00.000Z`) : null,
      grandTotal: new Prisma.Decimal(100), tripStopPriority: 1, items: [],
    });
    const rows = [
      order('o101', 'c-monthly', 'CREDIT', null, null),
      // Minted earlier through POST /orders/:id/mint-invoice, at 00:30 IST on Sunday 22 Nov 2026: that is its invoice date
      order('o102', 'c-weekly', 'CREDIT', 'CW-00102/26-27', '2026-11-21T19:00:00.000Z', '2026-11-22'),
      order('o103', 'c-cash', 'CASH', null, null),
    ];
    const updates = new Map<string, any>();
    const events: any[] = [];
    const tx = {
      $queryRaw: async () => [],
      salesOrder: { updateMany: async (a: any) => { updates.set(a.where.id, a.data); return { count: 1 }; }, findUniqueOrThrow: async (a: any) => ({ ...rows.find((r) => r.id === a.where.id)! }) },
      orderAuditLog: { create: async (a: any) => a.data },
    };
    const prisma = { salesOrder: { findMany: async () => rows.map((r) => ({ ...r })) }, $transaction: async (fn: any) => fn(tx) };
    const termsRead: string[][] = [];
    const customers = {
      creditTermsOf: async (ids: string[]) => {
        termsRead.push(ids);
        return new Map<string, any>([
          ['c-monthly', { creditDays: 30, creditCycle: { kind: 'MONTHLY', payDay: 5 } }],
          ['c-weekly', { creditDays: 30, creditCycle: { kind: 'WEEKLY', periodEndDay: 6, payDay: 1 } }],
        ]);
      },
    };
    const workflow = new Workflow(prisma as any, new Lifecycle({ add: async (_tx: any, m: any) => { events.push(m); } } as any), {} as any, customers as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    await workflow.handleTripReleased({
      tripId: 't1',
      tripNumber: 'TRIP-1',
      releasedAt: '2026-11-30T19:00:00.000Z', // 00:30 IST on Tuesday 1 Dec 2026
      orders: [
        { orderId: 'o101', invoiceNo: 'CW-00101/26-27', grandTotal: 1050 },
        { orderId: 'o102', invoiceNo: 'CW-00102/26-27', grandTotal: 500 },
        { orderId: 'o103', invoiceNo: 'CW-00103/26-27', grandTotal: 200 },
      ],
    });
    assert.deepStrictEqual(termsRead, [['c-monthly', 'c-weekly']], 'one read, only the customers charged now');
    // Monthly, due the 5th: invoiced 1 Dec in India (30 Nov in UTC would give 5 Dec), so 5 Jan 2027
    assert.deepStrictEqual(updates.get('o101').dueDate, new Date('2027-01-05T00:00:00.000Z'));
    // Weekly to Saturday, due Monday: invoiced Sunday 22 Nov, so Monday 30 Nov (from the release, 1 Dec, it would be 7 Dec)
    assert.deepStrictEqual(updates.get('o102').dueDate, new Date('2026-11-30T00:00:00.000Z'));
    assert.ok(!('dueDate' in updates.get('o103')), 'a cash stop has no due date');
    const charged = events.filter((e) => e.headers.eventType === KAFKA_EVENTS.ORDER_CHARGED_TO_ACCOUNT).map((e) => e.value);
    assert.deepStrictEqual(
      charged.map((v) => [v.orderId, v.orderNo, v.invoiceNo, v.amount, v.dueDate]),
      [
        ['o101', 'ORD-2026-0101', 'CW-00101/26-27', 1050, '2027-01-05'],
        ['o102', 'ORD-2026-0102', 'CW-00102/26-27', 500, '2026-11-30'],
      ],
    );
    assert.deepStrictEqual(Object.keys(charged[0]).sort(), ['amount', 'billedAt', 'companyId', 'customerId', 'dueDate', 'eventType', 'invoiceDate', 'invoiceNo', 'orderId', 'orderNo', 'timestamp', 'tripId']);
    // The bill date is the invoice date (D-C1): the release time for a new invoice, the minted time for one numbered earlier
    assert.deepStrictEqual(charged.map((v) => v.billedAt), ['2026-11-30T19:00:00.000Z', '2026-11-21T19:00:00.000Z']);
    // P9: and its business date, stored once with invoicedAt and sent as the bill's date: 1 Dec in India for the release at
    // 19:00 UTC on 30 Nov; the stored 22 Nov for the invoice minted earlier
    assert.deepStrictEqual(charged.map((v) => v.invoiceDate), ['2026-12-01', '2026-11-22']);
    assert.deepStrictEqual(updates.get('o101').invoiceDate, new Date('2026-12-01T00:00:00.000Z'));
    assert.deepStrictEqual(updates.get('o102').invoiceDate, new Date('2026-11-22T00:00:00.000Z'));
    assert.deepStrictEqual(updates.get('o103').invoiceDate, new Date('2026-12-01T00:00:00.000Z'), 'a cash stop has its invoice date too');
  });

  await check('document_minted (P9): the order keeps the invoice moment and its business date as compliance numbered them; a redelivery writes nothing', async () => {
    let stored: any = { id: 'o201', orderNo: 'ORD-2026-0201', status: OrderStatus.VERIFIED, invoiceNo: null, invoicedAt: null, invoiceDate: null, einvoice: null, ewayBill: null, items: [] };
    const writes: any[] = [];
    const tx = {
      $queryRaw: async () => [],
      salesOrder: { updateMany: async (a: any) => { writes.push(a.data); stored = { ...stored, ...a.data }; return { count: 1 }; }, findUniqueOrThrow: async () => ({ ...stored }) },
      orderAuditLog: { create: async (a: any) => a.data },
    };
    const prisma = { salesOrder: { findUnique: async () => ({ ...stored }) }, $transaction: async (fn: any) => fn(tx) };
    const workflow = new Workflow(prisma as any, new Lifecycle({ add: async () => undefined } as any), {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    const minted = (payload: any) => workflow.handleDocumentMinted({ eventType: 'DOCUMENT_MINTED', payload: { orderId: 'o201', docType: 'INV', docNo: 'CW-00201/26-27', irn: null, ackNo: null, ewbNo: null, einvoiceStatus: 'NOT_REQUIRED', ewayBillStatus: 'NOT_REQUIRED', isSandbox: true, ...payload } });
    // Numbered at 00:30 IST on Sunday 22 Nov 2026 (19:00 UTC on Saturday 21 Nov): the business date is the 22nd
    await minted({ invoicedAt: '2026-11-21T19:00:00.000Z', invoiceDate: '2026-11-22' });
    assert.strictEqual(writes.length, 1);
    assert.deepStrictEqual([writes[0].invoiceNo, writes[0].invoicedAt, writes[0].invoiceDate], ['CW-00201/26-27', new Date('2026-11-21T19:00:00.000Z'), new Date('2026-11-22T00:00:00.000Z')]);
    await minted({ invoicedAt: '2026-11-21T19:00:00.000Z', invoiceDate: '2026-11-22' });
    assert.strictEqual(writes.length, 1, 'the same document again changes nothing');
    // An IRN obtained later by the retry worker: written, and the dates stay what they were
    await minted({ invoicedAt: '2026-11-21T19:00:00.000Z', invoiceDate: '2026-11-22', irn: 'irn-1', ackNo: 'ack-1', einvoiceStatus: 'GENERATED' });
    assert.strictEqual(writes.length, 2);
    assert.deepStrictEqual([writes[1].invoiceDate, writes[1].einvoice.irn], [new Date('2026-11-22T00:00:00.000Z'), 'irn-1']);
    // A date that is not a calendar date is refused, as a route refuses it
    await assert.rejects(minted({ invoicedAt: '2026-11-21T19:00:00.000Z', invoiceDate: '2026-11-31' }), (e: any) => e.getResponse().error === 'INVALID_DATE');
  });

  await check('Counter completion: the part on account is due by the cycle from the invoice date; counter_completed carries dueDate, null when paid in full', async () => {
    const { CounterSalesService } = await import('../src/modules/orders/counter-sales.service');
    const D = (n: number) => new Prisma.Decimal(n);
    const complete = async (payment: any, issuedAt: string, storedInvoicedAt: string | null, creditCycle: any) => {
      const events: any[] = [];
      let data: any;
      const tx = {
        salesOrder: {
          findUniqueOrThrow: async (a: any) =>
            a.select
              ? { invoicedAt: storedInvoicedAt ? new Date(storedInvoicedAt) : null, invoiceDate: null }
              : { id: 'o109', orderNo: 'ORD-2026-0109', companyId: 'CTL', customerId: 'c1', invoiceNo: 'CR-00109/26-27', receiptNo: null, grandTotal: D(1000), creditAmount: payment.credit, billingOwnerId: 'usr-bil', items: [] },
          updateMany: async (a: any) => { data = a.data; return { count: 1 }; },
        },
        orderAuditLog: { create: async (a: any) => a.data },
      };
      const lifecycle = new Lifecycle({ add: async (_tx: any, m: any) => { events.push(m); } } as any);
      const service = new CounterSalesService({ $transaction: async (fn: any) => fn(tx) } as any, {} as any, {} as any, {} as any, lifecycle, {} as any, {} as any, {} as any, {} as any);
      const customer: any = { customerId: 'c1', name: 'Hotel Sea Pearl', creditDays: 30, creditCycle, active: true };
      const invoice: any = { invoiceNo: 'CR-00109/26-27', einvoice: null, ewayBill: null };
      await service.complete({ id: 'o109', orderNo: 'ORD-2026-0109', status: OrderStatus.VERIFIED, items: [] } as any, actor, payment, null, invoice, new Date(issuedAt), customer, 'COUNTER_COMPLETE');
      const value = (type: string) => events.find((e) => e.headers.eventType === type)?.value;
      return { data, completed: value(KAFKA_EVENTS.ORDER_COUNTER_COMPLETED), charged: value(KAFKA_EVENTS.ORDER_CHARGED_TO_ACCOUNT) };
    };

    // Monthly, due the 5th; 600 of 1000 on account; completed at 00:30 IST on 1 Dec 2026 (30 Nov in UTC would give 5 Dec)
    const part = await complete({ ...onAccountPayment(D(1000)), paid: D(400), credit: D(600), paymentMode: 'SPLIT' }, '2026-11-30T19:00:00.000Z', null, { kind: 'MONTHLY', payDay: 5 });
    assert.deepStrictEqual(part.data.dueDate, new Date('2027-01-05T00:00:00.000Z'));
    assert.strictEqual(part.completed.dueDate, '2027-01-05');
    assert.deepStrictEqual([part.charged.orderNo, part.charged.amount, part.charged.dueDate], ['ORD-2026-0109', 600, '2027-01-05']);
    assert.deepStrictEqual(Object.keys(part.completed).sort(), [
      'billingOwnerId', 'completedBy', 'creditAmount', 'customerId', 'dueDate', 'eventType', 'grandTotal', 'instant', 'invoiceDate', 'invoiceNo', 'items', 'orderId', 'orderNo', 'receiptNo', 'timestamp',
    ]);

    // Weekly to Saturday, due Monday; document_minted stamped the invoice at 00:30 IST on Sunday 22 Nov before this attempt
    // (completed on Sunday 29 Nov, which would give 7 Dec): the stored invoice date wins, so Monday 30 Nov
    const weekly = await complete(onAccountPayment(D(1000)), '2026-11-28T19:00:00.000Z', '2026-11-21T19:00:00.000Z', { kind: 'WEEKLY', periodEndDay: 6, payDay: 1 });
    assert.deepStrictEqual(weekly.data.dueDate, new Date('2026-11-30T00:00:00.000Z'));
    assert.deepStrictEqual(weekly.data.invoicedAt, new Date('2026-11-21T19:00:00.000Z'));
    // P9: the invoice's business date is stored with it, 22 Nov in India (21 Nov in UTC), and sent as the bill's date
    assert.deepStrictEqual(weekly.data.invoiceDate, new Date('2026-11-22T00:00:00.000Z'));
    assert.strictEqual(weekly.charged.invoiceDate, '2026-11-22');
    assert.strictEqual(weekly.completed.invoiceDate, '2026-11-22', 'counter_completed carries the stored invoice date too: the counter invoice e-mail reads it');
    assert.strictEqual(weekly.completed.dueDate, '2026-11-30');
    assert.strictEqual(weekly.charged.dueDate, '2026-11-30');

    // Paid in full: nothing on account, no due date stored or sent, no charge
    const cash = { components: [{ mode: 'CASH', amount: 1000, reference: null }], paid: D(1000), credit: D(0), cashComponent: D(1000), cashTendered: D(1000), change: D(0), paymentMode: 'CASH', paymentReference: null, receiptComponents: [{ mode: 'CASH', amount: 1000 }] };
    const paid = await complete(cash, '2026-11-30T19:00:00.000Z', null, { kind: 'MONTHLY', payDay: 5 });
    assert.strictEqual(paid.data.dueDate, null);
    assert.ok('dueDate' in paid.completed && paid.completed.dueDate === null, 'counter_completed says null');
    // Paid at 19:00 UTC on 30 Nov, which is 00:30 IST on 1 Dec: the invoice date is the Indian day
    assert.strictEqual(paid.completed.invoiceDate, '2026-12-01');
    assert.strictEqual(paid.charged, undefined);
  });

  await check('The customer reader takes credit_cycle and active from v_customer_credit_snapshot, and the terms of every charged customer in one ANY read', async () => {
    const { CustomerReaderService } = await import('../src/infrastructure/readers/customer-reader.service');
    const reader = new CustomerReaderService({ get: (_k: string, d?: string) => d } as any);
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let rows: any[] = [];
    (reader as any).pool = { query: async (sql: string, params: unknown[]) => { queries.push({ sql, params }); return { rows }; } };
    const base = {
      customer_id: 'c1', code: 'C1', name: 'Hotel Sea Pearl', customer_type: 'HORECA', gstin: null, state_code: '32', price_level_code: null, credit_days: 30,
      credit_limit: '50000.00', current_outstanding: '0', overdue_amount: '0', oldest_overdue_due_date: null, company_id: 'CTL', channel: 'INSTITUTIONAL', series_prefix: 'CW',
      owner_id: null, sister_company: null, oldest_overdue_ref: null,
    };
    rows = [{ ...base, credit_cycle: { kind: 'MONTHLY', payDay: 5 }, active: false, min_shelf_life_days: 30 }];
    const monthly = await reader.getCreditSnapshot('c1');
    // A7 appended min_shelf_life_days after active
    assert.match(queries[0].sql, /credit_cycle, active, min_shelf_life_days\s+FROM v_customer_credit_snapshot/);
    assert.deepStrictEqual([monthly.creditDays, monthly.creditCycle, monthly.active, monthly.minShelfLifeDays], [30, { kind: 'MONTHLY', payDay: 5 }, false, 30]);
    rows = [{ ...base, credit_cycle: null, active: true, min_shelf_life_days: 0 }];
    const days = await reader.getCreditSnapshot('c1');
    assert.deepStrictEqual([days.creditCycle, days.active, days.minShelfLifeDays], [null, true, 0], 'null is Days; 0 is no minimum');

    rows = [{ customer_id: 'c1', credit_days: 15, credit_cycle: null }, { customer_id: 'c2', credit_days: 0, credit_cycle: { kind: 'WEEKLY', periodEndDay: 6, payDay: 1 } }];
    const terms = await reader.creditTermsOf(['c1', 'c2', 'c1']);
    assert.match(queries[2].sql, /SELECT customer_id, credit_days, credit_cycle FROM v_customer_credit_snapshot WHERE customer_id = ANY\(\$1::uuid\[\]\)/);
    assert.deepStrictEqual(queries[2].params, [['c1', 'c2']]);
    assert.deepStrictEqual(terms.get('c1'), { creditDays: 15, creditCycle: null });
    assert.deepStrictEqual(terms.get('c2'), { creditDays: 0, creditCycle: { kind: 'WEEKLY', periodEndDay: 6, payDay: 1 } });
    await assert.rejects(reader.creditTermsOf(['c1', 'c3']), (e: any) => e.getResponse().error === 'CUSTOMER_NOT_FOUND');
  });

  await check("The desk's receivables come from receivables' v_receivables_summary, one row a book (0.2.0 Q4); no row is all zero", async () => {
    const { CustomerReaderService } = await import('../src/infrastructure/readers/customer-reader.service');
    const reader = new CustomerReaderService({ get: (_k: string, d?: string) => d } as any);
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    let rows: any[] = [{ receivables: '1500.50', overdue_amount: '250.00', overdue_customers: '2' }];
    (reader as any).pool = { query: async (sql: string, params: unknown[]) => { queries.push({ sql, params }); return { rows }; } };
    assert.deepStrictEqual(await reader.receivablesSummary('CTL'), { receivables: 1500.5, overdueAmount: 250, overdueCustomers: 2 });
    assert.strictEqual(queries[0].sql, 'SELECT receivables, overdue_amount, overdue_customers FROM v_receivables_summary WHERE company_id = $1');
    assert.deepStrictEqual(queries[0].params, ['CTL']);
    rows = [];
    assert.deepStrictEqual(await reader.receivablesSummary('FS'), { receivables: 0, overdueAmount: 0, overdueCustomers: 0 });
  });

  await check('A deactivated customer: a new order, a draft moved to them and a counter sale are 409 CUSTOMER_INACTIVE in plain words; orders already placed go on', async () => {
    const { CounterSalesService } = await import('../src/modules/orders/counter-sales.service');
    // c-ok is active; c-gone and c-old (the draft's own customer) were deactivated
    const customerReader = {
      getCreditSnapshot: async (id: string): Promise<any> => ({
        customerId: id, name: id === 'c-gone' ? 'Hotel Sea Pearl' : 'Cafe Marine', companyId: 'CTL', channel: 'INSTITUTIONAL', priceLevelCode: null,
        stateCode: '32', creditDays: 30, creditCycle: null, active: id === 'c-ok',
      }),
    };
    const passed = new Error('past the customer checks');
    const settings = { getSettings: async () => { throw passed; } };
    const isPassed = (e: any) => e === passed;
    const inactive = (e: any) => {
      assert.strictEqual(e.getStatus?.(), 409);
      assert.deepStrictEqual(e.getResponse(), {
        error: 'CUSTOMER_INACTIVE',
        message: 'Hotel Sea Pearl is deactivated: reactivate the customer before billing them.',
        details: { customerId: 'c-gone' },
      });
      return true;
    };
    const draft = { id: 'o1', orderNo: 'ORD-2026-0001', companyId: 'CTL', customerId: 'c-old', status: OrderStatus.DRAFT, tallyMasterId: null, items: [] };
    const orders = new OrdersService({ salesOrder: { findFirst: async () => ({ ...draft }) } } as any, customerReader as any, {} as any, {} as any, {} as any, {} as any, settings as any, {} as any);
    const form = (over: Record<string, unknown> = {}): any => ({ customerId: 'c-gone', items: [{ itemId: 'i1', godownId: 'g1', quantity: 1 }], deliveryRequired: true, submitToInventory: false, paymentMode: 'CREDIT', ...over });

    await assert.rejects(orders.createOrder(actor, 'tok', 'CTL', form()), inactive, 'a new order');
    await assert.rejects(orders.createOrder(actor, 'tok', 'CTL', form({ orderId: 'o1' })), inactive, 'a draft moved to a deactivated customer');
    await assert.rejects(orders.createOrder(actor, 'tok', 'CTL', form({ orderId: 'o1', customerId: 'c-old' })), isPassed, 'a draft kept for its own customer is already placed');
    await assert.rejects(orders.createOrder(actor, 'tok', 'CTL', form({ customerId: 'c-ok' })), isPassed, 'an active customer');

    const counter = new CounterSalesService({} as any, {} as any, {} as any, customerReader as any, {} as any, {} as any, orders, settings as any, {} as any);
    await assert.rejects(counter.counterSale(actor, 'tok', 'CTL', { order: form(), payment: { components: [], creditAmount: 0 } } as any), inactive, 'a counter sale');

    // A counter pickup placed before the deactivation is still settled at the counter
    const pickup = { id: 'o2', orderNo: 'ORD-2026-0002', companyId: 'CTL', customerId: 'c-gone', status: OrderStatus.VERIFIED, deliveryRequired: false, paymentComponents: null, tallyMasterId: null, items: [] };
    const placed = new CounterSalesService({} as any, {} as any, {} as any, customerReader as any, {} as any, {} as any, { findOrThrow: async () => pickup } as any, settings as any, {} as any);
    (placed as any).settlePayment = async () => { throw passed; };
    await assert.rejects(placed.counterComplete(actor, 'tok', 'CTL', 'o2', { components: [], creditAmount: 0 } as any), isPassed);
  });

  await check('Place of supply (0.2.0 D2-48): the customer\'s state, never the company\'s in its place; none is 409 CUSTOMER_STATE_MISSING on an order, a draft, a counter sale and a preview', async () => {
    const { CounterSalesService } = await import('../src/modules/orders/counter-sales.service');
    const { placeOfSupplyOf } = await import('../src/modules/orders/channel-policy');
    let stateCode = '';
    const customerReader = {
      getCreditSnapshot: async (id: string): Promise<any> => ({
        customerId: id, name: 'Hotel Sea Pearl', companyId: 'CTL', channel: 'INSTITUTIONAL', priceLevelCode: null, stateCode, creditDays: 30, creditCycle: null, active: true, minShelfLifeDays: 0,
      }),
      customerPrices: NO_PRICES,
    };
    const passed = new Error('past the place of supply');
    const settings = { getSettings: async () => ({ companyStateCode: '32', settingsVersion: 1 }) };
    const pricing: any = { assertLevel: async () => { throw passed; }, check: async () => { throw passed; } };
    const missing = (e: any) => {
      assert.strictEqual(e.getStatus?.(), 409, String(e));
      assert.deepStrictEqual(e.getResponse(), {
        error: 'CUSTOMER_STATE_MISSING',
        message: "Hotel Sea Pearl has no state on the customer master, so the place of supply is not known. Set the customer's state first.",
        details: { customerId: 'c1' },
      });
      return true;
    };
    const draft = { id: 'o1', orderNo: 'ORD-2026-0001', companyId: 'CTL', customerId: 'c1', status: OrderStatus.DRAFT, tallyMasterId: null, items: [] };
    const orders = new OrdersService({ salesOrder: { findFirst: async () => ({ ...draft }) } } as any, customerReader as any, {} as any, {} as any, {} as any, pricing, settings as any, {} as any);
    const form = (over: Record<string, unknown> = {}): any => ({ customerId: 'c1', items: [{ itemId: 'i1', godownId: 'g1', quantity: 1 }], deliveryRequired: true, submitToInventory: false, paymentMode: 'CREDIT', ...over });
    const counter = new CounterSalesService({} as any, {} as any, {} as any, customerReader as any, {} as any, pricing, orders, settings as any, {} as any);
    const runs = [
      () => orders.createOrder(actor, 'tok', 'CTL', form()),
      () => orders.createOrder(actor, 'tok', 'CTL', form({ orderId: 'o1' })),
      () => counter.counterSale(actor, 'tok', 'CTL', { order: form(), payment: { components: [], creditAmount: 0 } } as any),
    ];
    for (const run of runs) await assert.rejects(run, missing);
    // The preview reads the pricing level first, so it is checked with the level read passing
    const previewPricing: any = { assertLevel: async () => undefined, check: async () => { throw passed; } };
    const previewHold = new OrderPriceHoldService({} as any, {} as any, previewPricing, customerReader as any, {} as any, settings as any, {} as any);
    await assert.rejects(previewHold.preview('CTL', { customerId: 'c1', items: [] } as any, false), missing);
    // Spaces are no state either; a real state goes on past the check
    stateCode = '  ';
    await assert.rejects(orders.createOrder(actor, 'tok', 'CTL', form()), missing);
    stateCode = '29';
    for (const run of runs) await assert.rejects(run, (e: any) => e === passed);
    await assert.rejects(previewHold.preview('CTL', { customerId: 'c1', items: [] } as any, false), (e: any) => e === passed);
    assert.strictEqual(placeOfSupplyOf({ customerId: 'c1', name: 'Hotel Sea Pearl', stateCode: '29' }), '29');
  });

  await check('v_tally_sales appends due_date, then the Ship to (0.2.0 D2-52) as its last columns', () => {
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    const sales = /CREATE OR REPLACE VIEW v_tally_sales AS([\s\S]*?);/.exec(views)![1];
    const shipTo = 'o\\."shipToName"\\s+AS ship_to_name,\\s+o\\."shipToAddress"\\s+AS ship_to_address,\\s+o\\."shipToCity"\\s+AS ship_to_city,\\s+o\\."shipToPincode"\\s+AS ship_to_pincode,\\s+o\\."shipToStateCode"\\s+AS ship_to_state_code,\\s+o\\."shipToGstin"\\s+AS ship_to_gstin,\\s+o\\."thirdPartyDelivery"\\s+AS third_party_delivery';
    // then changed_at (0.2.0 piece 12, tally-sync's scan), then the core columns of every Tally voucher view, last (0.2.0 piece 13)
    const core = `'choice-erp:' \\|\\| o\\."companyId" \\|\\| ':SALES:' \\|\\| o\\.id::text AS erp_ref,\\n\\s+'SALES'::text\\s+AS voucher_kind,\\n\\s+o\\."tallyVersion"\\s+AS version,\\n\\s+o\\."invoicedAt"\\s+AS invoiced_at,\\n\\s+o\\."invoiceNo"\\s+AS tally_number`;
    assert.match(sales, new RegExp(`AS tally_brought_in_by,\\n(\\s+--[^\\n]*\\n)+\\s+o\\."dueDate"\\s+AS due_date,\\n(\\s+--[^\\n]*\\n)+\\s+${shipTo},\\n(\\s+--[^\\n]*\\n)+\\s+o\\."tallyChangedAt" AS changed_at,\\n(\\s+--[^\\n]*\\n)+\\s+${core}\\nFROM sales_orders o\\nWHERE o\\."invoicedAt" IS NOT NULL$`));
    // v_dispatch_orders (compliance's order view) appends the same after channel_key: no column moves
    const dispatch = /CREATE OR REPLACE VIEW v_dispatch_orders AS([\s\S]*?);/.exec(views)![1];
    assert.match(dispatch, new RegExp(`o\\.channel\\s+AS channel_key,\\n(\\s+--[^\\n]*\\n)+\\s+${shipTo}\\nFROM sales_orders o$`));
  });

  await check('Place of supply (0.2.0 D2-52, D8): the Ship to state, the ledger state with third party delivery or without a Ship to; missing values refused', async () => {
    const { placeOfSupplyOf, shipToData, NO_SHIP_TO, deliveryOf, shipToChanged, shipToInputOf } = await import('../src/modules/orders/channel-policy');
    const customer = { customerId: 'c1', name: 'Hotel Sea Pearl', stateCode: '32' };
    // No Ship to: the customer's state
    assert.strictEqual(placeOfSupplyOf(customer), '32');
    assert.strictEqual(placeOfSupplyOf(customer, { shipToStateCode: null, thirdPartyDelivery: false }), '32');
    // A Ship to in Karnataka, no tick: the goods' movement ends there (section 10(1)(a)), so 29 and inter-state against 32
    assert.strictEqual(placeOfSupplyOf(customer, { shipToStateCode: '29' }), '29');
    // Third party delivery ticked: the customer's ledger state (section 10(1)(b)), whatever the Ship to's
    assert.strictEqual(placeOfSupplyOf(customer, { shipToStateCode: '29', thirdPartyDelivery: true }), '32');
    assert.strictEqual(placeOfSupplyOf({ ...customer, stateCode: '33' }, { shipToStateCode: '32', thirdPartyDelivery: true }), '33');
    // Refused, never defaulted: a tick with no Ship to, a state the GST list does not have, a customer with no state
    assert.throws(() => placeOfSupplyOf(customer, { thirdPartyDelivery: true }), (e: any) => e.getResponse().error === 'SHIP_TO_INVALID');
    assert.throws(() => placeOfSupplyOf(customer, { shipToStateCode: '99' }), (e: any) => e.getResponse().error === 'SHIP_TO_INVALID');
    assert.throws(() => placeOfSupplyOf({ ...customer, stateCode: '' }), (e: any) => e.getResponse().error === 'CUSTOMER_STATE_MISSING');
    assert.throws(() => placeOfSupplyOf({ ...customer, stateCode: ' ' }, { shipToStateCode: '29', thirdPartyDelivery: true }), (e: any) => e.getResponse().error === 'CUSTOMER_STATE_MISSING');
    // A Ship to as stored: trimmed, the GSTIN of the Ship to's own state, the tick only with a Ship to
    const ship = { name: ' Lake View Kitchen ', address: '4 Ring Road', city: 'Bengaluru', pincode: '560001', stateCode: '29', gstin: '29bbbbb1111b1zj' };
    const stored = shipToData(ship, false);
    assert.deepStrictEqual(stored, { shipToName: 'Lake View Kitchen', shipToAddress: '4 Ring Road', shipToCity: 'Bengaluru', shipToPincode: '560001', shipToStateCode: '29', shipToGstin: '29BBBBB1111B1ZJ', thirdPartyDelivery: false });
    assert.deepStrictEqual(shipToData(null, false), NO_SHIP_TO);
    assert.throws(() => shipToData(null, true), (e: any) => e.getResponse().error === 'SHIP_TO_INVALID');
    assert.throws(() => shipToData({ ...ship, gstin: '32BBBBB1111B1Z6' }, false), (e: any) => e.getResponse().error === 'SHIP_TO_INVALID' && /state 32, not 29/.test(e.getResponse().message));
    assert.strictEqual(placeOfSupplyOf(customer, deliveryOf(stored)), '29');
    assert.strictEqual(placeOfSupplyOf(customer, deliveryOf(shipToData(ship, true))), '32');
    // An edit that clears the Ship to, or changes only the tick, is a change; one that sends the same is not
    assert.ok(shipToChanged(stored, NO_SHIP_TO) && shipToChanged(stored, shipToData(ship, true)) && !shipToChanged(stored, shipToData(shipToInputOf(stored), false)));
  });

  await check('ShipToDto: a 6-digit pincode, a GST state code, a GSTIN with its check digit; the order DTOs take it', async () => {
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const { CreateOrderDto, AdjustOrderDto, ShipToDto } = await import('../src/modules/orders/dto/order.dto');
    const errorsOf = async (cls: any, body: object) => (await validate(plainToInstance(cls, body) as object)).map((e) => e.property);
    const ok = { name: 'Lake View Kitchen', address: '4 Ring Road', city: 'Bengaluru', pincode: '560001', stateCode: '29' };
    assert.deepStrictEqual(await errorsOf(ShipToDto, ok), []);
    assert.deepStrictEqual(await errorsOf(ShipToDto, { ...ok, gstin: '29BBBBB1111B1ZJ' }), []);
    assert.deepStrictEqual(await errorsOf(ShipToDto, { ...ok, pincode: '56001' }), ['pincode']);
    assert.deepStrictEqual(await errorsOf(ShipToDto, { ...ok, pincode: '056001' }), ['pincode']);
    assert.deepStrictEqual(await errorsOf(ShipToDto, { ...ok, stateCode: '99' }), ['stateCode']);
    assert.deepStrictEqual(await errorsOf(ShipToDto, { ...ok, gstin: '29BBBBB1111B1Z7' }), ['gstin']);
    assert.deepStrictEqual(await errorsOf(ShipToDto, { ...ok, name: '  ' }), ['name']);
    const order = { customerId: 'c1', deliveryRequired: true, paymentMode: 'CREDIT', submitToInventory: false, items: [{ itemId: 'i1', godownId: 'g1', quantity: 1, unitPrice: 10 }] };
    assert.ok(!(await errorsOf(CreateOrderDto, { ...order, shipTo: ok, thirdPartyDelivery: true })).includes('shipTo'));
    assert.ok((await errorsOf(CreateOrderDto, { ...order, shipTo: { ...ok, pincode: 'x' } })).includes('shipTo'));
    assert.ok(!(await errorsOf(AdjustOrderDto, { adjustedItems: order.items, resubmitToInventory: false, shipTo: null })).includes('shipTo'));
  });

  // --- S2 (release 0.1.0): the supervisor's credit allowance (S2-CREDIT.md 3.7; S2-BUILD-CONTRACT.md section 7; D-C5, D-C6) -----
  // In process with a fake Prisma: the rules, the routes, and that each use happens inside the transaction that sets the order's
  // status. That two bills at once cannot overspend is also proved on PostgreSQL itself: test/allowance-concurrency.ts. Every
  // instant here is an Indian wall-clock time, so the server's time zone (run under UTC and a zone behind it) changes nothing.

  const { CreditAllowanceService, runsOn, allowanceStatusWhere, namesOn } = await import('../src/modules/orders/credit-allowance.service');
  const { assessCredit, allowanceMayPass, coveredAmount, NO_COVERAGE } = await import('../src/modules/orders/credit-policy');
  const { CounterSalesService: Counter } = await import('../src/modules/orders/counter-sales.service');
  const amt = (n: number | string) => new Prisma.Decimal(n);
  // An IST wall-clock time as an instant: 00:00 IST on a day is 18:30 UTC the day before
  const ist = (isoDate: string, hhmm: string) => new Date(new Date(`${isoDate}T${hhmm}:00.000Z`).getTime() - 330 * 60_000);
  const date = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
  const sup = { id: 'usr-sup', role: 'SUPERVISOR' };
  const billing = { id: 'usr-bil', role: 'BILLING' };
  const alRules = { companyStateCode: '32', warnPct: 80, overdueGraceDays: 30, ewayThreshold: 50000 };
  // At its limit: any bill on credit goes over it
  const alCustomer = (over: Record<string, any> = {}): any => ({
    customerId: 'c1', code: 'C1', name: 'Hotel Sea Pearl', customerType: 'HORECA', gstin: null, stateCode: '32', priceLevelCode: null, creditDays: 30,
    creditCycle: null, active: true, creditLimit: amt(100000), currentOutstanding: amt(100000), overdueAmount: amt(0), oldestOverdueDueDate: null, oldestOverdueRef: null,
    companyId: 'CTL', channel: 'INSTITUTIONAL', seriesPrefix: 'CW', ownerId: null, sisterCompany: null, ...over,
  });
  const alLine = (over: Record<string, any> = {}) => ({
    id: 'l1', orderId: 'o1', itemId: 'i1', sku: 'MILK1', itemName: 'Milk 1L', uom: 'Nos', hsnCode: '0401', godownId: 'g1', batchId: null, requestedQty: amt(10), verifiedQty: null,
    unitPrice: amt(272.2), listPrice: null, priceSource: 'NONE', rateReason: null, rateNote: null, gstRate: amt(0), taxableAmount: amt(2722), cgstAmount: amt(0), sgstAmount: amt(0),
    igstAmount: amt(0), lineTotal: amt(2722), isDiscrepancy: false, discrepancyReason: null, discrepancyNotes: null, reservedQty: amt(10), loaded: false, ...over,
  });
  const alOrder = (over: Record<string, any> = {}): any => ({
    id: 'o1', companyId: 'CTL', orderNo: 'ORD-2026-0011', invoiceNo: null, channel: 'INSTITUTIONAL', channelReason: null, seriesPrefix: 'CW', sisterCompany: null,
    customerId: 'c1', customerName: 'Hotel Sea Pearl', customerGstin: null, billingAgentId: 'usr-bil', billingOwnerId: 'usr-bil', inventoryCheckerId: null,
    priceLevel: 'INSTITUTIONAL', status: OrderStatus.CREDIT_HOLD, priority: 'STANDARD', wantedBy: null, deliveryRequired: true, deliveryTripId: null, tripNumber: null,
    vehicleReg: null, tripStopPriority: null, tripDriverId: null, placeOfSupply: '32', isInterState: false, subtotal: amt(2722), cgstAmount: amt(0), sgstAmount: amt(0),
    igstAmount: amt(0), extraCharges: amt(0), discountAmount: amt(0), discountReason: null, discountNote: null, roundOff: amt(0), grandTotal: amt(2722), priceHoldReasons: [],
    priceApproval: null, paymentMode: 'CREDIT', paymentReference: null, amountReceived: amt(0), creditAmount: amt(0), creditStatus: 'BLOCKED',
    creditReasons: ['Exceeds credit limit by ₹2,722.00'], creditRequestNote: null, creditOverrideApproved: false, creditOverrideBy: null, creditOverrideNote: null,
    creditApprovedAmount: null, creditAllowanceId: null, creditAllowanceAmount: amt(0), receiptId: null, receiptNo: null, paymentComponents: null, invoicedAt: null,
    recheckReason: null, tallyMasterId: null, createdAt: ist('2026-11-22', '10:00'), updatedAt: ist('2026-11-22', '10:00'), items: [alLine()], ...over,
  });
  const alAllowance = (over: Record<string, any> = {}): any => ({
    id: 'al-1', companyId: 'CTL', customerId: 'c1', customerName: 'Hotel Sea Pearl', kind: 'STANDING', amountPerDay: amt(5000), startDate: date('2026-11-22'), endDate: null,
    status: 'ACTIVE', sourceOrderId: 'o-src', sourceOrderNo: 'ORD-2026-0001', grantedBy: 'usr-sup', reason: 'Owner called', changedBy: null, changedAt: null, changeReason: null,
    revokedBy: null, revokedAt: null, revokeReason: null, endedAt: null, replacedById: null, createdAt: ist('2026-11-22', '09:00'), updatedAt: ist('2026-11-22', '09:00'), ...over,
  });
  const alDay = (allowanceId: string, iso: string, used: number) => ({ id: `d-${allowanceId}-${iso}`, allowanceId, businessDate: date(iso), used: amt(used) });
  const alUse = (orderId: string, iso: string, amount: number, kind = 'USE', allowanceId = 'al-1') => ({
    id: `u-${orderId}-${iso}-${kind}`, allowanceId, orderId, businessDate: date(iso), kind, amount: amt(amount), actorId: 'usr-bil', at: ist(iso, '11:00'),
  });
  // A bill on credit of `amount`, one line
  const alForm = (amount: number, over: Record<string, unknown> = {}): any => ({
    customerId: 'c1', deliveryRequired: true, paymentMode: 'CREDIT', submitToInventory: true, priority: 'STANDARD', items: [{ itemId: 'i1', godownId: 'g1', quantity: 1, unitPrice: amount }], ...over,
  });
  const alPriced = (items: any[]) => {
    const lines = items.map((l) => {
      const total = amt(l.unitPrice).times(l.quantity);
      return {
        lineId: l.lineId, itemId: l.itemId, sku: 'MILK1', itemName: 'Milk 1L', uom: 'Nos', hsnCode: '0401', godownId: l.godownId, requestedQty: amt(l.quantity), unitPrice: amt(l.unitPrice),
        gstRate: amt(0), listPrice: null, priceSource: 'NONE', rateReason: null, rateNote: null, taxableAmount: total, cgstAmount: amt(0), sgstAmount: amt(0), igstAmount: amt(0), lineTotal: total,
      };
    });
    const grandTotal = lines.reduce((s, l) => s.plus(l.lineTotal), amt(0));
    return {
      lines,
      totals: { subtotal: grandTotal, cgstAmount: amt(0), sgstAmount: amt(0), igstAmount: amt(0), extraCharges: amt(0), discountAmount: amt(0), roundOff: amt(0), grandTotal },
      check: { lines: [], discount: { over: false, amount: amt(0) }, needsApproval: false, holdReasons: [], warnings: [], missing: [], rules: { rateCutHoldPct: amt(5), minMarginPct: amt(3) } },
    };
  };

  /**
   * A fake database for the allowance and the order paths that use it, with the real services over it. Each transaction is rolled
   * back when its callback throws; the day row's conditional update is decided in one step, as PostgreSQL decides it per row.
   */
  function allowanceWorld(init: { allowances?: any[]; days?: any[]; uses?: any[]; orders?: any[]; customer?: Record<string, any>; counterReceipt?: any } = {}) {
    const state = {
      counterReceiptAsks: [] as [string, string][],
      allowances: init.allowances ?? [],
      days: init.days ?? [],
      uses: init.uses ?? [],
      orders: init.orders ?? [],
      audits: [] as any[],
      overrides: [] as any[],
      events: [] as any[],
      lists: [] as any[],
    };
    const clock = { now: ist('2026-11-22', '12:00') };
    let depth = 0;
    const t = (d: Date) => new Date(d).getTime();
    const copy = (o: any) => (o ? { ...o, ...(o.items ? { items: o.items.map((i: any) => ({ ...i })) } : {}) } : o);
    const apply = (row: any, data: Record<string, any>) => {
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && 'increment' in v) row[k] = amt(row[k]).plus(v.increment);
        else if (v && typeof v === 'object' && 'decrement' in v) row[k] = amt(row[k]).minus(v.decrement);
        else row[k] = v;
      }
    };
    const inTx = () => assert.ok(depth > 0, 'an allowance write outside the transaction');
    const dayOf = (w: any) => state.days.find((d) => d.allowanceId === w.allowanceId && t(d.businessDate) === t(w.businessDate));
    const orderMatches = (o: any, w: any) => (w.id === undefined || o.id === w.id) && (w.companyId === undefined || o.companyId === w.companyId) && (w.status === undefined || o.status === w.status);
    const allowanceMatches = (a: any, w: any) => ['id', 'companyId', 'customerId', 'status'].every((k) => w[k] === undefined || a[k] === w[k]);
    const tx: any = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
        inTx();
        const sql = strings.join('?');
        assert.match(sql, /FOR SHARE/, 'the live allowance is read FOR SHARE');
        assert.match(sql, /"status" = 'ACTIVE'/);
        const [companyId, customerId] = values;
        return state.allowances.filter((a) => a.companyId === companyId && a.customerId === customerId && a.status === 'ACTIVE').map((a) => ({ ...a }));
      },
      creditAllowance: {
        findFirst: async (a: any) => copy(state.allowances.find((x) => allowanceMatches(x, a.where))) ?? null,
        findUnique: async (a: any) => copy(state.allowances.find((x) => x.id === a.where.id)) ?? null,
        findUniqueOrThrow: async (a: any) => {
          const row = state.allowances.find((x) => x.id === a.where.id);
          if (!row) throw new Error(`allowance ${a.where.id} not found`);
          return copy(row);
        },
        create: async (a: any) => {
          inTx();
          if (state.allowances.some((x) => x.status === 'ACTIVE' && x.companyId === a.data.companyId && x.customerId === a.data.customerId)) {
            throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'exercise' });
          }
          const row = alAllowance({ createdAt: clock.now, updatedAt: clock.now, endDate: null, ...a.data });
          state.allowances.push(row);
          return copy(row);
        },
        updateMany: async (a: any) => {
          const rows = state.allowances.filter((x) => allowanceMatches(x, a.where));
          rows.forEach((r) => apply(r, a.data));
          return { count: rows.length };
        },
        findMany: async (a: any) => {
          state.lists.push(a);
          return state.allowances.slice(0, a.take).map(copy);
        },
        count: async () => state.allowances.length,
      },
      creditAllowanceDay: {
        createMany: async (a: any) => {
          inTx();
          assert.strictEqual(a.skipDuplicates, true, 'the day row is made with ON CONFLICT DO NOTHING');
          for (const d of a.data) if (!dayOf(d)) state.days.push({ id: `d-${state.days.length + 1}`, used: amt(0), ...d });
          return { count: 1 };
        },
        updateMany: async (a: any) => {
          inTx();
          const d = dayOf(a.where);
          const used = a.where.used ?? {};
          const ok = !!d && (used.lte === undefined || amt(d.used).lte(used.lte)) && (used.gte === undefined || amt(d.used).gte(used.gte));
          if (!ok) return { count: 0 };
          apply(d, a.data);
          return { count: 1 };
        },
        findUniqueOrThrow: async (a: any) => ({ ...dayOf(a.where.allowanceId_businessDate) }),
        findMany: async (a: any) => state.days.filter((d) => a.where.allowanceId.in.includes(d.allowanceId) && t(d.businessDate) === t(a.where.businessDate)).map((d) => ({ ...d })),
      },
      creditAllowanceUse: {
        upsert: async (a: any) => {
          inTx();
          const k = a.where.allowanceId_orderId_businessDate_kind;
          const u = state.uses.find((x) => x.allowanceId === k.allowanceId && x.orderId === k.orderId && t(x.businessDate) === t(k.businessDate) && x.kind === k.kind);
          if (u) apply(u, a.update);
          else state.uses.push({ id: `u-${state.uses.length + 1}`, at: clock.now, ...a.create });
          return {};
        },
        findMany: async (a: any) =>
          state.uses
            .filter((u) => u.orderId === a.where.orderId && (a.where.allowanceId === undefined || u.allowanceId === a.where.allowanceId) && (a.where.businessDate === undefined || t(u.businessDate) === t(a.where.businessDate)))
            .map((u) => ({ ...u })),
      },
      salesOrder: {
        findFirst: async (a: any) => copy(state.orders.find((o) => orderMatches(o, a.where))) ?? null,
        findUnique: async (a: any) => copy(state.orders.find((o) => o.id === a.where.id)) ?? null,
        findUniqueOrThrow: async (a: any) => {
          const o = state.orders.find((x) => x.id === a.where.id);
          if (!o) throw new Error(`order ${a.where.id} not found`);
          return a.select ? Object.fromEntries(Object.keys(a.select).map((k) => [k, o[k] ?? null])) : copy(o);
        },
        findMany: async () => [],
        updateMany: async (a: any) => {
          const rows = state.orders.filter((o) => orderMatches(o, a.where));
          rows.forEach((r) => apply(r, a.data));
          return { count: rows.length };
        },
        update: async (a: any) => {
          const o = state.orders.find((x) => x.id === a.where.id);
          apply(o, a.data);
          return copy(o);
        },
        create: async (a: any) => {
          const { items, ...data } = a.data;
          const id = `o-new-${state.orders.length + 1}`;
          const o = alOrder({ id, createdAt: clock.now, updatedAt: clock.now, ...data, items: items.create.map((l: any, i: number) => alLine({ id: `${id}-l${i}`, orderId: id, ...l })) });
          state.orders.push(o);
          return copy(o);
        },
      },
      orderAuditLog: { create: async (a: any) => { state.audits.push(a.data); return a.data; } },
      creditOverride: {
        updateMany: async (a: any) => {
          const rows = state.overrides.filter((r) => r.orderId === a.where.orderId && r.status === a.where.status);
          rows.forEach((r) => apply(r, a.data));
          return { count: rows.length };
        },
        create: async (a: any) => { state.overrides.push({ status: 'PENDING', ...a.data }); return a.data; },
      },
      orderItem: { deleteMany: async () => ({}), createMany: async () => ({}), updateMany: async () => ({}), update: async () => ({}), create: async () => ({}) },
      documentSequence: { upsert: async () => ({ lastValue: 12 }) },
    };
    const snapshot = () => ({
      allowances: state.allowances.map((r) => ({ ...r })),
      days: state.days.map((r) => ({ ...r })),
      uses: state.uses.map((r) => ({ ...r })),
      orders: state.orders.map(copy),
      audits: [...state.audits],
      overrides: state.overrides.map((r) => ({ ...r })),
      events: [...state.events],
    });
    const prisma: any = {
      ...tx,
      $transaction: async (fn: any) => {
        const before = snapshot();
        depth += 1;
        try {
          return await fn(tx);
        } catch (err) {
          Object.assign(state, before);
          throw err;
        } finally {
          depth -= 1;
        }
      },
    };
    const lifecycle = new Lifecycle({ add: async (_tx: any, m: any) => { state.events.push(m); } } as any);
    const customerReader = {
      getCreditSnapshot: async (id: string) => alCustomer({ customerId: id, ...(id === 'c-other' ? { companyId: 'FS' } : {}), ...(init.customer ?? {}) }),
      // receivables' v_receipts: the order's counter receipt still standing, asked by a cancel (bug 9). A function stands for a failed read
      activeCounterReceipt: async (companyId: string, orderId: string) => {
        state.counterReceiptAsks.push([companyId, orderId]);
        if (typeof init.counterReceipt === 'function') return init.counterReceipt();
        return init.counterReceipt ?? null;
      },
    };
    const settings = { getSettings: async () => alRules, liveDocuments: async () => [] };
    const pricing = { assertLevel: async () => undefined, priceOrder: async (_ctx: any, items: any[]) => alPriced(items), assertStock: async () => undefined, checkSavedOrder: async () => alPriced([]).check };
    const staffReader = { namesOf: async (ids: string[]) => new Map(ids.filter((id) => id === 'usr-sup').map((id) => [id, 'Supervisor Asha'] as [string, string])) };
    const allowances = new CreditAllowanceService(prisma, lifecycle, customerReader as any, staffReader as any);
    allowances.now = () => clock.now;
    const orders = new OrdersService(prisma, customerReader as any, {} as any, {} as any, lifecycle, pricing as any, settings as any, allowances);
    const workflow = new Workflow(prisma, lifecycle, orders, customerReader as any, {} as any, settings as any, allowances, { isReleasing: async () => false } as any);
    const priceHold = new OrderPriceHoldService(prisma, lifecycle, pricing as any, customerReader as any, orders, settings as any, allowances);
    const counter = new Counter(prisma, {} as any, {} as any, customerReader as any, lifecycle, pricing as any, orders, settings as any, allowances);
    const notes = () => state.audits.map((a) => a.note as string);
    const order = (id: string) => state.orders.find((o) => o.id === id);
    const used = (allowanceId: string, iso: string) => dayOf({ allowanceId, businessDate: date(iso) })?.used.toString() ?? null;
    return { state, clock, prisma, allowances, orders, workflow, priceHold, counter, notes, order, used };
  }
  const errorIs = (code: string, status?: number) => (e: any) => {
    assert.strictEqual(e.getResponse?.().error, code, e.message);
    if (status) assert.strictEqual(e.getStatus(), status);
    return true;
  };

  await check('Only an over-limit block and a bill overdue past grace can pass under the allowance; never a customer without a credit facility, never cash', () => {
    const over = assessCredit(alCustomer(), alRules as any, amt(1000), 'CREDIT');
    assert.deepStrictEqual([over.blocks, allowanceMayPass(over)], [['OVER_LIMIT'], true]);
    const overdue = assessCredit(
      alCustomer({ currentOutstanding: amt(0), overdueAmount: amt(500), oldestOverdueDueDate: addDays(businessToday(), -45), oldestOverdueRef: 'CW-00001/26-27' }),
      alRules as any,
      amt(1000),
      'CREDIT',
    );
    assert.deepStrictEqual([overdue.blocks, allowanceMayPass(overdue)], [['OVERDUE'], true]);
    const noFacility = assessCredit(alCustomer({ creditLimit: amt(0), currentOutstanding: amt(0) }), alRules as any, amt(1000), 'CREDIT');
    assert.deepStrictEqual([noFacility.blocks, allowanceMayPass(noFacility)], [['NO_CREDIT_FACILITY'], false]);
    const noFacilityOverdue = assessCredit(
      alCustomer({ creditLimit: amt(0), currentOutstanding: amt(500), overdueAmount: amt(500), oldestOverdueDueDate: addDays(businessToday(), -45), oldestOverdueRef: 'CW-1' }),
      alRules as any,
      amt(1000),
      'CREDIT',
    );
    assert.deepStrictEqual([noFacilityOverdue.blocks, allowanceMayPass(noFacilityOverdue)], [['NO_CREDIT_FACILITY', 'OVERDUE'], false]);
    const cash = assessCredit(alCustomer(), alRules as any, amt(1000), 'CASH');
    assert.deepStrictEqual([cash.blocks, allowanceMayPass(cash)], [[], false]);
  });

  await check('The amount counted is the credit not yet approved: a new bill whole, an edit its increase (an approved bill held again too), nothing within what the allowance covers', async () => {
    const orders = new OrdersService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { getSettings: async () => alRules } as any, {} as any);
    const fresh = await orders.runCredit(alCustomer(), amt(1361), 'CREDIT', NO_COVERAGE);
    assert.deepStrictEqual([fresh.hold, fresh.creditStatus, fresh.allowance?.toString()], [true, 'BLOCKED', '1361']);
    const reheld = await orders.runCredit(alCustomer(), amt(3000), 'CREDIT', { creditOverrideApproved: true, creditApprovedAmount: amt(2722), creditAllowanceAmount: amt(0) });
    assert.strictEqual(reheld.allowance?.toString(), '278', 'approved at ₹2,722, raised to ₹3,000: the increase');
    const raised = await orders.runCredit(alCustomer(), amt(1500), 'CREDIT', { creditOverrideApproved: false, creditApprovedAmount: null, creditAllowanceAmount: amt(1361) });
    assert.strictEqual(raised.allowance?.toString(), '139', 'passed at ₹1,361, raised to ₹1,500');
    const within = await orders.runCredit(alCustomer(), amt(1200), 'CREDIT', { creditOverrideApproved: false, creditApprovedAmount: null, creditAllowanceAmount: amt(1361) });
    assert.deepStrictEqual([within.hold, within.allowance, within.creditStatus, within.check?.overrideRequired], [false, null, 'OVERRIDDEN', false]);
    const noFacility = await orders.runCredit(alCustomer({ creditLimit: amt(0), currentOutstanding: amt(0) }), amt(100), 'CREDIT', NO_COVERAGE);
    assert.deepStrictEqual([noFacility.hold, noFacility.allowance], [true, null], 'no credit facility: held, never for the allowance');
    assert.strictEqual(coveredAmount({ creditOverrideApproved: true, creditApprovedAmount: amt(2722), creditAllowanceAmount: amt(3000) }).toString(), '3000');
    assert.strictEqual(coveredAmount({ creditOverrideApproved: false, creditApprovedAmount: amt(2722), creditAllowanceAmount: null }).toString(), '0', 'an override rejected covers nothing');
  });

  await check('A bill over the limit passes under the allowance inside the status transaction; it is the allowance\'s, not an override (no approver, no override request)', async () => {
    const w = allowanceWorld({ allowances: [alAllowance()], days: [alDay('al-1', '2026-11-22', 2722)] });
    const res: any = await w.orders.createOrder(billing, 'tok', 'CTL', alForm(1361));
    assert.strictEqual(res.status, OrderStatus.PENDING_INVENTORY);
    assert.deepStrictEqual(
      [res.creditStatus, res.creditOverrideApproved, res.creditOverrideBy, res.creditApprovedAmount, res.creditAllowanceId, res.creditAllowanceAmount, res.creditCheck.overrideRequired],
      ['OVERRIDDEN', false, null, null, 'al-1', 1361, false],
    );
    assert.deepStrictEqual(w.state.overrides, [], 'nothing for the supervisor to decide');
    assert.strictEqual(w.used('al-1', '2026-11-22'), '4083');
    assert.deepStrictEqual(w.state.uses.map((u) => [u.allowanceId, u.orderId, u.kind, u.amount.toString(), u.actorId, u.businessDate.toISOString().slice(0, 10)]), [['al-1', res.id, 'USE', '1361', 'usr-bil', '2026-11-22']]);
    assert.ok(w.notes().includes("CREDIT_ALLOWANCE_USED: Hotel Sea Pearl: ₹1,361.00 of credit passed under the supervisor's allowance; ₹917.00 left today"), w.notes().join('\n'));
    assert.ok(!w.notes().some((n) => n.startsWith('CREDIT_OVERRIDE_APPROVED')), 'the trail does not read as an approval');
    assert.ok(w.state.events.some((e) => e.headers.eventType === KAFKA_EVENTS.ORDER_PLACED), 'on to the godown');
  });

  await check('More than is left goes to the credit hold as before and touches nothing; a smaller bill still fits; a customer without a credit facility never passes', async () => {
    const w = allowanceWorld({ allowances: [alAllowance()], days: [alDay('al-1', '2026-11-22', 4083)] });
    const big: any = await w.orders.createOrder(billing, 'tok', 'CTL', alForm(1361));
    assert.deepStrictEqual([big.status, big.creditStatus, big.creditAllowanceId], [OrderStatus.CREDIT_HOLD, 'BLOCKED', null]);
    assert.deepStrictEqual([w.state.overrides.length, w.used('al-1', '2026-11-22'), w.state.uses.length], [1, '4083', 0]);
    const small: any = await w.orders.createOrder(billing, 'tok', 'CTL', alForm(917));
    assert.deepStrictEqual([small.status, w.used('al-1', '2026-11-22')], [OrderStatus.PENDING_INVENTORY, '5000'], 'exactly what was left');

    // The limit was taken away after the allowance was given: the allowance never passes it
    const none = allowanceWorld({ allowances: [alAllowance()], customer: { creditLimit: amt(0), currentOutstanding: amt(0) } });
    const held: any = await none.orders.createOrder(billing, 'tok', 'CTL', alForm(100));
    assert.deepStrictEqual([held.status, none.state.days.length, none.state.uses.length], [OrderStatus.CREDIT_HOLD, 0, 0]);
  });

  await check('Two bills at the same moment against the last of the allowance: one passes, the other is held, and nothing is overspent', async () => {
    const w = allowanceWorld({ allowances: [alAllowance({ amountPerDay: amt(1000) })] });
    const results2: any[] = await Promise.all([
      w.orders.createOrder(billing, 'tok', 'CTL', alForm(600)),
      w.orders.createOrder({ id: 'usr-bil2', role: 'BILLING' }, 'tok', 'CTL', alForm(600)),
    ]);
    assert.deepStrictEqual(results2.map((r) => r.status).sort(), [OrderStatus.CREDIT_HOLD, OrderStatus.PENDING_INVENTORY].sort());
    assert.deepStrictEqual([w.used('al-1', '2026-11-22'), w.state.uses.length, w.state.overrides.length], ['600', 1, 1]);
  });

  await check('An edit counts only its increase, an approved bill held again too; the counter counts only the part on account above what was approved', async () => {
    // Passed at ₹1,361 earlier today; the rate goes up to ₹150 × 10 = ₹1,500: ₹139 counts
    const passed = alOrder({ status: OrderStatus.PENDING_INVENTORY, grandTotal: amt(1361), creditStatus: 'OVERRIDDEN', creditAllowanceId: 'al-1', creditAllowanceAmount: amt(1361) });
    const w = allowanceWorld({ allowances: [alAllowance()], days: [alDay('al-1', '2026-11-22', 1361)], uses: [alUse('o1', '2026-11-22', 1361)], orders: [passed] });
    const edit = { adjustedItems: [{ lineId: 'l1', itemId: 'i1', godownId: 'g1', quantity: 10, unitPrice: 150 }], resubmitToInventory: true };
    const res: any = await w.orders.adjustOrder(billing, 'tok', 'CTL', 'o1', edit as any);
    assert.deepStrictEqual([res.status, res.creditAllowanceAmount, w.used('al-1', '2026-11-22')], [OrderStatus.PENDING_INVENTORY, 1500, '1500']);
    assert.deepStrictEqual(w.state.uses.map((u) => [u.kind, u.amount.toString()]), [['USE', '1500']], 'one row per order and day: the increase is added to it');

    // Approved by the supervisor at ₹2,722 (this bill only), raised to ₹3,000 by an edit: ₹278 counts, not ₹3,000
    const approved = alOrder({ status: OrderStatus.PENDING_INVENTORY, creditStatus: 'OVERRIDDEN', creditOverrideApproved: true, creditApprovedAmount: amt(2722), creditOverrideBy: 'usr-sup' });
    const w2 = allowanceWorld({ allowances: [alAllowance({ amountPerDay: amt(300) })], orders: [approved] });
    const raised: any = await w2.orders.adjustOrder(billing, 'tok', 'CTL', 'o1', { adjustedItems: [{ lineId: 'l1', itemId: 'i1', godownId: 'g1', quantity: 10, unitPrice: 300 }], resubmitToInventory: true } as any);
    assert.deepStrictEqual([raised.status, raised.creditAllowanceAmount, w2.used('al-1', '2026-11-22')], [OrderStatus.PENDING_INVENTORY, 3000, '278']);
    assert.deepStrictEqual([w2.order('o1').creditOverrideApproved, w2.order('o1').creditApprovedAmount.toString()], [true, '2722'], 'the approval stays what it was');

    // The counter: approved for ₹1,000, ₹1,200 put on account: ₹200 counts, and the allowance must have it left
    const pickup = alOrder({ status: OrderStatus.VERIFIED, deliveryRequired: false, grandTotal: amt(1200), creditOverrideApproved: true, creditApprovedAmount: amt(1000) });
    const w3 = allowanceWorld({ allowances: [alAllowance({ amountPerDay: amt(300) })], orders: [pickup] });
    const pay = await (w3.counter as any).settlePayment(amt(1200), { components: [], creditAmount: 1200 }, alCustomer(), pickup);
    assert.deepStrictEqual([pay.allowance.amount.toString(), pay.allowance.covered.toString(), w3.state.days.length], ['200', '1000', 0], 'checked before any receipt; nothing taken yet');
    await assert.rejects(
      (w3.counter as any).settlePayment(amt(1200), { components: [], creditAmount: 1200 }, alCustomer(), { ...pickup, creditApprovedAmount: amt(800) }),
      (e: any) => errorIs('CREDIT_BLOCKED', 409)(e) && /the supervisor's allowance has ₹300\.00 left today/.test(e.getResponse().message),
    );
    const invoice: any = { invoiceNo: 'CW-00011/26-27', einvoice: null, ewayBill: null };
    const done = await w3.counter.complete(w3.order('o1'), billing, pay, null, invoice, ist('2026-11-22', '12:00'), alCustomer(), 'COUNTER_COMPLETE');
    assert.deepStrictEqual([done.status, done.creditStatus, done.creditAllowanceId, done.creditAllowanceAmount.toString(), done.creditOverrideApproved], [OrderStatus.COMPLETED_COUNTER, 'OVERRIDDEN', 'al-1', '1200', true]);
    assert.deepStrictEqual([w3.used('al-1', '2026-11-22'), w3.state.uses.map((u) => u.amount.toString())], ['200', ['200']]);
  });

  await check('At the counter another bill took the allowance after the check: the completion is refused and rolled back, nothing counted twice', async () => {
    const pickup = alOrder({ status: OrderStatus.VERIFIED, deliveryRequired: false, grandTotal: amt(500) });
    const w = allowanceWorld({ allowances: [alAllowance({ amountPerDay: amt(500) })], orders: [pickup] });
    const pay = await (w.counter as any).settlePayment(amt(500), { components: [], creditAmount: 500 }, alCustomer(), pickup);
    w.state.days.push(alDay('al-1', '2026-11-22', 100)); // another bill, meanwhile
    const invoice: any = { invoiceNo: 'CW-00011/26-27', einvoice: null, ewayBill: null };
    await assert.rejects(
      w.counter.complete(w.order('o1'), billing, pay, { id: 'r1', receiptNo: 'RCT-1' }, invoice, ist('2026-11-22', '12:00'), alCustomer(), 'COUNTER_COMPLETE'),
      (e: any) => errorIs('CREDIT_BLOCKED', 409)(e) && /retry POST \/orders\/o1\/counter-complete/.test(e.getResponse().message),
    );
    assert.deepStrictEqual([w.order('o1').status, w.used('al-1', '2026-11-22'), w.state.uses.length, w.state.events.length], [OrderStatus.VERIFIED, '100', 0, 0]);
  });

  await check('A cancel is refused while a counter receipt of the order stands (bug 9): nothing moves; reversed or none, it cancels; a failed read refuses', async () => {
    // Draft, pickup and delivery orders alike: receivables' counter-receipt route takes money for any order of the book and customer
    for (const over of [{ status: OrderStatus.DRAFT, deliveryRequired: false }, { status: OrderStatus.VERIFIED, deliveryRequired: false }, { status: OrderStatus.PENDING_INVENTORY, deliveryRequired: true }]) {
      const draft = alOrder({ ...over, grandTotal: amt(105) });
      for (const receipt of [{ id: 'r-9', receiptNo: 'RCT-00009/26-27', total: 3 }, { id: 'r-10', receiptNo: null, total: 105 }]) {
        const w = allowanceWorld({ orders: [draft], counterReceipt: receipt });
        await assert.rejects(w.workflow.cancelOrder(billing, 'CTL', 'o1', { reason: 'Customer changed mind' }), (e: any) => {
          const body = e.getResponse();
          assert.deepStrictEqual([e.getStatus(), body.error, body.details], [409, 'ORDER_HAS_COUNTER_RECEIPT', { orderId: 'o1', receiptId: receipt.id, receiptNo: receipt.receiptNo }]);
          const named = receipt.receiptNo ?? '(not numbered yet)';
          assert.strictEqual(body.message, `${draft.orderNo} has counter receipt ${named} for ₹${receipt.total.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}: the money is taken. Finish the sale at the counter instead of cancelling it.`);
          return true;
        });
        assert.deepStrictEqual([w.order('o1').status, w.order('o1').cancelledAt ?? null, w.state.events.length, w.state.counterReceiptAsks], [over.status, null, 0, [['CTL', 'o1']]]);
      }
      // None standing (none taken, or reversed: the view's status filter): it cancels as before
      const free = allowanceWorld({ orders: [alOrder({ ...over, grandTotal: amt(105) })], counterReceipt: null });
      await free.workflow.cancelOrder(billing, 'CTL', 'o1', { reason: 'Customer changed mind' });
      assert.deepStrictEqual([free.order('o1').status, free.state.events.map((m: any) => m.eventType ?? m.type ?? m.topic).length > 0], [OrderStatus.CANCELLED, true]);
    }
    // receivables cannot be read: the cancel is refused (503 from the reader), never guessed
    const { ServiceUnavailableException: Unavailable } = await import('@nestjs/common');
    const down = allowanceWorld({ orders: [alOrder({ status: OrderStatus.DRAFT, deliveryRequired: false })], counterReceipt: () => { throw new Unavailable({ error: 'DOWNSTREAM_UNAVAILABLE', message: 'Receipts cannot be read just now' }); } });
    await assert.rejects(down.workflow.cancelOrder(billing, 'CTL', 'o1', { reason: 'Customer changed mind' }), (e: any) => e.getStatus() === 503);
    assert.strictEqual(down.order('o1').status, OrderStatus.DRAFT);
    // An order that may not be cancelled at all is refused for its state first: receivables is not asked
    const done = allowanceWorld({ orders: [alOrder({ status: OrderStatus.DELIVERED, deliveryRequired: true })], counterReceipt: { id: 'r-9', receiptNo: 'RCT-1', total: 3 } });
    await assert.rejects(done.workflow.cancelOrder(billing, 'CTL', 'o1', { reason: 'x' }), (e: any) => e.getStatus() === 409 && e.getResponse().error !== 'ORDER_HAS_COUNTER_RECEIPT');
    assert.deepStrictEqual(done.state.counterReceiptAsks, []);
  });

  await check('Give-back: cancelled the same business day returns the use, credit and price rejections too; a later day returns nothing', async () => {
    const passed = (over: Record<string, any> = {}) => alOrder({ status: OrderStatus.PENDING_INVENTORY, grandTotal: amt(1361), creditStatus: 'OVERRIDDEN', creditAllowanceId: 'al-1', creditAllowanceAmount: amt(1361), ...over });
    // 23:59 IST, still the same day
    const w = allowanceWorld({ allowances: [alAllowance()], days: [alDay('al-1', '2026-11-22', 1361)], uses: [alUse('o1', '2026-11-22', 1361)], orders: [passed()] });
    w.clock.now = ist('2026-11-22', '23:59');
    await w.workflow.cancelOrder(billing, 'CTL', 'o1', { reason: 'Customer changed mind' });
    assert.deepStrictEqual([w.used('al-1', '2026-11-22'), w.order('o1').creditAllowanceAmount.toString(), w.order('o1').creditAllowanceId], ['0', '0', null]);
    assert.deepStrictEqual(w.state.uses.map((u) => [u.kind, u.amount.toString()]), [['USE', '1361'], ['RETURN', '1361']]);
    assert.ok(w.notes().includes("CREDIT_ALLOWANCE_RETURNED: Hotel Sea Pearl: ₹1,361.00 back to the supervisor's allowance; ₹5,000.00 left today"), w.notes().join('\n'));

    // 00:01 IST the next day: that day's amount was spent, nothing comes back
    const next = allowanceWorld({ allowances: [alAllowance()], days: [alDay('al-1', '2026-11-22', 1361)], uses: [alUse('o1', '2026-11-22', 1361)], orders: [passed()] });
    next.clock.now = ist('2026-11-23', '00:01');
    await next.workflow.cancelOrder(billing, 'CTL', 'o1', { reason: 'Customer changed mind' });
    assert.deepStrictEqual([next.used('al-1', '2026-11-22'), next.state.uses.length, next.order('o1').status], ['1361', 1, OrderStatus.CANCELLED]);
    assert.ok(!next.notes().some((n) => n.startsWith('CREDIT_ALLOWANCE_RETURNED')));

    // Credit rejected the same day: today's part back, and nothing approved stands on the draft
    const rej = allowanceWorld({ allowances: [alAllowance()], days: [alDay('al-1', '2026-11-22', 1361)], uses: [alUse('o1', '2026-11-22', 1361)], orders: [passed({ status: OrderStatus.CREDIT_HOLD, grandTotal: amt(9000) })] });
    await rej.workflow.rejectCredit(sup, 'CTL', 'o1', { note: 'Collect an advance' });
    assert.deepStrictEqual([rej.order('o1').status, rej.order('o1').creditAllowanceId, rej.order('o1').creditAllowanceAmount.toString(), rej.used('al-1', '2026-11-22')], [OrderStatus.DRAFT, null, '0', '0']);

    // Price rejected: ₹1,361 counted yesterday stays, ₹139 counted today comes back, and the order is covered as far as yesterday
    const price = allowanceWorld({
      allowances: [alAllowance({ startDate: date('2026-11-21') })],
      days: [alDay('al-1', '2026-11-21', 1361), alDay('al-1', '2026-11-22', 139)],
      uses: [alUse('o1', '2026-11-21', 1361), alUse('o1', '2026-11-22', 139)],
      orders: [passed({ status: OrderStatus.PRICE_HOLD, grandTotal: amt(1500), creditAllowanceAmount: amt(1500) })],
    });
    await price.priceHold.reject(sup, 'CTL', 'o1', { note: 'Rate too low' });
    assert.deepStrictEqual(
      [price.used('al-1', '2026-11-21'), price.used('al-1', '2026-11-22'), price.order('o1').creditAllowanceAmount.toString(), price.order('o1').creditAllowanceId],
      ['1361', '0', '1361', 'al-1'],
    );
  });

  await check('Giving one: never without a credit facility; at least the part not yet approved (held again after an approval: the increase); the bill is its first use; a new one ends the old, whose uses stay', async () => {
    const approve = (w: any, allowance: any) => w.workflow.approveCredit(sup, 'CTL', 'o1', { note: 'Owner called', allowance });
    const noFacility = allowanceWorld({ orders: [alOrder()], customer: { creditLimit: amt(0), currentOutstanding: amt(0) } });
    await assert.rejects(approve(noFacility, { kind: 'TODAY', amount: 50000 }), (e: any) => errorIs('NO_CREDIT_FACILITY', 400)(e) && e.getResponse().message === 'Hotel Sea Pearl has no credit facility: approve this bill only.');
    const w = allowanceWorld({ orders: [alOrder()] });
    await assert.rejects(approve(w, { kind: 'TODAY', amount: 2721 }), (e: any) => errorIs('ALLOWANCE_TOO_SMALL', 400)(e) && e.getResponse().message === 'The allowance must cover at least this bill (₹2,722.00).');
    await assert.rejects(approve(w, { kind: 'STANDING', amount: 5000, endDate: '2026-11-21' }), errorIs('END_IN_PAST', 400));
    await assert.rejects(approve(w, { kind: 'TODAY', amount: 5000, endDate: '2026-11-25' }), errorIs('INVALID_END_DATE', 400));
    assert.deepStrictEqual([w.state.allowances.length, w.order('o1').status], [0, OrderStatus.CREDIT_HOLD], 'nothing written');

    // Up to ₹5,000 today: the ₹2,722 bill is its first use
    const today = await approve(w, { kind: 'TODAY', amount: 5000 });
    assert.deepStrictEqual([today.status, today.creditOverrideApproved, today.creditApprovedAmount, today.creditAllowanceAmount], [OrderStatus.PENDING_INVENTORY, true, 2722, 2722]);
    assert.deepStrictEqual([today.creditAllowance.label, today.creditAllowance.usedToday, today.creditAllowance.leftToday, today.creditAllowance.endDate], ['up to ₹5,000.00 for 22 Nov 2026', 2722, 2278, '2026-11-22']);

    // Held again after the supervisor approved ₹2,722, now ₹3,000; the customer's allowance for today is replaced by a standing one
    const reheld = allowanceWorld({
      orders: [alOrder({ grandTotal: amt(3000), creditOverrideApproved: true, creditApprovedAmount: amt(2722), creditOverrideBy: 'usr-sup' })],
      allowances: [alAllowance({ id: 'al-old', kind: 'TODAY', amountPerDay: amt(1000), endDate: date('2026-11-22') })],
      days: [alDay('al-old', '2026-11-22', 900)],
      uses: [alUse('o-other', '2026-11-22', 900, 'USE', 'al-old')],
    });
    reheld.state.overrides.push({ orderId: 'o1', status: 'PENDING' });
    await assert.rejects(approve(reheld, { kind: 'STANDING', amount: 277 }), (e: any) => errorIs('ALLOWANCE_TOO_SMALL')(e) && e.getResponse().message === 'The allowance must cover at least the part of this bill not yet approved (₹278.00).');
    const res: any = await approve(reheld, { kind: 'STANDING', amount: 278, endDate: '2026-11-30' });
    const [old, fresh] = reheld.state.allowances;
    assert.deepStrictEqual([old.status, old.replacedById, old.endedAt instanceof Date], ['ENDED', fresh.id, true], 'the old one ended (D-C5)');
    assert.deepStrictEqual([fresh.status, fresh.kind, fresh.amountPerDay.toString(), fresh.endDate.toISOString().slice(0, 10), fresh.sourceOrderId, fresh.sourceOrderNo], ['ACTIVE', 'STANDING', '278', '2026-11-30', 'o1', 'ORD-2026-0011']);
    assert.deepStrictEqual(reheld.state.uses.map((u) => [u.allowanceId, u.orderId, u.amount.toString()]), [['al-old', 'o-other', '900'], [fresh.id, 'o1', '278']], 'the old uses stay; only the increase counts');
    assert.deepStrictEqual([res.creditApprovedAmount, res.creditAllowanceId, res.creditAllowanceAmount, reheld.state.overrides[0].status], [3000, fresh.id, 3000, 'APPROVED']);
    assert.deepStrictEqual(
      reheld.notes().map((n) => n.split(':')[0]),
      ['CREDIT_ALLOWANCE_GIVEN', 'CREDIT_OVERRIDE_APPROVED', 'CREDIT_ALLOWANCE_USED'],
    );
    assert.strictEqual(reheld.notes()[0], 'CREDIT_ALLOWANCE_GIVEN: Hotel Sea Pearl: ₹278.00 a day until 30 Nov 2026, given approving ORD-2026-0011: Owner called; it replaces up to ₹1,000.00 for 22 Nov 2026');

    // Two supervisors give one for the same customer at the same moment: the second is 409, not a second live allowance
    const raced = allowanceWorld({ orders: [alOrder()] });
    const create = raced.prisma.creditAllowance.create;
    raced.prisma.creditAllowance.create = async (a: any) => { raced.state.allowances.push(alAllowance({ id: 'al-rival' })); return create(a); };
    await assert.rejects(approve(raced, { kind: 'TODAY', amount: 5000 }), errorIs('ALLOWANCE_CHANGED', 409));
  });

  await check(`TODAY ends with its Indian business day; STANDING resets each day and ends after its last day or when revoked (server time zone ${timeZone})`, async () => {
    const claimAt = async (w: any, when: Date, amount: number) => {
      w.clock.now = when;
      return w.prisma.$transaction((tx: any) => w.allowances.claim(tx, 'CTL', 'c1', amt(amount)));
    };
    const today = allowanceWorld({ allowances: [alAllowance({ kind: 'TODAY', endDate: date('2026-11-22') })] });
    assert.ok(await claimAt(today, ist('2026-11-22', '00:00'), 100), '00:00 IST, its first minute');
    assert.ok(await claimAt(today, ist('2026-11-22', '23:59'), 100), '23:59 IST, its last');
    assert.strictEqual(await claimAt(today, ist('2026-11-23', '00:00'), 100), null, '00:00 IST the next day: ended');

    const standing = allowanceWorld({ allowances: [alAllowance({ amountPerDay: amt(1000), endDate: date('2026-11-24') })] });
    const first = await claimAt(standing, ist('2026-11-22', '12:00'), 1000);
    assert.deepStrictEqual([first.amount.toString(), first.leftAfter.toString(), first.businessDate], ['1000', '0', '2026-11-22']);
    assert.strictEqual(await claimAt(standing, ist('2026-11-22', '23:59'), 1), null, 'used up today');
    assert.ok(await claimAt(standing, ist('2026-11-23', '00:00'), 1000), 'a new day, a new ₹1,000');
    assert.ok(await claimAt(standing, ist('2026-11-24', '23:59'), 1000), 'its last day');
    assert.strictEqual(await claimAt(standing, ist('2026-11-25', '00:00'), 1), null, 'after its last day');
    assert.deepStrictEqual(standing.state.days.map((d) => [d.businessDate.toISOString().slice(0, 10), d.used.toString()]), [['2026-11-22', '1000'], ['2026-11-23', '1000'], ['2026-11-24', '1000']]);

    const revoked = allowanceWorld({ allowances: [alAllowance()], orders: [alOrder({ id: 'o-src', status: OrderStatus.DELIVERED })] });
    await revoked.allowances.revoke(sup, 'CTL', 'al-1', { reason: 'Payment bounced' });
    assert.strictEqual(await claimAt(revoked, ist('2026-11-22', '12:30'), 1), null, 'revoked: nothing passes');
    assert.ok(!runsOn(alAllowance({ status: 'ENDED' }), '2026-11-22') && runsOn(alAllowance(), '2026-11-22') && !runsOn(alAllowance(), '2026-11-21'));
  });

  await check('The allowance list pages on the server with its filters in the database; change and revoke need a reason, only while it runs, audited on its bill', async () => {
    const w = allowanceWorld({
      allowances: [alAllowance()],
      days: [alDay('al-1', '2026-11-22', 1361)],
      orders: [alOrder({ id: 'o-src', orderNo: 'ORD-2026-0001', status: OrderStatus.DELIVERED })],
    });
    const page: any = await w.allowances.list('CTL', { page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc', customerId: 'c1', status: ['ACTIVE'] } as any);
    const args = w.state.lists[0];
    assert.deepStrictEqual(args.where, { AND: [{ companyId: 'CTL', customerId: 'c1' }, allowanceStatusWhere(['ACTIVE'], '2026-11-22')[0]] });
    assert.deepStrictEqual([args.orderBy, args.take], [[{ createdAt: 'desc' }, { id: 'desc' }], 26]);
    assert.deepStrictEqual(allowanceStatusWhere(['ENDED', 'REVOKED'], '2026-11-22'), [
      { status: 'ENDED' },
      { status: 'ACTIVE', endDate: { lt: date('2026-11-22') } },
      { status: 'REVOKED' },
    ]);
    assert.deepStrictEqual(
      [page.items[0].label, page.items[0].status, page.items[0].usedToday, page.items[0].leftToday, page.items[0].sourceOrderNo, page.pagination.totalItems],
      ['₹5,000.00 a day until revoked', 'ACTIVE', 1361, 3639, 'ORD-2026-0001', 1],
    );
    // Kind and the day it was given filter in the database too; the names come from the staff directory in one read
    const filtered: any = await w.allowances.list('CTL', { page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc', kind: ['STANDING'], from: '2026-11-01', to: '2026-11-22' } as any);
    assert.deepStrictEqual(w.state.lists[1].where, {
      companyId: 'CTL',
      kind: 'STANDING',
      createdAt: { gte: new Date('2026-10-31T18:30:00.000Z'), lt: new Date('2026-11-22T18:30:00.000Z') },
    });
    assert.deepStrictEqual([filtered.items[0].grantedByName, filtered.items[0].changedByName, filtered.items[0].revokedByName], ['Supervisor Asha', null, null]);
    assert.deepStrictEqual(namesOn({ grantedBy: 'a', changedBy: 'gone', revokedBy: null }, new Map([['a', 'Asha']])), { grantedByName: 'Asha', changedByName: null, revokedByName: null });

    await assert.rejects(w.allowances.change(sup, 'CTL', 'al-1', { amount: 8000, reason: '  ' }), errorIs('REASON_REQUIRED', 422));
    await assert.rejects(w.allowances.change(sup, 'CTL', 'al-1', { reason: 'More room' }), errorIs('NO_CHANGES', 400));
    await assert.rejects(w.allowances.change(sup, 'CTL', 'al-1', { endDate: '2026-11-21', reason: 'Shorter' }), errorIs('END_IN_PAST', 400));
    await assert.rejects(w.allowances.change(sup, 'FS', 'al-1', { amount: 8000, reason: 'More room' }), errorIs('ALLOWANCE_NOT_FOUND', 404));
    const changed: any = await w.allowances.change(sup, 'CTL', 'al-1', { amount: 8000, endDate: '2026-11-30', reason: 'More room' });
    assert.deepStrictEqual([changed.amountPerDay, changed.endDate, changed.leftToday, changed.changedBy, changed.changeReason], [8000, '2026-11-30', 6639, 'usr-sup', 'More room']);
    const audit = w.state.audits.slice(-1)[0];
    assert.deepStrictEqual(
      [audit.orderId, audit.fromStatus, audit.toStatus, audit.note],
      ['o-src', OrderStatus.DELIVERED, OrderStatus.DELIVERED, 'CREDIT_ALLOWANCE_CHANGED: Hotel Sea Pearl: ₹5,000.00 a day until revoked → ₹8,000.00 a day until 30 Nov 2026: More room'],
    );
    await assert.rejects(w.allowances.revoke(sup, 'CTL', 'al-1', {}), errorIs('REASON_REQUIRED', 422));
    const revoked: any = await w.allowances.revoke(sup, 'CTL', 'al-1', { reason: 'Payment bounced' });
    assert.deepStrictEqual([revoked.status, revoked.leftToday, revoked.revokedBy, revoked.revokeReason], ['REVOKED', 0, 'usr-sup', 'Payment bounced']);
    assert.strictEqual(w.notes().slice(-1)[0], 'CREDIT_ALLOWANCE_REVOKED: Hotel Sea Pearl: ₹8,000.00 a day until 30 Nov 2026 revoked: Payment bounced');
    await assert.rejects(w.allowances.change(sup, 'CTL', 'al-1', { amount: 9000, reason: 'Again' }), errorIs('ALLOWANCE_ENDED', 409));
    await assert.rejects(w.allowances.revoke(sup, 'CTL', 'al-1', { reason: 'Again' }), errorIs('ALLOWANCE_ENDED', 409));

    const todayOnly = allowanceWorld({ allowances: [alAllowance({ kind: 'TODAY', endDate: date('2026-11-22') })] });
    await assert.rejects(todayOnly.allowances.change(sup, 'CTL', 'al-1', { endDate: '2026-11-25', reason: 'Longer' }), errorIs('INVALID_END_DATE', 400));
    todayOnly.clock.now = ist('2026-11-23', '09:00');
    await assert.rejects(todayOnly.allowances.change(sup, 'CTL', 'al-1', { amount: 9000, reason: 'Again' }), errorIs('ALLOWANCE_ENDED', 409));
  });

  await check('GET /orders/credit-allowances/left: what is left today for order entry; nothing without a credit facility or a running allowance', async () => {
    const w = allowanceWorld({ allowances: [alAllowance()], days: [alDay('al-1', '2026-11-22', 2722)] });
    const left: any = await w.allowances.left('CTL', 'c1');
    assert.deepStrictEqual([left.creditFacility, left.leftToday, left.allowance.id, left.allowance.label], [true, 2278, 'al-1', '₹5,000.00 a day until revoked']);
    w.clock.now = ist('2026-11-23', '08:00');
    assert.strictEqual(((await w.allowances.left('CTL', 'c1')) as any).leftToday, 5000, 'a new day');
    const none = allowanceWorld({ allowances: [alAllowance()], customer: { creditLimit: amt(0), currentOutstanding: amt(0) } });
    assert.deepStrictEqual(await none.allowances.left('CTL', 'c1'), { customerId: 'c1', creditFacility: false, leftToday: 0, allowance: null });
    assert.deepStrictEqual(await allowanceWorld().allowances.left('CTL', 'c1'), { customerId: 'c1', creditFacility: true, leftToday: 0, allowance: null });
    await assert.rejects(w.allowances.left('CTL', 'c-other'), errorIs('CUSTOMER_NOT_FOUND', 404));
  });

  await check('Routes and permissions: the list for order:credit_override or order:credit_allowance_view, change and revoke for order:credit_override, the preview for order:create; only the approval takes an allowance', async () => {
    const meta = (m: string) => Reflect.getMetadata(PERMISSIONS_KEY, (OrdersController.prototype as any)[m]);
    const path = (m: string) => Reflect.getMetadata('path', (OrdersController.prototype as any)[m]);
    assert.strictEqual(PERMISSIONS.ORDER_CREDIT_ALLOWANCE_VIEW, 'order:credit_allowance_view');
    assert.deepStrictEqual(
      [['listCreditAllowances', 'credit-allowances'], ['creditAllowanceLeft', 'credit-allowances/left'], ['changeCreditAllowance', 'credit-allowances/:id'], ['revokeCreditAllowance', 'credit-allowances/:id/revoke'], ['approveCredit', ':id/credit/approve']].map(([m, p]) => [path(m), meta(m)]),
      [
        ['credit-allowances', ['order:credit_override', 'order:credit_allowance_view']],
        ['credit-allowances/left', ['order:create']],
        ['credit-allowances/:id', ['order:credit_override']],
        ['credit-allowances/:id/revoke', ['order:credit_override']],
        [':id/credit/approve', ['order:credit_override']],
      ].map(([p, m]) => [p, m]),
    );
    const md = ['order:read', 'order:credit_allowance_view'];
    assert.ok(holdsAnyPermission(md, meta('listCreditAllowances')), 'the MD reads the list');
    assert.ok(!holdsAnyPermission(md, meta('changeCreditAllowance')) && !holdsAnyPermission(md, meta('revokeCreditAllowance')), 'the MD cannot change or revoke');
    assert.ok(!holdsAnyPermission(['order:create', 'order:update'], meta('listCreditAllowances')), 'billing does not see the list');
    assert.ok(holdsAnyPermission(['*'], meta('changeCreditAllowance')), 'the supervisor through the wildcard');

    const { validate } = await import('class-validator');
    const { plainToInstance } = await import('class-transformer');
    const dto = await import('../src/modules/orders/dto/order.dto');
    const strict = { whitelist: true, forbidNonWhitelisted: true };
    const errors = async (cls: any, body: any) => (await validate(plainToInstance(cls, body), strict)).map((e) => e.property);
    assert.deepStrictEqual(await errors(dto.CreditApprovalDto, { note: 'Owner called', allowance: { kind: 'STANDING', amount: 5000, endDate: '2026-11-30' } }), []);
    assert.deepStrictEqual(await errors(dto.CreditApprovalDto, { note: 'Owner called', allowance: { kind: 'WEEKLY', amount: 0 } }), ['allowance']);
    assert.deepStrictEqual(await errors(dto.CreditApprovalDto, { note: 'Owner called', allowance: { kind: 'TODAY', amount: 5000, endDate: '22-11-2026' } }), ['allowance']);
    assert.deepStrictEqual(await errors(dto.CreditDecisionDto, { note: 'No', allowance: { kind: 'TODAY', amount: 5000 } }), ['allowance'], 'the rejection takes no allowance');
    assert.deepStrictEqual(await errors(dto.UpdateCreditAllowanceDto, { amount: 8000, endDate: null, reason: 'More room' }), []);
    assert.deepStrictEqual(await errors(dto.ListCreditAllowancesQueryDto, { status: 'ACTIVE,REVOKED' }), []);
    assert.deepStrictEqual(plainToInstance(dto.ListCreditAllowancesQueryDto, { status: 'ACTIVE,REVOKED' }).status, ['ACTIVE', 'REVOKED']);
    assert.deepStrictEqual(await errors(dto.ListCreditAllowancesQueryDto, { status: 'USED_UP' }), ['status']);
    assert.deepStrictEqual(await errors(dto.ListCreditAllowancesQueryDto, { kind: 'TODAY,STANDING', from: '2026-11-01', to: '2026-11-22' }), []);
    assert.deepStrictEqual(await errors(dto.ListCreditAllowancesQueryDto, { kind: 'WEEKLY', from: '22-11-2026' }), ['kind', 'from']);
    assert.deepStrictEqual(await errors(dto.CreditAllowanceLeftQueryDto, {}), ['customerId']);
  });

  await check('One migration carries the allowance (tables, the order\'s two columns, one live allowance per customer, CHECKs); the views count passes apart from overrides (D-C6)', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
    const handKept = sql.slice(sql.indexOf('-- Hand-kept'));
    for (const line of [
      'CREATE TYPE "CreditAllowanceKind" AS ENUM (\'TODAY\', \'STANDING\');',
      'CREATE TYPE "CreditAllowanceUseKind" AS ENUM (\'USE\', \'RETURN\');',
      'CREATE TABLE "credit_allowances" (',
      'CREATE TABLE "credit_allowance_days" (',
      'CREATE TABLE "credit_allowance_uses" (',
      '"creditAllowanceId" UUID,',
      '"creditAllowanceAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,',
      'CREATE UNIQUE INDEX "credit_allowance_days_allowanceId_businessDate_key" ON "credit_allowance_days"("allowanceId", "businessDate");',
      'CREATE UNIQUE INDEX "credit_allowance_uses_allowanceId_orderId_businessDate_kind_key" ON "credit_allowance_uses"("allowanceId", "orderId", "businessDate", "kind");',
      'CREATE INDEX "credit_allowances_companyId_customerId_createdAt_id_idx" ON "credit_allowances"("companyId", "customerId", "createdAt" DESC, "id" DESC);',
      'CREATE INDEX "credit_allowances_companyId_status_createdAt_id_idx" ON "credit_allowances"("companyId", "status", "createdAt" DESC, "id" DESC);',
    ]) assert.ok(sql.includes(line), line);
    for (const line of [
      'CREATE UNIQUE INDEX "credit_allowances_one_active_per_customer" ON "credit_allowances"("companyId", "customerId") WHERE "status" = \'ACTIVE\';',
      'ALTER TABLE "credit_allowances" ADD CONSTRAINT "credit_allowances_amount_positive" CHECK ("amountPerDay" > 0);',
      'ALTER TABLE "credit_allowance_days" ADD CONSTRAINT "credit_allowance_days_used_not_negative" CHECK ("used" >= 0);',
      'ALTER TABLE "credit_allowance_uses" ADD CONSTRAINT "credit_allowance_uses_amount_positive" CHECK ("amount" > 0);',
    ]) assert.ok(handKept.includes(line), `hand-kept: ${line}`);

    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    const analyticsOrders = /CREATE OR REPLACE VIEW v_analytics_orders AS([\s\S]*?);/.exec(views)![1];
    assert.match(analyticsOrders, /AS created_at,\n(\s+--[^\n]*\n)+\s+o\."creditAllowanceId"\s+AS credit_allowance_id,\n\s+o\."creditAllowanceAmount"\s+AS credit_allowance_amount,\n/);
    const overrides = /CREATE OR REPLACE VIEW v_analytics_credit_overrides AS([\s\S]*?);/.exec(views)![1];
    assert.match(overrides, /FROM credit_overrides c\nJOIN sales_orders o/, 'the override figures read override decisions only');
    const uses = /CREATE OR REPLACE VIEW v_analytics_credit_allowance_uses AS([\s\S]*?);/.exec(views)![1];
    for (const col of ['use_id', 'company_id', 'allowance_id', 'order_id', 'business_date', 'kind', 'amount', 'granting']) assert.match(uses, new RegExp(`AS ${col}\\b`));
    assert.match(views, /GRANT SELECT ON [^;]*v_analytics_credit_allowance_uses[^;]* TO choice_order_reader;/);
  });

  // --- Batch cost in the price guard (release 0.1.0 A6; choice-doc plans/0.1.0/S3-BUILD-CONTRACT.md section 4) -----------

  const { batchLineCosts, daysLeft, NO_BATCH_CHOICE } = await import('../src/modules/orders/batch-cost');
  const { InventoryReaderService } = await import('../src/infrastructure/readers/inventory-reader.service');
  const { reservationFields, toOrderView } = await import('../src/modules/orders/order-view.mapper');
  const bcDec = (v: number) => new Prisma.Decimal(v);
  const bcToday = businessToday();
  /** The Indian business date n days from today, as v_batch_costs gives expiry_date (YYYY-MM-DD). */
  const dayFrom = (n: number) => new Date(new Date(`${bcToday}T00:00:00.000Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
  const lot = (batchId: string, expiresIn: number, qtyFree: number, costRate: number, over: { itemId?: string; godownId?: string } = {}) => ({
    batchId,
    itemId: over.itemId ?? 'itm-oil',
    godownId: over.godownId ?? 'gdn-chk',
    expiryDate: dayFrom(expiresIn),
    qtyFree: bcDec(qtyFree),
    costRate: bcDec(costRate),
  });
  const oilLine = (quantity: number, over: Record<string, unknown> = {}) => ({ itemId: 'itm-oil', godownId: 'gdn-chk', quantity, ...over });
  const costOf = (lines: any[], lots: any[]) => batchLineCosts(lines, lots, bcToday).map((c) => (c === null ? null : c.toString()));

  /** The price check over fake readers: the lots inventory has, the procurement last cost (null = procurement down) and the item master's. */
  const guardWorld = (lots: any[], last: number | null = 66, master = 70) => {
    const reads: { batchCosts: unknown[][] } = { batchCosts: [] };
    const inventory: any = {
      findCatalogItems: async (ids: string[]) =>
        new Map(ids.map((id) => [id, { id, sku: id.toUpperCase(), name: id === 'itm-oil' ? 'Sunflower Oil 1L' : 'Basmati Rice 5kg', primaryUom: 'Nos', hsnCode: '1512', gstRate: bcDec(5), dormant: false, mrp: bcDec(150), uomPrecision: 0 }])),
      godownsIn: async (_c: string, ids: string[]) => new Set(ids),
      priceLevels: async () => BASE_LEVELS,
      itemPrices: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, { INSTITUTIONAL: bcDec(100) }])),
      itemCosts: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, bcDec(master)])),
      batchCosts: async (...args: unknown[]) => {
        reads.batchCosts.push(args);
        return lots;
      },
      orderReservedBatches: async () => [],
    };
    const customers: any = { customerPrices: NO_PRICES };
    const procurement: any = { lastCosts: async (_c: string, ids: string[]) => (last === null ? null : new Map(ids.map((id) => [id, bcDec(last)]))) };
    const prisma: any = { pricingSettings: { findUnique: async () => null } };
    return { pricing: new OrderPricingService(prisma, inventory, customers, procurement), reads };
  };
  const previewInput = (items: any[]) => ({ priceLevel: 'INSTITUTIONAL' as any, isInterState: false, items });

  await check('Batch cost (A6): a line across two batches is costed at their weighted cost, earliest expiry first; one read for every item', async () => {
    // 6 at 70 from the batch expiring first, then 4 at 80: (420 + 320) / 10 = 74, whatever order the view returns them in
    const lots = [lot('b-late', 90, 100, 80), lot('b-early', 30, 6, 70)];
    assert.deepStrictEqual(costOf([oilLine(10)], lots), ['74']);
    // Two lines of one item in one godown draw on what is left, as allocation does: the second line is not costed at 70 again
    assert.deepStrictEqual(costOf([oilLine(6), oilLine(4)], lots), ['70', '80']);
    // More than the batches hold: the rest at the last batch's rate. (6 × 70 + 194 × 80) / 200 = 79.7
    assert.deepStrictEqual(costOf([oilLine(200)], lots), ['79.7']);
    // The same expiry: the older batch first (batch ids are UUIDv7, so creation order, as allocation's createdAt)
    assert.deepStrictEqual(costOf([oilLine(5)], [lot('0193-b', 30, 5, 90), lot('0192-a', 30, 5, 60)]), ['60']);
    // Another godown's batches never cost a line sold from this one
    assert.deepStrictEqual(costOf([oilLine(5)], [lot('b-wm', 30, 50, 10, { godownId: 'gdn-wm' }), ...lots]), ['70']);

    const { pricing, reads } = guardWorld([...lots, lot('r-1', 60, 50, 300, { itemId: 'itm-rice' })]);
    const check = await pricing.check('CTL', 'cust-1', previewInput([
      { itemId: 'itm-oil', godownId: 'gdn-chk', quantity: 10, unitPrice: 100 },
      { itemId: 'itm-rice', godownId: 'gdn-chk', quantity: 2, unitPrice: 400 },
    ]));
    assert.deepStrictEqual(check.lines.map((l) => l.cost!.toString()), ['74', '300']);
    assert.deepStrictEqual(reads.batchCosts, [['CTL', ['itm-oil', 'itm-rice'], bcToday, []]], 'one read of v_batch_costs for the whole call, for today (no batch named: none chosen, none held)');
    // A preview line with no godown walks every godown of the book
    const anyGodown = await guardWorld([lot('b-wm', 10, 4, 50, { godownId: 'gdn-wm' }), ...lots]).pricing.check('CTL', 'cust-1', previewInput([{ itemId: 'itm-oil', quantity: 10, unitPrice: 100 }]));
    assert.strictEqual(anyGodown.lines[0].cost!.toString(), '62', '4 × 50 + 6 × 70');
  });

  await check('Batch cost (A6): an expired batch is skipped, and its expiry day counts as expired; the reader asks for unexpired, free stock', async () => {
    assert.strictEqual(daysLeft(dayFrom(0), bcToday), 0);
    assert.strictEqual(daysLeft(dayFrom(1), bcToday), 1);
    const lots = [lot('b-today', 0, 50, 10), lot('b-past', -5, 50, 5), lot('b-next', 1, 50, 90)];
    assert.deepStrictEqual(costOf([oilLine(10)], lots), ['90']);
    assert.deepStrictEqual(costOf([oilLine(10)], lots.slice(0, 2)), [null], 'only expired stock: no batch serves the line');

    // The read itself: one statement on v_batch_costs, by company, items and today's Indian date, the DATE kept as text
    const reader = new InventoryReaderService({ get: (_k: string, fallback?: string) => fallback } as any);
    const statements: { sql: string; params: unknown[] }[] = [];
    await (reader as any).pool.end();
    (reader as any).pool = {
      query: async (sql: string, params: unknown[]) => {
        statements.push({ sql, params });
        return { rows: [{ batch_id: 'b-1', item_id: 'itm-oil', godown_id: 'gdn-chk', batch_number: 'SO-551', lot: 2, expiry_date: '2027-03-31', qty_free: '12.000', cost_rate: '71.2500' }] };
      },
    };
    const read = await reader.batchCosts('CTL', ['itm-oil', 'itm-rice'], bcToday, ['b-chosen']);
    assert.strictEqual(statements.length, 1);
    const { sql, params } = statements[0];
    assert.match(sql, /FROM v_batch_costs/);
    // Unexpired stock with something free; a batch the line chose or the order holds (A7) comes whatever its stock or expiry
    assert.match(sql, /company_id = \$1 AND item_id = ANY\(\$2::uuid\[\]\)\s+AND \(\(expiry_date > \$3::date AND qty_free > 0\) OR batch_id = ANY\(\$4::uuid\[\]\)\)/);
    assert.match(sql, /expiry_date::text AS expiry_date/);
    assert.match(sql, /ORDER BY item_id, expiry_date, batch_id\s+LIMIT 2000/);
    assert.deepStrictEqual(params, ['CTL', ['itm-oil', 'itm-rice'], bcToday, ['b-chosen']]);
    assert.deepStrictEqual(read.map((b) => [b.batchId, b.batchNumber, b.lot, b.expiryDate, b.qtyFree.toString(), b.costRate.toString()]), [['b-1', 'SO-551', 2, '2027-03-31', '12', '71.25']]);
    assert.deepStrictEqual(await reader.batchCosts('CTL', [], bcToday), [], 'no items, no read');
    assert.strictEqual(statements.length, 1);
  });

  await check('Batch cost (A6): a batch with nothing free is skipped', () => {
    const lots = [lot('b-empty', 5, 0, 10), lot('b-short', 6, -2, 20), lot('b-ok', 20, 50, 60)];
    assert.deepStrictEqual(costOf([oilLine(10)], lots), ['60']);
    assert.deepStrictEqual(costOf([oilLine(10)], lots.slice(0, 2)), [null]);
  });

  await check('Batch cost (A6): with no batch in stock the cost falls back to v_item_last_cost, then v_item_cost, as before', async () => {
    const line = [{ itemId: 'itm-oil', godownId: 'gdn-chk', quantity: 10, unitPrice: 100 }];
    const costWith = async (lots: any[], last: number | null, master = 70) => (await guardWorld(lots, last, master).pricing.check('CTL', 'cust-1', previewInput(line))).lines[0].cost!.toString();
    assert.strictEqual(await costWith([], 66), '66', 'the last purchase cost');
    assert.strictEqual(await costWith([], 0), '70', 'no purchase yet: the item master');
    assert.strictEqual(await costWith([], null), '70', 'procurement down: the item master, billing goes on');
    assert.strictEqual(await costWith([lot('b-past', 0, 50, 10), lot('b-empty', 30, 0, 20)], 66), '66', 'expired and empty batches are no stock');
    assert.strictEqual(await costWith([lot('b-wm', 30, 50, 20, { godownId: 'gdn-wm' })], 66), '66', 'stock in another godown is no stock here');
    assert.strictEqual(await costWith([lot('b-1', 30, 50, 81)], 66), '81', 'a batch with stock wins over the last purchase cost');
  });

  await check("Batch cost (A6): A7's parameter (chosen batch, minimum shelf life) changes nothing by default", () => {
    const lots = [lot('b-late', 90, 100, 80), lot('b-early', 30, 6, 70), lot('b-mid', 45, 3, 75)];
    const plain = costOf([oilLine(10), oilLine(5)], lots);
    assert.deepStrictEqual(plain, ['72.5', '80'], '6 × 70 + 3 × 75 + 1 × 80, then 5 × 80');
    assert.deepStrictEqual(costOf([oilLine(10, { choice: NO_BATCH_CHOICE }), oilLine(5, { choice: NO_BATCH_CHOICE })], lots), plain);
    assert.deepStrictEqual(costOf([oilLine(10, { choice: { chosenBatchId: null, minShelfLifeDays: 0 } }), oilLine(5, { choice: { chosenBatchId: null, minShelfLifeDays: 0 } })], lots), plain);
    assert.ok(Object.isFrozen(NO_BATCH_CHOICE), 'the default cannot be changed by a caller');
    // The parameter is wired for A7: the chosen batch first, then the walk; a minimum shelf life skips the short batches
    assert.deepStrictEqual(costOf([oilLine(10, { choice: { chosenBatchId: 'b-late', minShelfLifeDays: 0 } })], lots), ['80'], 'the chosen batch covers the line');
    assert.deepStrictEqual(costOf([oilLine(10, { choice: { chosenBatchId: null, minShelfLifeDays: 40 } })], lots), ['78.5'], 'the 30-day batch skipped: 3 × 75 + 7 × 80');
  });

  await check('Batch cost (A6): no cost reaches a caller without pricing:cost_view, an order view, an order event or the stored order', async () => {
    // 6 at 71.1111 and 4 at 77.7777: 73.7777, a figure that appears nowhere else, so a leak cannot hide behind a coincidence
    const lots = [lot('b-early', 30, 6, 71.1111), lot('b-late', 90, 50, 77.7777)];
    const leaks = (value: unknown) => {
      const text = JSON.stringify(value);
      return /"cost"|"marginPct"|73\.77|73\.78|71\.11|77\.77/.test(text) ? text : null;
    };
    const { pricing } = guardWorld(lots);
    const customer = { customerId: 'cust-1', companyId: 'CTL', channel: 'INSTITUTIONAL', stateCode: '32', priceLevelCode: null, creditLimit: bcDec(0), currentOutstanding: bcDec(0), overdueAmount: bcDec(0), active: true };
    const customerReader: any = { getCreditSnapshot: async () => customer, customerPrices: NO_PRICES };
    const settings: any = { getSettings: async () => ({ companyStateCode: '32' }) };
    const line = { itemId: 'itm-oil', godownId: 'gdn-chk', quantity: 10, unitPrice: 70, rateReason: 'CUSTOMER_AGREED' };

    // The live preview: billing gets "below cost" and no figure; a cost holder gets the weighted cost
    const hold = new OrderPriceHoldService({} as any, {} as any, pricing, customerReader, {} as any, settings, {} as any);
    const billing: any = await hold.preview('CTL', { customerId: 'cust-1', items: [line] } as any, false);
    assert.strictEqual(leaks(billing), null, leaks(billing) ?? '');
    assert.strictEqual(billing.lines[0].belowCost, true, 'the flag still shows');
    assert.ok(billing.holdReasons.includes('Sunflower Oil 1L: ₹70.00 is below cost'), billing.holdReasons.join(' | '));
    const holder: any = await hold.preview('CTL', { customerId: 'cust-1', items: [line] } as any, true);
    assert.strictEqual(holder.lines[0].cost, 73.78, 'the cost holder sees the weighted batch cost');

    // What an order stores and what its events carry: priced lines, totals, hold reasons and the reservation fields
    const priced = await pricing.priceOrder({ companyId: 'CTL', customerId: 'cust-1', priceLevel: 'INSTITUTIONAL' as any, isInterState: false, discount: { amount: bcDec(0), reason: null, note: null } }, [line as any]);
    assert.strictEqual(priced.check.lines[0].cost!.toString(), '73.7777');
    for (const stored of [priced.lines, priced.totals, priced.check.holdReasons, priced.check.warnings, priced.check.missing]) assert.strictEqual(leaks(stored), null, leaks(stored) ?? '');

    // The supervisor's approval: the order view it answers with, the trail, the stored approval and every event it publishes
    const dec0 = bcDec(0);
    const order: any = {
      id: 'ord-a6', companyId: 'CTL', orderNo: 'ORD-2026-0601', invoiceNo: null, channel: 'INSTITUTIONAL', channelReason: null, seriesPrefix: 'CW', sisterCompany: null,
      customerId: 'cust-1', customerName: 'Hotel Sea Pearl', customerGstin: null, billingAgentId: 'usr-bil', billingOwnerId: null, inventoryCheckerId: null, priceLevel: 'INSTITUTIONAL',
      status: OrderStatus.PRICE_HOLD, priority: 'STANDARD', wantedBy: null, deliveryRequired: true, deliveryTripId: null, tripNumber: null, vehicleReg: null, tripStopPriority: null, tripDriverId: null,
      placeOfSupply: '32', isInterState: false, subtotal: bcDec(700), cgstAmount: bcDec(17.5), sgstAmount: bcDec(17.5), igstAmount: dec0, extraCharges: dec0, discountAmount: dec0, discountReason: null,
      discountNote: null, roundOff: dec0, grandTotal: bcDec(735), priceHoldReasons: priced.check.holdReasons, priceApproval: null, paymentMode: 'CREDIT', paymentReference: null, amountReceived: dec0,
      creditAmount: bcDec(735), creditStatus: null, creditReasons: [], creditRequestNote: null, creditOverrideApproved: false, creditOverrideBy: null, creditOverrideNote: null, creditApprovedAmount: null,
      creditAllowanceId: null, creditAllowanceAmount: dec0, receiptNo: null, invoicedAt: null, releasedAt: null, dueDate: null, discrepancyNote: null, discrepancyFlaggedAt: null, discrepancyReasons: [],
      recheckReason: null, recheckRequestedBy: null, recheckRequestedAt: null, deliveredAt: null, podReceiverName: null, podPhotoUrl: null, podNotes: null, deliveredByDriverId: null, cancelReason: null,
      cancelledAt: null, einvoice: null, ewayBill: null, tallyMasterId: null, createdAt: NOW, updatedAt: NOW,
      items: [{
        id: 'line-a6', orderId: 'ord-a6', ...priced.lines[0], batchId: null, verifiedQty: null, taxableAmount: priced.lines[0].taxableAmount, reservedQty: bcDec(10),
        isDiscrepancy: false, discrepancyReason: null, discrepancyNotes: null, loaded: false,
      }],
    };
    const published: any[] = [];
    const written: any[] = [];
    const lifecycle: any = {
      audit: async (_tx: any, ...rest: any[]) => written.push(rest),
      transition: async (_tx: any, o: any, next: string, _actor: any, note: string, data: any) => {
        written.push({ next, note, data });
        Object.assign(o, { status: next, ...data });
      },
      publish: async (_tx: any, type: string, key: string, payload: any) => published.push({ type, key, payload }),
    };
    const orders: any = {
      findOrThrow: async () => order,
      runCredit: async () => ({ hold: false, creditStatus: 'APPROVED', reasons: [], check: { ok: true } }),
      creditCovers: () => false,
      passUnderAllowance: async (_tx: any, credit: any) => ({ credit, claim: null }),
      submittedAfterPriceNote: () => 'SUBMITTED: Submitted to inventory',
      allowanceData: () => ({}),
      openCreditOverride: async () => undefined,
      publishRouting: async (_tx: any, row: any, reasons: string[]) => published.push({ type: 'routing', payload: { ...reservationFields(row), reasons } }),
    };
    const prisma: any = { $transaction: async (fn: any) => fn({ salesOrder: { findUniqueOrThrow: async () => order } }) };
    const approver = new OrderPriceHoldService(prisma, lifecycle, pricing, customerReader, orders, settings, {} as any);
    const answer = await approver.approve({ id: 'usr-sup', role: 'SUPERVISOR' }, 'CTL', 'ord-a6', { note: 'Agreed with the MD' } as any);
    assert.strictEqual(answer.status, OrderStatus.PENDING_INVENTORY);
    assert.deepStrictEqual(published.map((p) => p.type), ['choice.order.price_approved', 'routing']);
    for (const [what, value] of [['order view', answer], ['events', published], ['trail and stored fields', written], ['order view mapper', toOrderView(order)]] as const) {
      assert.strictEqual(leaks(value), null, `${what}: ${leaks(value)}`);
    }
    assert.deepStrictEqual(order.priceApproval.lines, [{ itemId: 'itm-oil', rate: 70 }], 'the approval records the rate, never the cost');
    // The supervisor's review route (it needs pricing:cost_view) does carry it
    const review: any = await approver.review('CTL', 'ord-a6');
    assert.strictEqual(review.check.lines[0].cost, 73.78);
  });

  // --- Batch choice, wrong batch, minimum shelf life (release 0.1.0 A7; S3-BUILD-CONTRACT.md section 6) -------------------

  const { walkLines, batchLabel } = await import('../src/modules/orders/batch-cost');
  const { approvalCovers: covers7, approvalFor: approvalFor7, forViewer: forViewer7, priceCheckView: view7, NO_DISCOUNT: NO_DISCOUNT7 } = await import('../src/modules/orders/price-check');
  const { eventItems: eventItems7 } = await import('../src/modules/orders/order-view.mapper');
  const { OrderWorkflowService: Workflow7, reservationFailureNote } = await import('../src/modules/orders/order-workflow.service');
  const { CounterSalesService } = await import('../src/modules/orders/counter-sales.service');
  const { DiscrepancyReason } = await import('@prisma/client');
  const { DISCREPANCY_LABELS } = await import('../src/common/constants/business.constants');

  /** A lot as v_batch_costs gives it, with its number and lot (A7 names batches "SO-2 (lot 2)"). */
  const lot7 = (batchId: string, expiresIn: number, qtyFree: number, costRate: number, batchNumber: string, lotNo = 1, godownId = 'gdn-chk') => ({
    ...lot(batchId, expiresIn, qtyFree, costRate, { godownId }),
    batchNumber,
    lot: lotNo,
  });
  // 20 days left (short for a 30-day customer), 45 days, 90 days (lot 2 of SO-2), one expiring today, one in another godown
  const LOTS7 = [lot7('b-early', 20, 6, 70, 'SO-1'), lot7('b-mid', 45, 3, 75, 'SO-2'), lot7('b-late', 90, 100, 80, 'SO-2', 2), lot7('b-exp', 0, 9, 60, 'SO-0'), lot7('b-wm', 60, 50, 50, 'SO-7', 1, 'gdn-wm')];
  /** The price check over fake readers, recording each read; `held` is what the order already holds (v_order_reserved_batches). */
  const world7 = (lots: any[] = LOTS7, held: Array<{ orderItemId: string; batchId: string; reservedQty: number }> = []) => {
    const reads: { batchCosts: unknown[][]; reserved: unknown[][] } = { batchCosts: [], reserved: [] };
    const base = guardWorld(lots);
    const inventory = (base.pricing as any).inventory;
    inventory.batchCosts = async (...args: unknown[]) => {
      reads.batchCosts.push(args);
      return lots;
    };
    inventory.orderReservedBatches = async (...args: unknown[]) => {
      reads.reserved.push(args);
      return held.map((h) => ({ ...h, reservedQty: bcDec(h.reservedQty) }));
    };
    return { pricing: base.pricing, reads };
  };
  const walk7 = (lines: any[], lots: any[] = LOTS7, held = new Map<string, any>()) => walkLines(lines, lots, bcToday, held).map((w) => w.cost?.toString() ?? null);
  const oil7 = (quantity: number, chosenBatchId: string | null = null, minShelfLifeDays = 0) => ({ itemId: 'itm-oil', godownId: 'gdn-chk', quantity, choice: { chosenBatchId, minShelfLifeDays } });
  const priced7 = (over: Record<string, unknown> = {}) => ({ itemId: 'itm-oil', godownId: 'gdn-chk', quantity: 10, unitPrice: 100, ...over });
  const shortNote = 'Hotel takes it for a banquet this week';

  /** An order row as Prisma reads it, with its lines (OrderWithItems). */
  const order7 = (over: Record<string, any> = {}, items: Array<Record<string, any>> = [{}]) => {
    const d0 = bcDec(0);
    return {
      id: 'ord-a7', companyId: 'CTL', orderNo: 'ORD-2026-0701', invoiceNo: null, channel: 'INSTITUTIONAL', channelReason: null, seriesPrefix: 'CW', sisterCompany: null,
      customerId: 'cust-1', customerName: 'Hotel Sea Pearl', customerGstin: null, billingAgentId: 'usr-bil', billingOwnerId: null, inventoryCheckerId: null, priceLevel: 'INSTITUTIONAL',
      status: OrderStatus.PRICE_HOLD, priority: 'STANDARD', wantedBy: null, deliveryRequired: true, deliveryTripId: null, tripNumber: null, vehicleReg: null, tripStopPriority: null, tripDriverId: null,
      placeOfSupply: '32', isInterState: false, subtotal: bcDec(1000), cgstAmount: bcDec(25), sgstAmount: bcDec(25), igstAmount: d0, extraCharges: d0, discountAmount: d0, discountReason: null,
      discountNote: null, roundOff: d0, grandTotal: bcDec(1050), priceHoldReasons: [], priceApproval: null, minShelfLifeDays: 30, paymentMode: 'CREDIT', paymentReference: null, amountReceived: d0,
      creditAmount: bcDec(1050), creditStatus: null, creditReasons: [], creditRequestNote: null, creditOverrideApproved: false, creditOverrideBy: null, creditOverrideNote: null, creditApprovedAmount: null,
      creditAllowanceId: null, creditAllowanceAmount: d0, receiptNo: null, invoicedAt: null, releasedAt: null, dueDate: null, discrepancyNote: null, discrepancyFlaggedAt: null, discrepancyReasons: [],
      recheckReason: null, recheckRequestedBy: null, recheckRequestedAt: null, deliveredAt: null, podReceiverName: null, podPhotoUrl: null, podNotes: null, deliveredByDriverId: null, cancelReason: null,
      cancelledAt: null, einvoice: null, ewayBill: null, tallyMasterId: null, createdAt: NOW, updatedAt: NOW,
      ...over,
      items: items.map((i, n) => ({
        id: `line-${n + 1}`, orderId: 'ord-a7', itemId: 'itm-oil', sku: 'ITM-OIL', itemName: 'Sunflower Oil 1L', uom: 'Nos', hsnCode: '1512', godownId: 'gdn-chk', batchId: null,
        chosenBatchId: null, shelfNote: null, requestedQty: bcDec(10), verifiedQty: null, unitPrice: bcDec(100), listPrice: bcDec(100), priceSource: 'LEVEL', rateReason: null, rateNote: null,
        gstRate: bcDec(5), taxableAmount: bcDec(1000), cgstAmount: bcDec(25), sgstAmount: bcDec(25), igstAmount: d0, lineTotal: bcDec(1050), isDiscrepancy: false, discrepancyReason: null,
        discrepancyNotes: null, pickedBatchId: null, pickedBatchNumber: null, pickedLot: null, reservedQty: bcDec(10), loaded: false,
        ...i,
      })),
    } as any;
  };
  const refusedWith7 = async (run: () => Promise<unknown>, status: number, code: string, text?: RegExp) => {
    await assert.rejects(run, (e: any) => {
      const body = e.getResponse?.();
      assert.strictEqual(e.getStatus?.(), status, JSON.stringify(body));
      assert.strictEqual(body.error, code);
      if (text) assert.match(body.message, text);
      return true;
    });
  };

  await check('the order shows where it was delivered, as the phone gave it; nothing when it gave none', async () => {
    const at = '8.5241° N, 76.9366° E (±12 m)';
    assert.strictEqual((toOrderView(order7({ podGeo: at })) as any).podGeo, at);
    assert.strictEqual((toOrderView(order7({ podGeo: null })) as any).podGeo, null);
  });

  await check('A7 guard walk: the chosen batch first, then earliest expiry; a minimum skips short batches; the order\'s own reservation counts as free', async () => {
    assert.deepStrictEqual(walk7([oil7(10)]), ['72.5'], 'no choice: 6 × 70, 3 × 75, 1 × 80 (the batch expiring today and the other godown left out)');
    assert.deepStrictEqual(walk7([oil7(10, 'b-mid')]), ['72.5'], 'b-mid first (3 × 75), topped up from the earliest: 6 × 70, then 1 × 80');
    assert.deepStrictEqual(walk7([oil7(10, 'b-late')]), ['80'], 'the chosen lot covers the line');
    assert.deepStrictEqual(walk7([oil7(10, null, 30)]), ['78.5'], 'a 30-day minimum skips the 20-day batch: 3 × 75 + 7 × 80');
    assert.deepStrictEqual(walk7([oil7(10, 'b-early', 30)]), ['72.5'], 'a chosen short batch is still taken first: 6 × 70, then 3 × 75 and 1 × 80');
    // The order holds all 6 of b-early: inventory shows none free, allocation releases them first
    const held = LOTS7.map((l) => (l.batchId === 'b-early' ? { ...l, qtyFree: bcDec(0) } : l));
    assert.deepStrictEqual(walk7([oil7(10)], held), ['78.5'], 'without the order\'s own units, b-early looks empty');
    assert.deepStrictEqual(walk7([oil7(10)], held, new Map([['b-early', bcDec(6)]])), ['72.5'], 'with them added back, the walk is allocation\'s');
    assert.strictEqual(batchLabel('SO-2', 2), 'SO-2 (lot 2)');
    assert.strictEqual(batchLabel('SO-2', 1), 'SO-2');

    // Through the price check of a saved order: one reservation read, and the chosen and held batches named in the one batch read
    const w = world7(held, [{ orderItemId: 'line-1', batchId: 'b-early', reservedQty: 6 }]);
    const check = await w.pricing.check('CTL', 'cust-1', { priceLevel: 'INSTITUTIONAL' as any, isInterState: false, items: [priced7({ lineId: 'line-1', chosenBatchId: 'b-mid' })] }, 'ord-a7');
    assert.deepStrictEqual(w.reads.reserved, [['CTL', 'ord-a7']]);
    assert.deepStrictEqual(w.reads.batchCosts, [['CTL', ['itm-oil'], bcToday, ['b-mid', 'b-early']]]);
    assert.strictEqual(check.lines[0].cost!.toString(), '72.5');
    // A new order holds nothing: no reservation read
    const fresh = world7();
    await fresh.pricing.check('CTL', 'cust-1', { priceLevel: 'INSTITUTIONAL' as any, isInterState: false, items: [priced7()] });
    assert.deepStrictEqual(fresh.reads.reserved, []);
  });

  await check('A7 short shelf: a chosen batch under the customer\'s minimum needs a shelf note and holds the order ("short shelf life"); expired or misplaced choices are refused at submit', async () => {
    const { pricing } = world7();
    const run = (line: Record<string, unknown>, minShelfLifeDays = 30) => pricing.check('CTL', 'cust-1', { priceLevel: 'INSTITUTIONAL' as any, isInterState: false, minShelfLifeDays, items: [priced7(line)] });
    const noNote = await run({ chosenBatchId: 'b-early' });
    assert.deepStrictEqual(noNote.missing, ["Sunflower Oil 1L: batch SO-1 has 20 days left, under the customer's minimum of 30 days — give the reason for it (shelf note)"]);
    const held = await run({ chosenBatchId: 'b-early', shelfNote: shortNote });
    assert.deepStrictEqual(held.missing, []);
    assert.deepStrictEqual(held.holdReasons, ['Sunflower Oil 1L: short shelf life — batch SO-1 has 20 days left, the customer takes at least 30 days']);
    assert.ok(held.needsApproval && !covers7(null, held), 'held for the supervisor');
    const line: any = view7(forViewer7(held, false)).lines[0];
    assert.deepStrictEqual([line.chosenBatchId, line.chosenBatch, line.shelfNote, line.shortShelf, 'cost' in line], ['b-early', { batchId: 'b-early', label: 'SO-1', expiryDate: dayFrom(20), daysLeft: 20 }, shortNote, true, false]);
    // Enough days left, or no minimum: nothing to hold
    assert.deepStrictEqual([(await run({ chosenBatchId: 'b-late' })).needsApproval, (await run({ chosenBatchId: 'b-early' }, 0)).needsApproval], [false, false]);
    assert.strictEqual((await run({ chosenBatchId: 'b-late' })).lines[0].chosenBatch!.label, 'SO-2 (lot 2)');
    // Expired (the expiry day itself), or not this item at this godown: no note can fix it, so it is a reason still missing
    assert.deepStrictEqual((await run({ chosenBatchId: 'b-exp' })).missing, [`Sunflower Oil 1L: batch SO-0 expired on ${dayFrom(0).slice(8, 10)} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(dayFrom(0).slice(5, 7)) - 1]} ${dayFrom(0).slice(0, 4)}; expired stock cannot be sold — choose another batch`]);
    assert.deepStrictEqual((await run({ chosenBatchId: 'b-wm' })).missing, ['Sunflower Oil 1L: the chosen batch is not stock of this item at this godown — choose another batch']);
    assert.deepStrictEqual((await run({ chosenBatchId: 'b-nowhere' })).missing, ['Sunflower Oil 1L: the chosen batch is not stock of this item at this godown — choose another batch']);
    // The order route refuses a missing reason at submit (PRICE_REASON), as it does a missing rate reason
    const service = new OrdersService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await refusedWith7(async () => service.assertPriceReasons(noNote, 'ORD-2026-0701'), 400, 'PRICE_REASON', /shelf note/);
  });

  await check('A7 approval: it records shortShelf for the line and batch, so the order is not held again; a price-only approval or another batch is held', async () => {
    const { pricing } = world7();
    const order = order7({ status: OrderStatus.PRICE_HOLD }, [{ chosenBatchId: 'b-early', shelfNote: shortNote }]);
    const before = await pricing.checkSavedOrder(order);
    order.priceHoldReasons = before.holdReasons;
    assert.ok(before.lines[0].shortShelf && !covers7(order.priceApproval, before));
    assert.deepStrictEqual(reservationFields(order).items.map((i: any) => [i.chosenBatchId, i.shortShelfApproved]), [['b-early', false]], 'held: not approved yet');

    const published: any[] = [];
    const lifecycle: any = {
      audit: async () => undefined,
      transition: async (_tx: any, o: any, next: string, _a: any, _n: string, data: any) => Object.assign(o, { status: next, ...data }),
      publish: async (_tx: any, type: string, _k: string, payload: any) => published.push({ type, payload }),
    };
    const orders: any = {
      findOrThrow: async () => order,
      runCredit: async () => ({ hold: false, creditStatus: 'APPROVED', reasons: [], check: { ok: true } }),
      creditCovers: () => false,
      passUnderAllowance: async (_tx: any, credit: any) => ({ credit, claim: null }),
      submittedAfterPriceNote: () => 'SUBMITTED: after price approval',
      allowanceData: () => ({}),
      openCreditOverride: async () => undefined,
      publishRouting: async (_tx: any, row: any) => published.push({ type: 'choice.order.placed', payload: reservationFields(row) }),
    };
    const customerReader: any = { getCreditSnapshot: async () => ({ companyId: 'CTL', minShelfLifeDays: 30 }), customerPrices: NO_PRICES };
    const approver = new OrderPriceHoldService({ $transaction: async (fn: any) => fn({ salesOrder: { findUniqueOrThrow: async () => order } }) } as any, lifecycle, pricing, customerReader, orders, {} as any, {} as any);
    await approver.approve({ id: 'usr-sup', role: 'SUPERVISOR' }, 'CTL', 'ord-a7', { note: 'Banquet order, agreed' } as any);
    assert.deepStrictEqual(order.priceApproval.shortShelf, [{ orderItemId: 'line-1', batchId: 'b-early' }]);
    // The reservation fields the approval sends next carry the approval, so the godown may keep the short batch
    const placed = published.find((p) => p.type === 'choice.order.placed')!.payload;
    assert.deepStrictEqual([placed.minShelfLifeDays, placed.items[0].chosenBatchId, placed.items[0].shortShelfApproved], [30, 'b-early', true]);
    // No second hold for that batch on that line
    assert.ok(covers7(order.priceApproval, await pricing.checkSavedOrder(order)), 'the same batch again is covered');
    // A price-only approval, the same batch on another line, or another short batch on this line: held again
    assert.ok(!covers7({ ...order.priceApproval, shortShelf: [] }, before));
    const otherLine = await pricing.checkSavedOrder(order7({}, [{ id: 'line-2', chosenBatchId: 'b-early', shelfNote: shortNote }]));
    assert.ok(!covers7(order.priceApproval, otherLine));
    const otherBatch = await pricing.checkSavedOrder(order7({ minShelfLifeDays: 60 }, [{ chosenBatchId: 'b-mid', shelfNote: shortNote }]));
    assert.ok(otherBatch.lines[0].shortShelf && !covers7(order.priceApproval, otherBatch));
    assert.deepStrictEqual(approvalFor7(otherBatch, 'usr-sup', 'ok').shortShelf, [{ orderItemId: 'line-1', batchId: 'b-mid' }]);
  });

  await check('A7 reservation fields: placed, credit_hold and price_hold carry minShelfLifeDays and each line\'s chosenBatchId and shortShelfApproved; counter_completed carries the choice', async () => {
    const sent: any[] = [];
    const lifecycle: any = { publish: async (_tx: any, type: string, _k: string, payload: any) => sent.push({ type, payload }) };
    const service = new OrdersService({} as any, {} as any, {} as any, {} as any, lifecycle, {} as any, {} as any, {} as any);
    const approval = { by: 'usr-sup', at: NOW.toISOString(), note: 'ok', lines: [], discount: 0, shortShelf: [{ orderItemId: 'line-1', batchId: 'b-early' }] };
    for (const status of [OrderStatus.PENDING_INVENTORY, OrderStatus.CREDIT_HOLD, OrderStatus.PRICE_HOLD]) {
      await service.publishRouting(null as any, order7({ status, priceApproval: approval }, [{ chosenBatchId: 'b-early', shelfNote: shortNote }, { chosenBatchId: 'b-late' }, {}]), []);
    }
    assert.deepStrictEqual(sent.map((s) => s.type), ['choice.order.placed', 'choice.order.credit_hold', 'choice.order.price_hold']);
    for (const { payload } of sent) {
      assert.strictEqual(payload.minShelfLifeDays, 30);
      assert.deepStrictEqual(payload.items.map((i: any) => [i.orderItemId, i.chosenBatchId, i.shortShelfApproved]), [['line-1', 'b-early', true], ['line-2', 'b-late', false], ['line-3', null, false]]);
      assert.ok(payload.items.every((i: any) => !('batchId' in i)), 'the old exact pin is gone');
    }
    // The counter's items (counter_completed) name the choice too, so the counter takes that batch first
    assert.deepStrictEqual(eventItems7(order7({}, [{ chosenBatchId: 'b-late' }]).items), [{ orderItemId: 'line-1', itemId: 'itm-oil', godownId: 'gdn-chk', qty: 10, chosenBatchId: 'b-late' }]);
    const counter = readFileSync(join(process.cwd(), 'src', 'modules', 'orders', 'counter-sales.service.ts'), 'utf8');
    assert.match(counter, /items: eventItems\(row\.items\)/);
  });

  await check('A7 counter: an instant sale with a short chosen batch, or one only short stock could cover, is 409 SHELF_LIFE_SHORT before anything is written', async () => {
    const { pricing } = world7();
    const customer = { customerId: 'cust-1', companyId: 'CTL', name: 'Hotel Sea Pearl', active: true, channel: 'INSTITUTIONAL', priceLevelCode: null, stateCode: '32', sisterCompany: null, minShelfLifeDays: 30 };
    const counter = (c: any, lots: any[] = LOTS7) =>
      new CounterSalesService(
        { $transaction: async () => { throw new Error('nothing may be written'); } } as any,
        {} as any,
        {} as any,
        { getCreditSnapshot: async () => c } as any,
        {} as any,
        lots === LOTS7 ? pricing : world7(lots).pricing,
        { assertPriceReasons: () => { throw new Error('passed the shelf check'); } } as any,
        { getSettings: async () => ({ companyStateCode: '32' }) } as any,
        {} as any,
      );
    const sale = (line: Record<string, unknown>) => ({ order: { customerId: 'cust-1', priority: 'STANDARD', items: [priced7(line)] }, payment: { components: [] } }) as any;
    await refusedWith7(() => counter(customer).counterSale({ id: 'usr-bil', role: 'BILLING' }, 't', 'CTL', sale({ chosenBatchId: 'b-early', shelfNote: shortNote })), 409, 'SHELF_LIFE_SHORT', /Hotel Sea Pearl takes stock with at least 30 days of shelf life left\. Sunflower Oil 1L: batch SO-1 has 20 days left\./);
    // No choice, and only the 20-day batch holds stock: the godown would sell short stock, so the sale is refused
    await refusedWith7(() => counter(customer, [lot7('b-early', 20, 6, 70, 'SO-1')]).counterSale({ id: 'usr-bil', role: 'BILLING' }, 't', 'CTL', sale({ quantity: 5 })), 409, 'SHELF_LIFE_SHORT', /Sunflower Oil 1L: 5 Nos short of stock with that much left/);
    // Enough days left, or a customer with no minimum: the shelf check passes and the sale goes on (to the price reasons here)
    await assert.rejects(() => counter(customer).counterSale({ id: 'usr-bil', role: 'BILLING' }, 't', 'CTL', sale({ chosenBatchId: 'b-late' })), /passed the shelf check/);
    await assert.rejects(() => counter({ ...customer, minShelfLifeDays: 0 }).counterSale({ id: 'usr-bil', role: 'BILLING' }, 't', 'CTL', sale({ chosenBatchId: 'b-early' })), /passed the shelf check/);
  });

  await check('A7 "Use batch X": expired is 422 BATCH_EXPIRED; short needs the reason (400 SHELF_NOTE_REQUIRED), then resubmits for the supervisor\'s approval; "Pick batch Y again" resubmits as it was', async () => {
    const { pricing } = world7();
    const flagged = (picked: string | null, over: Record<string, any> = {}, line: Record<string, any> = {}) =>
      order7({ status: OrderStatus.DISCREPANCY_FLAGGED, ...over }, [
        { isDiscrepancy: true, discrepancyReason: DiscrepancyReason.WRONG_BATCH, verifiedQty: bcDec(0), pickedBatchId: picked, pickedBatchNumber: 'SO-x', pickedLot: 1, ...line },
        { chosenBatchId: 'b-late', verifiedQty: bcDec(10) },
      ]);
    const service7 = (order: any) => {
      const service = new OrdersService({ salesOrder: { findFirst: async () => order } } as any, {} as any, {} as any, {} as any, {} as any, pricing, {} as any, {} as any);
      const edits: any[] = [];
      (service as any).adjustOrder = async (_a: any, _t: string, companyId: string, orderId: string, dto: any) => {
        edits.push({ companyId, orderId, dto });
        return { edited: true };
      };
      return { service, edits };
    };
    const actor = { id: 'usr-bil', role: 'BILLING' };

    const expired = service7(flagged('b-exp'));
    await refusedWith7(() => expired.service.usePickedBatch(actor, 't', 'CTL', 'ord-a7', 'line-1', {}), 422, 'BATCH_EXPIRED', /batch SO-0 expired on .*; expired stock cannot be sold\. Ask the godown to pick the right batch again\./);
    assert.strictEqual(expired.edits.length, 0);

    const short = service7(flagged('b-early'));
    await refusedWith7(() => short.service.usePickedBatch(actor, 't', 'CTL', 'ord-a7', 'line-1', {}), 400, 'SHELF_NOTE_REQUIRED', /batch SO-1 has 20 days left, under Hotel Sea Pearl's minimum of 30 days\. Give the reason to sell it anyway/);
    assert.strictEqual(short.edits.length, 0);
    await short.service.usePickedBatch(actor, 't', 'CTL', 'ord-a7', 'line-1', { shelfNote: ` ${shortNote} ` });
    const [edit] = short.edits;
    assert.strictEqual(edit.dto.resubmitToInventory, true);
    assert.deepStrictEqual(edit.dto.adjustedItems.map((i: any) => [i.lineId, i.quantity, i.unitPrice, i.chosenBatchId, i.shelfNote]), [['line-1', 10, 100, 'b-early', shortNote], ['line-2', 10, 100, 'b-late', null]]);
    // The edit it makes holds the order for the supervisor: the short batch is an exception no approval covers yet
    const after = await pricing.priceOrder({ companyId: 'CTL', customerId: 'cust-1', priceLevel: 'INSTITUTIONAL' as any, isInterState: false, discount: NO_DISCOUNT7, minShelfLifeDays: 30, orderId: 'ord-a7' }, edit.dto.adjustedItems);
    assert.ok(after.check.lines[0].shortShelf && after.check.missing.length === 0 && !covers7(null, after.check));
    assert.strictEqual((short.service as any).routeAfterEdit(flagged('b-early'), { priceHeld: true, creditHold: false, toPick: 1, kept: 1, contentChanged: true, check: after.check, credit: {}, trip: null }).status, OrderStatus.PRICE_HOLD);

    // Enough days left: no note, straight back to the godown with the choice
    const fine = service7(flagged('b-late', {}, { pickedBatchNumber: 'SO-2', pickedLot: 2 }));
    await fine.service.usePickedBatch(actor, 't', 'CTL', 'ord-a7', 'line-1', { shelfNote: 'not needed' });
    assert.deepStrictEqual([fine.edits[0].dto.adjustedItems[0].chosenBatchId, fine.edits[0].dto.adjustedItems[0].shelfNote], ['b-late', null]);
    // The picked batch gone from this item and godown
    await refusedWith7(() => service7(flagged('b-wm')).service.usePickedBatch(actor, 't', 'CTL', 'ord-a7', 'line-1', {}), 409, 'CHOSEN_BATCH_GONE');

    // "Pick batch Y again": the lines as they are, the flagged one re-picked by the edit
    const again = service7(flagged('b-early'));
    await again.service.pickAgain(actor, 't', 'CTL', 'ord-a7', 'line-1');
    assert.deepStrictEqual(again.edits[0].dto.adjustedItems.map((i: any) => [i.lineId, i.chosenBatchId]), [['line-1', null], ['line-2', 'b-late']]);

    // Only a WRONG_BATCH line of an order waiting on billing
    await refusedWith7(() => service7(flagged('b-early', {}, { discrepancyReason: DiscrepancyReason.SHORTAGE })).service.pickAgain(actor, 't', 'CTL', 'ord-a7', 'line-1'), 409, 'NOT_WRONG_BATCH');
    await refusedWith7(() => service7(flagged('b-early')).service.pickAgain(actor, 't', 'CTL', 'ord-a7', 'line-9'), 404, 'LINE_NOT_FOUND');
    await refusedWith7(() => service7(flagged('b-early', { status: OrderStatus.VERIFIED })).service.usePickedBatch(actor, 't', 'CTL', 'ord-a7', 'line-1', {}), 409, 'ORDER_INVALID_STATE');

    // The routes: POST, order:update, as the edit
    for (const [method, path] of [['usePickedBatch', ':id/lines/:lineId/use-picked-batch'], ['pickAgain', ':id/lines/:lineId/pick-again']] as const) {
      assert.strictEqual(Reflect.getMetadata('path', OrdersController.prototype[method]), path);
      assert.strictEqual(Reflect.getMetadata('method', OrdersController.prototype[method]), 1, `${method} is POST`);
      assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, OrdersController.prototype[method]), [PERMISSIONS.ORDER_UPDATE]);
    }
  });

  await check('A7 edits: a changed batch choice re-picks the line, a changed shelf note alone is only saved, nothing changed keeps the pick', () => {
    const service = new OrdersService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any) as any;
    const line = (over: Record<string, unknown> = {}) => ({ lineId: 'line-1', itemId: 'itm-oil', itemName: 'Sunflower Oil 1L', uom: 'Nos', godownId: 'gdn-chk', requestedQty: bcDec(10), unitPrice: bcDec(100), chosenBatchId: null, shelfNote: null, ...over });
    const checkWith = (label: string | null) => ({ lines: [{ chosenBatch: label ? { label } : null }] });
    const chosen = service.planLineEdits(order7({ status: OrderStatus.PENDING_INVENTORY }), [line({ chosenBatchId: 'b-late' })], checkWith('SO-2 (lot 2)'));
    assert.deepStrictEqual([chosen.plans[0].reset, chosen.contentChanged, chosen.changes], [true, true, ['Sunflower Oil 1L: 10 Nos to re-pick, batch SO-2 (lot 2) chosen']]);
    const removed = service.planLineEdits(order7({}, [{ chosenBatchId: 'b-late' }]), [line()], checkWith(null));
    assert.deepStrictEqual([removed.plans[0].reset, removed.changes], [true, ['Sunflower Oil 1L: 10 Nos to re-pick, batch choice removed (earliest expiry)']]);
    const note = service.planLineEdits(order7({}, [{ chosenBatchId: 'b-early', shelfNote: 'old' }]), [line({ chosenBatchId: 'b-early', shelfNote: shortNote })], checkWith('SO-1'));
    assert.deepStrictEqual([note.plans[0].reset, note.contentChanged, note.changes], [false, false, ['Sunflower Oil 1L: shelf note changed']]);
    const same = service.planLineEdits(order7({}, [{ chosenBatchId: 'b-early', shelfNote: shortNote }]), [line({ chosenBatchId: 'b-early', shelfNote: shortNote })], checkWith('SO-1'));
    assert.deepStrictEqual([same.plans[0].reset, same.changes], [false, []]);
    // What an edit writes on a kept or re-picked line carries the choice; clearing a flag clears what the godown picked
    assert.deepStrictEqual(service.lineAmountsData({ ...line({ chosenBatchId: 'b-early', shelfNote: shortNote }), listPrice: null, priceSource: 'NONE', rateReason: null, rateNote: null, gstRate: bcDec(5), taxableAmount: bcDec(1), cgstAmount: bcDec(0), sgstAmount: bcDec(0), igstAmount: bcDec(0), lineTotal: bcDec(1) }).chosenBatchId, 'b-early');
    const reset = service.resetVerificationData(line());
    assert.deepStrictEqual([reset.pickedBatchId, reset.pickedBatchNumber, reset.pickedLot, reset.isDiscrepancy], [null, null, null, false]);
  });

  await check('A7 wrong batch: WRONG_BRAND_BATCH is now WRONG_BRAND and WRONG_BATCH is added; the godown\'s pick is kept on the line and named in the note', async () => {
    assert.deepStrictEqual(Object.values(DiscrepancyReason), ['DAMAGED', 'SHORTAGE', 'WRONG_BRAND', 'EXPIRED', 'WRONG_BATCH']);
    assert.deepStrictEqual([DISCREPANCY_LABELS.WRONG_BRAND, DISCREPANCY_LABELS.WRONG_BATCH, 'WRONG_BRAND_BATCH' in DISCREPANCY_LABELS], ['Wrong Brand Stored in Location', 'Wrong Batch Picked', false]);
    const order = order7({ status: OrderStatus.PENDING_INVENTORY }, [{}, { id: 'line-2' }, { id: 'line-3' }]);
    const updates: any[] = [];
    const moves: any[] = [];
    const prisma: any = {
      salesOrder: { findUnique: async () => order },
      $transaction: async (fn: any) => fn({ orderItem: { update: async (a: any) => updates.push(a) }, orderCheck: { upsert: async () => undefined }, orderIssue: { createMany: async () => ({ count: 1 }) } }),
    };
    const lifecycle: any = { transition: async (_tx: any, _o: any, next: string, _a: any, note: string, data: any) => moves.push({ next, note, data }) };
    const workflow = new Workflow7(prisma, lifecycle, {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    await workflow.handleInventoryDiscrepancy({
      orderId: 'ord-a7',
      flaggedBy: 'usr-godown',
      discrepancies: [
        { orderItemId: 'line-1', verifiedQty: 0, reason: 'WRONG_BATCH', pickedBatchId: 'b-x', pickedBatchNumber: 'SO-9', pickedLot: 2 },
        { orderItemId: 'line-2', verifiedQty: 7, reason: 'WRONG_BRAND', pickedBatchId: 'b-y', pickedBatchNumber: 'SO-8', pickedLot: 1 },
        // The old name is not read: a clean install has no producer that sends it
        { orderItemId: 'line-3', verifiedQty: 3, reason: 'WRONG_BRAND_BATCH' },
      ],
    });
    const data = (id: string) => updates.find((u) => u.where.id === id).data;
    assert.deepStrictEqual([data('line-1').discrepancyReason, data('line-1').pickedBatchId, data('line-1').pickedBatchNumber, data('line-1').pickedLot], ['WRONG_BATCH', 'b-x', 'SO-9', 2]);
    assert.deepStrictEqual([data('line-2').discrepancyReason, data('line-2').pickedBatchId], ['WRONG_BRAND', null], 'only a wrong batch keeps a pick');
    assert.strictEqual(data('line-3').discrepancyReason, 'SHORTAGE');
    assert.strictEqual(moves[0].next, OrderStatus.DISCREPANCY_FLAGGED);
    assert.match(moves[0].data.discrepancyNote, /Sunflower Oil 1L: requested 10, found 0 sound — Wrong Batch Picked \(picked SO-9 \(lot 2\)\)/);
    // The order view offers it as "Use batch X"
    const viewed: any = toOrderView(order7({}, [{ isDiscrepancy: true, discrepancyReason: 'WRONG_BATCH', pickedBatchId: 'b-x', pickedBatchNumber: 'SO-9', pickedLot: 2, chosenBatchId: 'b-late', shelfNote: null }]));
    assert.deepStrictEqual([viewed.items[0].pickedBatch, viewed.items[0].chosenBatchId, viewed.minShelfLifeDays], [{ batchId: 'b-x', batchNumber: 'SO-9', lot: 2, label: 'SO-9 (lot 2)' }, 'b-late', 30]);
  });

  await check('A flagged line keeps what the godown still holds for it, summed over the batches it is picked from', async () => {
    const order = order7({ status: OrderStatus.PENDING_INVENTORY }, [{}, { id: 'line-2' }]);
    const updates: any[] = [];
    const prisma: any = {
      salesOrder: { findUnique: async () => order },
      $transaction: async (fn: any) => fn({ orderItem: { update: async (a: any) => updates.push(a) }, orderCheck: { upsert: async () => undefined }, orderIssue: { createMany: async () => ({ count: 1 }) } }),
    };
    const workflow = new Workflow7(prisma, { transition: async () => undefined } as any, {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any);
    await workflow.handleInventoryDiscrepancy({
      orderId: 'ord-a7',
      flaggedBy: 'usr-godown',
      discrepancies: [
        // 10 asked: 3 + 4 flagged, the other 3 found sound (not in the event)
        { orderItemId: 'line-1', requestedQty: 3, verifiedQty: 0, shortageQty: 3, reason: 'WRONG_BATCH', notes: 'rack B', pickedBatchId: 'b-x', pickedBatchNumber: 'SO-9', pickedLot: 1 },
        { orderItemId: 'line-1', requestedQty: 4, verifiedQty: 3, shortageQty: 1, reason: 'SHORTAGE' },
        { orderItemId: 'line-2', requestedQty: 10, verifiedQty: 0, shortageQty: 10, reason: 'WRONG_BATCH', pickedBatchId: 'b-y', pickedBatchNumber: 'SO-8', pickedLot: 1 },
      ],
    });
    assert.deepStrictEqual(
      updates.map((u) => [u.where.id, Number(u.data.verifiedQty), Number(u.data.reservedQty), u.data.discrepancyReason, u.data.discrepancyNotes, u.data.pickedBatchId]),
      [['line-1', 6, 6, 'WRONG_BATCH', 'rack B', 'b-x'], ['line-2', 0, 0, 'WRONG_BATCH', null, 'b-y']],
    );
  });

  await check('A7 reservation failed: BATCH_EXPIRED, SHELF_LIFE_SHORT and CHOSEN_BATCH_UNAVAILABLE read in plain words on the draft; other codes keep the godown\'s message', async () => {
    const said = 'Sunflower Oil 1L: only 40 Nos with at least 30 days left at Main Godown; 10 short';
    assert.strictEqual(
      reservationFailureNote({ reason: said, reasonCode: 'SHELF_LIFE_SHORT' }),
      `Not enough stock has the customer's minimum shelf life left. ${said}. Choose a batch (one with fewer days left needs a reason and the supervisor’s approval) or cut the quantity, then submit again.`,
    );
    assert.strictEqual(reservationFailureNote({ reason: 'Batch SO-0 expired on 22 Nov 2026.', reasonCode: 'BATCH_EXPIRED' }), 'The chosen batch has expired, so it cannot be sold. Batch SO-0 expired on 22 Nov 2026. Choose another batch and submit again.');
    assert.match(reservationFailureNote({ reason: 'Batch SO-2 (lot 2) has no stock left', reasonCode: 'CHOSEN_BATCH_UNAVAILABLE' }), /^The chosen batch is no longer in stock, and no other batch covers the line\. Batch SO-2 \(lot 2\) has no stock left\. Choose another batch or cut the quantity, then submit again\.$/);
    assert.strictEqual(reservationFailureNote({ reason: 'Requested 10 but only 4 available', reasonCode: 'INSUFFICIENT_AVAILABLE_STOCK' }), 'Requested 10 but only 4 available');
    assert.strictEqual(reservationFailureNote({ reason: 'Requested 10 but only 4 available' }), 'Requested 10 but only 4 available');

    const order = order7({ status: OrderStatus.PENDING_INVENTORY });
    const moves: any[] = [];
    const prisma: any = {
      salesOrder: { findUnique: async () => order },
      $transaction: async (fn: any) => fn({ orderItem: { updateMany: async () => ({ count: 1 }) }, creditOverride: { updateMany: async () => ({ count: 0 }) } }),
    };
    const lifecycle: any = { transition: async (_tx: any, _o: any, next: string, _a: any, note: string, data: any) => moves.push({ next, note, data }), publish: async () => undefined };
    await new Workflow7(prisma, lifecycle, {} as any, {} as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any).handleReservationFailed({ orderId: 'ord-a7', reason: said, reasonCode: 'SHELF_LIFE_SHORT' });
    assert.strictEqual(moves[0].next, OrderStatus.DRAFT);
    assert.ok(moves[0].note.startsWith("RESERVATION_FAILED: Not enough stock has the customer's minimum shelf life left. "));
    assert.match(moves[0].data.discrepancyNote, /^Not enough stock has the customer's minimum shelf life left\. .*10 short\. Choose a batch/);
  });

  await check('A7 migration: the one init has the batch choice, the godown\'s pick, the order\'s minimum and the renamed reasons', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
    assert.ok(sql.includes(`CREATE TYPE "DiscrepancyReason" AS ENUM ('DAMAGED', 'SHORTAGE', 'WRONG_BRAND', 'EXPIRED', 'WRONG_BATCH');`));
    assert.ok(!sql.slice(sql.indexOf('-- CreateExtension')).includes('WRONG_BRAND_BATCH'), 'only the header names the old value');
    const table = (name: string) => new RegExp(`CREATE TABLE "${name}" \\(([\\s\\S]*?)\\n\\);`).exec(sql)![1];
    for (const column of ['"chosenBatchId" UUID,', '"shelfNote" TEXT,', '"pickedBatchId" UUID,', '"pickedBatchNumber" TEXT,', '"pickedLot" INTEGER,']) assert.ok(table('order_items').includes(column), column);
    assert.ok(table('sales_orders').includes('"minShelfLifeDays" INTEGER NOT NULL DEFAULT 0,'));
  });

  await check('A deactivated customer (P6 M3): the order preview and a credit allowance given or changed are 409 CUSTOMER_INACTIVE with the exact answer, unless the customer is already on the order being edited; revoking stays allowed', async () => {
    const inactive = (over: Record<string, any> = {}) => ({ customerId: 'cust-1', companyId: 'CTL', name: 'Hotel Sea Pearl', channel: 'INSTITUTIONAL', stateCode: '32', priceLevelCode: null, creditLimit: bcDec(0), currentOutstanding: bcDec(0), overdueAmount: bcDec(0), active: false, ...over });
    const { pricing } = guardWorld([lot('b-early', 30, 6, 71.1111)]);
    const saved = [
      { id: 'ord-mine', companyId: 'CTL', customerId: 'cust-1' },
      { id: 'ord-other-customer', companyId: 'CTL', customerId: 'cust-2' },
      { id: 'ord-other-book', companyId: 'FS', customerId: 'cust-1' },
    ];
    const asked: any[] = [];
    const prisma: any = { salesOrder: { findFirst: async ({ where }: any) => { asked.push(where); return saved.find((o) => o.id === where.id && o.companyId === where.companyId) ?? null; } } };
    const customerReader: any = { getCreditSnapshot: async () => inactive(), customerPrices: NO_PRICES };
    const settings: any = { getSettings: async () => ({ companyStateCode: '32' }) };
    const hold = new OrderPriceHoldService(prisma, {} as any, pricing, customerReader, {} as any, settings, {} as any);
    const line = { itemId: 'itm-oil', godownId: 'gdn-chk', quantity: 5, unitPrice: 100 };
    const preview = (extra: object) => hold.preview('CTL', { customerId: 'cust-1', items: [line], ...extra } as any, false);
    const answer = { error: 'CUSTOMER_INACTIVE', message: 'Hotel Sea Pearl is deactivated: reactivate the customer before billing them.', details: { customerId: 'cust-1' } };
    const isAnswer = (e: any) => { assert.strictEqual(e.getStatus(), 409); assert.deepStrictEqual(e.getResponse(), answer); return true; };
    // A new order, an order that is not found, another book's, and one for another customer: all refused alike
    await assert.rejects(preview({}), isAnswer);
    for (const orderId of ['ord-none', 'ord-other-book', 'ord-other-customer']) await assert.rejects(preview({ orderId }), isAnswer, orderId);
    // Already on the order being edited: previewed, as the edit itself allows
    const edited: any = await preview({ orderId: 'ord-mine' });
    assert.strictEqual(edited.lines.length, 1);
    assert.deepStrictEqual(asked[asked.length - 1], { id: 'ord-mine', companyId: 'CTL' });
    // An active customer needs no such read
    asked.length = 0;
    customerReader.getCreditSnapshot = async () => inactive({ active: true });
    await preview({});
    assert.deepStrictEqual(asked, []);

    // The body takes the order's id and checks it
    const { plainToInstance: toDto } = await import('class-transformer');
    const { validate: validateDto } = await import('class-validator');
    const { PricePreviewDto } = await import('../src/modules/orders/dto/order.dto');
    const dto = (orderId: unknown) => toDto(PricePreviewDto, { customerId: 'cust-1', orderId, items: [{ itemId: 'itm-oil', godownId: 'gdn-chk', quantity: 1, unitPrice: 1 }] });
    assert.ok(!(await validateDto(dto('ord-mine'))).some((e) => e.property === 'orderId'));
    assert.ok((await validateDto(dto("x' OR 1=1"))).some((e) => e.property === 'orderId'));

    // Giving an allowance while approving a credit hold: refused, nothing written; approving this bill only still goes
    const giving = allowanceWorld({ orders: [alOrder()], customer: { active: false } });
    const approve = (w: any, allowance?: any) => w.workflow.approveCredit(sup, 'CTL', 'o1', { note: 'Owner called', ...(allowance ? { allowance } : {}) });
    const given = (e: any) => { assert.strictEqual(e.getStatus(), 409); assert.deepStrictEqual(e.getResponse(), { error: 'CUSTOMER_INACTIVE', message: 'Hotel Sea Pearl is deactivated: reactivate the customer before giving them a credit allowance.', details: { customerId: 'c1' } }); return true; };
    await assert.rejects(approve(giving, { kind: 'TODAY', amount: 5000 }), given);
    assert.deepStrictEqual([giving.state.allowances.length, giving.order('o1').status], [0, OrderStatus.CREDIT_HOLD], 'nothing written');
    const plain: any = await approve(giving);
    assert.deepStrictEqual([plain.status, giving.state.allowances.length], [OrderStatus.PENDING_INVENTORY, 0], 'the bill alone may be approved');

    // Changing one: refused, nothing written; revoking it: allowed
    const running = allowanceWorld({ allowances: [alAllowance()], orders: [alOrder({ id: 'o-src', status: OrderStatus.DELIVERED })], customer: { active: false } });
    await assert.rejects(running.allowances.change(sup, 'CTL', 'al-1', { amount: 8000, reason: 'More room' }), (e: any) => {
      assert.strictEqual(e.getStatus(), 409);
      assert.deepStrictEqual(e.getResponse(), { error: 'CUSTOMER_INACTIVE', message: 'Hotel Sea Pearl is deactivated: reactivate the customer before changing their credit allowance.', details: { customerId: 'c1' } });
      return true;
    });
    assert.strictEqual(running.state.allowances[0].amountPerDay.toString(), alAllowance().amountPerDay.toString(), 'nothing written');
    const revoked: any = await running.allowances.revoke(sup, 'CTL', 'al-1', { reason: 'Account closed' });
    assert.strictEqual(revoked.status, 'REVOKED');
    // An allowance that is not there is still 404, not an inactive customer
    await assert.rejects(running.allowances.change(sup, 'CTL', 'al-none', { amount: 1, reason: 'Nothing there' }), errorIs('ALLOWANCE_NOT_FOUND', 404));
  });

  // --- A9: invoice_rate_overridden at invoicing; A10: claim tags (S3-BUILD-CONTRACT.md 7.1, 7.3) ------------------------------

  const { invoiceRateLines } = await import('../src/modules/orders/price-check');
  const { OrderWorkflowService: Workflow9 } = await import('../src/modules/orders/order-workflow.service');
  const { OrderLifecycleService: Lifecycle9 } = await import('../src/modules/orders/order-lifecycle.service');
  const { CounterSalesService: Counter9 } = await import('../src/modules/orders/counter-sales.service');
  const { OrderClaimsService } = await import('../src/modules/orders/order-claims.service');
  const { claimKey, isInvoicedSale, toOrderView: toOrderView9 } = await import('../src/modules/orders/order-view.mapper');
  const R = (n: number | string) => new Prisma.Decimal(n);
  const line9 = (over: Record<string, unknown> = {}) => ({
    id: 'oi-1', orderId: 'o9', itemId: 'item-1', itemName: 'Chicken Breast 2kg', unitPrice: R(560), listPrice: R(600), rateReason: 'BULK', rateNote: '40 cases',
    requestedQty: R(1), godownId: 'gdn-chk', chosenBatchId: null,
    ...over,
  });

  await check('A9 lines: off the list or customer rate , or with no list price; at the rate is not (compared at 4 decimals); the reason and the approving supervisor', () => {
    const lines = invoiceRateLines(
      [
        line9(),
        line9({ id: 'oi-2', itemId: 'item-2', itemName: 'Oil 15L', unitPrice: R('600.00003'), listPrice: R(600), rateReason: null, rateNote: null }),
        line9({ id: 'oi-3', itemId: 'item-3', itemName: 'Milk', unitPrice: R(15), listPrice: R(15), rateReason: null, rateNote: null }),
        line9({ id: 'oi-4', itemId: 'item-4', itemName: 'Paneer', unitPrice: R(320), listPrice: null, rateReason: 'NO_LIST_PRICE', rateNote: null }),
        line9({ id: 'oi-5', itemId: 'item-5', itemName: 'Cheese', unitPrice: R(1250), listPrice: R(1180), rateReason: 'OTHER', rateNote: '  higher, customer agreed  ' }),
      ] as any,
      { by: 'usr-sup', lines: [{ itemId: 'item-1', rate: 560 }] },
    );
    assert.deepStrictEqual(lines, [
      { itemId: 'item-1', itemName: 'Chicken Breast 2kg', listRate: 600, billedRate: 560, reason: 'Bulk quantity: 40 cases', approvedBy: 'usr-sup' },
      { itemId: 'item-4', itemName: 'Paneer', listRate: null, billedRate: 320, reason: 'No list price yet', approvedBy: null },
      { itemId: 'item-5', itemName: 'Cheese', listRate: 1180, billedRate: 1250, reason: 'Other (note): higher, customer agreed', approvedBy: null },
    ]);
    // An approval at a higher rate than billed does not cover the line
    assert.strictEqual(invoiceRateLines([line9()] as any, { by: 'usr-sup', lines: [{ itemId: 'item-1', rate: 580 }] })[0].approvedBy, null);
    assert.deepStrictEqual(invoiceRateLines([line9({ unitPrice: R(600) })] as any, null), [], 'every line at its rate: no lines');
  });

  await check('A9 at the trip release: one event per newly invoiced order with off-rate lines, keyed rate:<orderId>, in the release transaction; none at the rate, on a re-release or for a cancelled order', async () => {
    const order = (id: string, over: Record<string, unknown>) => ({
      id, orderNo: `ORD-${id}`, customerId: 'c1', customerName: 'Hotel Sea Pearl', companyId: 'CTL', status: OrderStatus.LOAD_CHECKED, releasedAt: null, paymentMode: 'CASH',
      invoiceNo: null, invoicedAt: null, invoiceDate: null, grandTotal: R(100), tripStopPriority: 1, priceApproval: { by: 'usr-sup', at: '', note: '', lines: [{ itemId: 'item-1', rate: 560 }], discount: 0, shortShelf: [] },
      items: [line9({ orderId: id })], ...over,
    });
    const rows = [
      order('o1', {}),
      order('o2', { items: [line9({ orderId: 'o2', unitPrice: R(600) })] }),
      // Back from the depot: already invoiced, out again: not an invoice
      order('o3', { status: OrderStatus.RETURNED_TO_DEPOT, releasedAt: new Date('2026-11-20T05:00:00.000Z'), invoiceNo: 'CW-3', invoicedAt: new Date('2026-11-20T05:00:00.000Z'), invoiceDate: new Date('2026-11-20T00:00:00.000Z') }),
      order('o4', { status: OrderStatus.CANCELLED }),
    ];
    const events: any[] = [];
    let inTx = false;
    const tx = {
      $queryRaw: async () => [],
      salesOrder: { updateMany: async () => ({ count: 1 }), findUniqueOrThrow: async (a: any) => ({ ...rows.find((r) => r.id === a.where.id)! }) },
      orderAuditLog: { create: async (a: any) => a.data },
    };
    const prisma = {
      salesOrder: { findMany: async () => rows.map((r) => ({ ...r })) },
      $transaction: async (fn: any) => { inTx = true; try { return await fn(tx); } finally { inTx = false; } },
    };
    const lifecycle = new Lifecycle9({ add: async (_tx: any, m: any) => { assert.ok(inTx, 'added inside the transaction'); events.push(m); } } as any);
    await new Workflow9(prisma as any, lifecycle, {} as any, { creditTermsOf: async () => new Map() } as any, {} as any, {} as any, {} as any, { isReleasing: async () => false } as any).handleTripReleased({
      tripId: 't9', tripNumber: 'TRIP-9', releasedBy: 'usr-dsp', releasedAt: '2026-11-30T19:00:00.000Z',
      orders: ['o1', 'o2', 'o3', 'o4'].map((id) => ({ orderId: id, invoiceNo: `CW-${id}`, grandTotal: 100 })),
    } as any);
    const rate = events.filter((e) => e.headers.eventType === KAFKA_EVENTS.ORDER_INVOICE_RATE_OVERRIDDEN);
    assert.deepStrictEqual(rate.map((e) => [e.topic, e.key]), [['order-lifecycle-events', 'rate:o1']]);
    const { eventType, timestamp, ...payload } = rate[0].value;
    assert.strictEqual(eventType, 'choice.order.invoice_rate_overridden');
    assert.ok(typeof timestamp === 'string');
    assert.deepStrictEqual(payload, {
      companyId: 'CTL', orderId: 'o1', orderNo: 'ORD-o1', invoiceNo: 'CW-o1', invoiceDate: '2026-12-01', customerId: 'c1', customerName: 'Hotel Sea Pearl',
      lines: [{ itemId: 'item-1', itemName: 'Chicken Breast 2kg', listRate: 600, billedRate: 560, reason: 'Bulk quantity: 40 cases', approvedBy: 'usr-sup' }],
      by: 'usr-dsp',
    });
    assert.ok(!JSON.stringify(rate[0].value).match(/cost/i), 'no cost in the event');
  });

  await check('A9 at the counter: the completion sends the off-rate lines with the invoice date; a counter sale at its rates sends none', async () => {
    const run = async (unitPrice: number) => {
      const events: any[] = [];
      const row = {
        id: 'o9', orderNo: 'ORD-9', companyId: 'CTL', customerId: 'c1', customerName: 'Walk-in', invoiceNo: 'CR-9', receiptNo: 'RCT-9', grandTotal: R(560), creditAmount: R(0),
        billingOwnerId: 'usr-bil', priceApproval: null, items: [line9({ unitPrice: R(unitPrice) })],
      };
      const tx = {
        salesOrder: {
          findUniqueOrThrow: async (a: any) => (a.select ? { invoicedAt: null, invoiceDate: null } : row),
          updateMany: async () => ({ count: 1 }),
        },
        orderAuditLog: { create: async (a: any) => a.data },
      };
      const lifecycle = new Lifecycle9({ add: async (_tx: any, m: any) => { events.push(m); } } as any);
      const service = new Counter9({ $transaction: async (fn: any) => fn(tx) } as any, {} as any, {} as any, {} as any, lifecycle, {} as any, {} as any, {} as any, {} as any);
      const cash = { components: [{ mode: 'CASH', amount: 560, reference: null }], paid: R(560), credit: R(0), cashComponent: R(560), cashTendered: R(560), change: R(0), paymentMode: 'CASH', paymentReference: null, receiptComponents: [] };
      await service.complete({ id: 'o9', orderNo: 'ORD-9', status: OrderStatus.VERIFIED, items: [] } as any, { id: 'usr-bil', role: 'BILLING' }, cash as any, { id: 'r9', receiptNo: 'RCT-9' }, { invoiceNo: 'CR-9', einvoice: null, ewayBill: null } as any, new Date('2026-11-21T19:00:00.000Z'), { name: 'Walk-in' } as any, 'COUNTER_COMPLETE');
      return events.filter((e) => e.headers.eventType === KAFKA_EVENTS.ORDER_INVOICE_RATE_OVERRIDDEN).map((e) => e.value);
    };
    const off = await run(560);
    assert.strictEqual(off.length, 1);
    assert.deepStrictEqual([off[0].invoiceNo, off[0].invoiceDate, off[0].by, off[0].lines[0].billedRate, off[0].lines[0].approvedBy], ['CR-9', '2026-11-22', 'usr-bil', 560, null]);
    assert.deepStrictEqual(await run(600), []);
  });

  await check('A9 is sent at invoicing only: the trip release and the counter completion publish it, never order entry, an edit, a submit or the price hold', () => {
    const dir = join(process.cwd(), 'src', 'modules', 'orders');
    const callers = ['orders.service.ts', 'order-price-hold.service.ts', 'order-workflow.service.ts', 'counter-sales.service.ts', 'tally-bring-in.service.ts', 'order-pricing.service.ts']
      .filter((f) => /publishInvoiceRates\(|ORDER_INVOICE_RATE_OVERRIDDEN/.test(readFileSync(join(dir, f), 'utf8')));
    assert.deepStrictEqual(callers.sort(), ['counter-sales.service.ts', 'order-workflow.service.ts']);
    assert.match(readFileSync(join(dir, 'order-workflow.service.ts'), 'utf8'), /if \(first\) await this\.lifecycle\.publishInvoiceRates\(tx, order, \{ invoiceNo, invoiceDate \}, actor\.id\);/);
  });

  // A10: claim tags
  const invoiced9 = (over: Record<string, unknown> = {}) => ({
    id: 'o10', orderNo: 'ORD-10', companyId: 'CTL', status: OrderStatus.DELIVERED, invoiceNo: 'CW-00010/26-27', invoicedAt: new Date('2026-11-21T19:00:00.000Z'), invoiceDate: new Date('2026-11-22T00:00:00.000Z'),
    releasedAt: new Date('2026-11-21T19:00:00.000Z'), customerId: 'c1', customerName: 'Hotel Sea Pearl', items: [line9({ id: 'oi-10', orderId: 'o10' }), line9({ id: 'oi-11', orderId: 'o10', itemId: 'item-2', itemName: 'Oil 15L' })],
    ...over,
  });
  const BRANDS9: Record<string, any> = {
    'brand-cf': { name: 'CHOICE FARMS', active: true, mergedInto: null },
    'brand-off': { name: 'OLD FARMS', active: false, mergedInto: null },
    'brand-dup': { name: 'Choice Farm', active: false, mergedInto: { brandId: 'brand-cf', name: 'CHOICE FARMS' } },
  };
  const claimWorld = (order: any, readers: { supplier?: { name: string; active: boolean } | null } = {}) => {
    const claims = new Map<string, any>();
    const audits: string[] = [];
    let inTx = false;
    const tx = {
      orderClaim: {
        findUnique: async (a: any) => (claims.has(a.where.id) ? { ...claims.get(a.where.id) } : null),
        upsert: async (a: any) => {
          assert.ok(inTx);
          const row = claims.has(a.where.id) ? { ...claims.get(a.where.id), ...a.update } : { ...a.create };
          claims.set(a.where.id, row);
          return { ...row };
        },
        deleteMany: async (a: any) => ({ count: claims.delete(a.where.id) ? 1 : 0 }),
      },
    };
    const prisma = { $transaction: async (fn: any) => { inTx = true; try { return await fn(tx); } finally { inTx = false; } } };
    const orders = { findOrThrow: async () => order };
    const lifecycle = { audit: async (_tx: any, _id: string, from: string, to: string, _a: any, note: string) => { assert.strictEqual(from, to); audits.push(note); } };
    // Any supplier of the directory, whether or not a receiving note led to it
    const procurement = { supplier: async () => (readers.supplier === undefined ? { name: 'Kerala Cold Chain Poultry', active: true } : readers.supplier), grnLineSuppliers: async () => [] };
    const inventory = { brand: async (id: string) => BRANDS9[id] ?? null };
    const service = new OrderClaimsService(prisma as any, orders as any, lifecycle as any, inventory as any, procurement as any);
    return { service, claims, audits, readers };
  };
  const bil = { id: 'usr-bil', role: 'BILLING' };

  await check('A10 tag: the whole sale (key order:<id>) and a line (key = the line id), audited CLAIM_TAGGED; a second tag replaces the first and says so; untag deletes it, audited CLAIM_UNTAGGED', async () => {
    const { service, claims, audits } = claimWorld(invoiced9());
    const whole: any = await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 1200, supplierId: 'sup-001', brandId: 'brand-cf', note: 'Scheme' } as any);
    assert.deepStrictEqual([whole.orderId, whole.orderItemId], ['o10', null]);
    assert.deepStrictEqual(
      { ...whole.claim, at: typeof whole.claim.at },
      { brandId: 'brand-cf', brand: 'CHOICE FARMS', supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry', expectedAmount: 1200, note: 'Scheme', by: 'usr-bil', at: 'string' },
    );
    const stored = claims.get('order:o10');
    assert.deepStrictEqual([stored.orderItemId, stored.companyId, stored.invoiceDate.toISOString()], [null, 'CTL', '2026-11-22T00:00:00.000Z']);
    const line: any = await service.tag(bil, 'CTL', 'o10', 'oi-11', { expectedAmount: 300 } as any);
    assert.deepStrictEqual([line.orderItemId, line.claim.supplierId, line.claim.supplierName, line.claim.brandId, line.claim.brand], ['oi-11', null, null, null, null]);
    assert.ok(claims.has('oi-11'));
    await service.tag(bil, 'CTL', 'o10', 'oi-11', { expectedAmount: 350, note: 'Damaged on arrival' } as any);
    assert.strictEqual(claims.get('oi-11').expectedAmount.toString(), '350');
    assert.deepStrictEqual(audits, [
      'CLAIM_TAGGED: CW-00010/26-27 (whole sale): ₹1,200.00 expected from Kerala Cold Chain Poultry / CHOICE FARMS; Scheme',
      'CLAIM_TAGGED: Oil 15L on CW-00010/26-27: ₹300.00 expected from supplier not named',
      'CLAIM_TAGGED: changed: Oil 15L on CW-00010/26-27: ₹350.00 expected from supplier not named; Damaged on arrival',
    ]);
    assert.deepStrictEqual(await service.untag(bil, 'CTL', 'o10', 'oi-11'), { orderId: 'o10', orderItemId: 'oi-11', claim: null });
    assert.ok(!claims.has('oi-11'));
    assert.strictEqual(audits[3], 'CLAIM_UNTAGGED: Oil 15L on CW-00010/26-27: ₹350.00 expected from supplier not named; Damaged on arrival');
    await assert.rejects(service.untag(bil, 'CTL', 'o10', 'oi-11'), (e: any) => e.getResponse().error === 'CLAIM_NOT_FOUND' && e.getStatus() === 404);
    assert.strictEqual(audits.length, 4, 'a refused untag writes no audit');
  });

  await check('A10 refusals: an order not invoiced (minted but not released, or cancelled) is 409 ORDER_NOT_INVOICED for tag, untag and the prefill; an unknown line is 404; an unknown supplier is 422 and nothing is written', async () => {
    for (const over of [{ releasedAt: null }, { invoiceNo: null, invoicedAt: null, invoiceDate: null, releasedAt: null, status: OrderStatus.VERIFIED }, { status: OrderStatus.CANCELLED }]) {
      const { service, claims } = claimWorld(invoiced9(over));
      await assert.rejects(service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10 } as any), (e: any) => e.getResponse().error === 'ORDER_NOT_INVOICED' && e.getStatus() === 409);
      await assert.rejects(service.untag(bil, 'CTL', 'o10', null), (e: any) => e.getResponse().error === 'ORDER_NOT_INVOICED');
      await assert.rejects(service.suggestion('CTL', 'o10', 'oi-10'), (e: any) => e.getResponse().error === 'ORDER_NOT_INVOICED');
      await assert.rejects(service.wholeSuggestion('CTL', 'o10'), (e: any) => e.getResponse().error === 'ORDER_NOT_INVOICED' && e.getStatus() === 409);
      assert.strictEqual(claims.size, 0);
    }
    const { service, claims, audits } = claimWorld(invoiced9(), { supplier: null });
    await assert.rejects(service.tag(bil, 'CTL', 'o10', 'oi-99', { expectedAmount: 10 } as any), (e: any) => e.getResponse().error === 'LINE_NOT_FOUND' && e.getStatus() === 404);
    await assert.rejects(service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10, supplierId: 'sup-gone' } as any), (e: any) => e.getResponse().error === 'SUPPLIER_NOT_FOUND' && e.getStatus() === 422);
    assert.deepStrictEqual([claims.size, audits.length], [0, 0]);
    assert.ok(isInvoicedSale(invoiced9() as any) && !isInvoicedSale(invoiced9({ releasedAt: null }) as any));
    assert.deepStrictEqual([claimKey('o10', null), claimKey('o10', 'oi-10')], ['order:o10', 'oi-10']);
  });

  await check('Stage stamps: the first SUBMITTED entry and the last VERIFIED one, each written with its trail entry, at its instant; no other entry stamps the order', async () => {
    const { OrderLifecycleService } = await import('../src/modules/orders/order-lifecycle.service');
    const row: any = { submittedAt: null, verifiedAt: null };
    let at = 0;
    const tx: any = {
      orderAuditLog: { create: async (a: any) => ({ ...a.data, timestamp: new Date(++at * 1000) }) },
      salesOrder: { updateMany: async (a: any) => { if (!('submittedAt' in a.where) || row.submittedAt === null) Object.assign(row, a.data); } },
    };
    const life = new OrderLifecycleService({} as any);
    const write = (note: string | null) => life.audit(tx, 'o1', OrderStatus.DRAFT, OrderStatus.PENDING_INVENTORY, { id: 'u', role: 'BILLING' }, note);
    const stamps = () => [row.submittedAt?.getTime() ?? null, row.verifiedAt?.getTime() ?? null];
    for (const note of ['PRICE_HELD: over the limit', null, 'Godown verified all lines; the order stays on price hold', 'RESUBMITTED: no']) await write(note);
    assert.deepStrictEqual(stamps(), [null, null]);
    await write('SUBMITTED: Submitted to inventory; stock reserved'); // 5
    await write('VERIFIED: All lines picked and verified'); // 6
    await write('SUBMITTED: again, after a rejection'); // 7
    await write('VERIFIED: Recheck (short): All lines picked and verified'); // 8
    await write('ASSIGNED_TO_VEHICLE: again');
    assert.deepStrictEqual(stamps(), [5000, 8000], 'a later submission keeps the first; a recheck moves the verification');
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    assert.match(views, /AS credit_allowance_amount,\n(?:\s+--[^\n]*\n)+\s+o\."submittedAt"\s+AS submitted_at,\n\s+o\."verifiedAt"\s+AS verified_at,\n\s+o\."releasedAt"\s+AS released_at,\n(?:\s+--[^\n]*\n)+\s+o\."tallyChangedAt"\s+AS changed_at,\n(?:\s+--[^\n]*\n)+\s+o\.channel\s+AS channel_key,\n\s+o\.status\s+AS status_key\nFROM sales_orders o;/);
    // 0.2.0 step 5-15 (Q16): no view filters on a ::text cast of the status; the order views a reader filters carry the raw keys
    assert.ok(!/status::text (IN|<>|=)/.test(views), 'every status filter is on the enum');
    for (const [view, keys] of [['v_analytics_order_lines', ['channel_key']], ['v_analytics_order_trail', ['from_status_key', 'to_status_key']], ['v_analytics_credit_overrides', ['status_key']]] as const) {
      const body = new RegExp(`CREATE OR REPLACE VIEW ${view} AS([\\s\\S]*?);`).exec(views)![1];
      for (const key of keys) assert.match(body, new RegExp(`AS ${key}\\nFROM|AS ${key},`), `${view}.${key}`);
    }
  });

  await check('P6 claim brand: an active brand of the list, its name kept with the tag; unknown (or a category), inactive and merged are 422, each saying which and, merged, what to choose; nothing is written; a tag without one keeps neither', async () => {
    const { service, claims, audits } = claimWorld(invoiced9());
    const refused = async (brandId: string, error: string, message: string, details: Record<string, unknown>) => {
      await assert.rejects(service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10, brandId } as any), (e: any) => {
        assert.deepStrictEqual([e.getStatus(), e.getResponse()], [422, { error, message, details }]);
        return true;
      });
    };
    await refused('brand-none', 'TAXON_NOT_FOUND', "brand-none is not one of the item master's brands.", { brandId: 'brand-none' });
    await refused('brand-off', 'TAXON_INACTIVE', 'The brand OLD FARMS is inactive: choose an active one.', { brandId: 'brand-off' });
    await refused('brand-dup', 'TAXON_MERGED', 'The brand Choice Farm was merged into CHOICE FARMS: choose CHOICE FARMS.', { brandId: 'brand-dup', mergedIntoId: 'brand-cf' });
    assert.deepStrictEqual([claims.size, audits.length], [0, 0]);
    await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10, brandId: 'brand-cf' } as any);
    assert.deepStrictEqual([claims.get('order:o10').brandId, claims.get('order:o10').brand], ['brand-cf', 'CHOICE FARMS']);
    await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10 } as any);
    assert.deepStrictEqual([claims.get('order:o10').brandId, claims.get('order:o10').brand], [null, null], 'a second tag replaces the first');
  });

  await check('P6 claim brand on an edit: the brand the claim already has is accepted and stays as stored when it was since merged, deactivated or is no longer in the list, with the supplier too; another brand must be active; another claim of the sale does not have it', async () => {
    const { service, claims, audits } = claimWorld(invoiced9());
    const was = { ...BRANDS9 };
    try {
      await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10, brandId: 'brand-cf' } as any);
      for (const [later, amount] of [
        [{ name: 'CHOICE FARMS', active: false, mergedInto: null }, 20],
        [{ name: 'CHOICE FARMS', active: false, mergedInto: { brandId: 'brand-new', name: 'CHOICE FOODS' } }, 30],
        [{ name: 'CHOICE FARMS LTD', active: true, mergedInto: null }, 40],
        [undefined, 50],
      ] as [any, number][]) {
        BRANDS9['brand-cf'] = later;
        const kept: any = await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: amount, brandId: 'brand-cf', note: 'Agreed' } as any);
        assert.deepStrictEqual([kept.claim.brandId, kept.claim.brand, kept.claim.expectedAmount], ['brand-cf', 'CHOICE FARMS', amount]);
      }
      BRANDS9['brand-cf'] = { name: 'CHOICE FARMS', active: false, mergedInto: { brandId: 'brand-new', name: 'CHOICE FOODS' } };
      const merged = (e: any) => e.getStatus() === 422 && e.getResponse().error === 'TAXON_MERGED' && e.getResponse().details.mergedIntoId === 'brand-new';
      // Another claim of the same sale never had it
      await assert.rejects(service.tag(bil, 'CTL', 'o10', 'oi-11', { expectedAmount: 5, brandId: 'brand-cf' } as any), merged);
      // A newly chosen brand must be active; a refused change leaves the claim as it was
      await assert.rejects(service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 99, brandId: 'brand-off' } as any), (e: any) => e.getStatus() === 422 && e.getResponse().error === 'TAXON_INACTIVE');
      assert.deepStrictEqual([claims.get('order:o10').brandId, claims.get('order:o10').expectedAmount.toString(), claims.size, audits.length], ['brand-cf', '50', 1, 5]);
      // Once it moved away it is a new choice
      await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 60 } as any);
      await assert.rejects(service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 60, brandId: 'brand-cf' } as any), merged);
    } finally {
      for (const key of Object.keys(BRANDS9)) delete BRANDS9[key];
      Object.assign(BRANDS9, was);
    }
  });

  await check('P6 claim supplier: any active one of the directory; a deactivated one is 422 SUPPLIER_INACTIVE on a new tag and on a change to it, and nothing is written; a claim keeps the one it has', async () => {
    const { service, claims, audits, readers } = claimWorld(invoiced9());
    const inactive = (e: any) => {
      assert.deepStrictEqual([e.getStatus(), e.getResponse()], [422, { error: 'SUPPLIER_INACTIVE', message: 'Old Traders is inactive: choose an active supplier.', details: { supplierId: 'sup-old' } }]);
      return true;
    };
    readers.supplier = { name: 'Old Traders', active: false };
    await assert.rejects(service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10, supplierId: 'sup-old' } as any), inactive);
    assert.deepStrictEqual([claims.size, audits.length], [0, 0]);
    // Tagged while it was active; deactivated since: the claim can be edited and keeps it
    readers.supplier = { name: 'Old Traders', active: true };
    await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 10, supplierId: 'sup-old' } as any);
    readers.supplier = { name: 'Old Traders', active: false };
    const kept: any = await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 25, supplierId: 'sup-old', note: 'Agreed' } as any);
    assert.deepStrictEqual([kept.claim.supplierId, kept.claim.supplierName, kept.claim.expectedAmount], ['sup-old', 'Old Traders', 25]);
    // Another claim of the same sale does not have it, and neither has this one once it moved away
    await assert.rejects(service.tag(bil, 'CTL', 'o10', 'oi-11', { expectedAmount: 10, supplierId: 'sup-old' } as any), inactive);
    readers.supplier = { name: 'Kerala Cold Chain Poultry', active: true };
    await service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 25, supplierId: 'sup-001' } as any);
    readers.supplier = { name: 'Old Traders', active: false };
    await assert.rejects(service.tag(bil, 'CTL', 'o10', null, { expectedAmount: 25, supplierId: 'sup-old' } as any), inactive);
    assert.deepStrictEqual([claims.get('order:o10').supplierId, claims.size, audits.length], ['sup-001', 1, 3]);
  });

  await check('A10 routes: tag, untag and the prefill need order:claim_tag; the body takes brandId, supplierId, expectedAmount (0.01 and up, 2 decimals) and note, and no brand text', async () => {
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const { ClaimTagDto } = await import('../src/modules/orders/dto/order.dto');
    for (const m of ['tagClaim', 'untagClaim', 'tagLineClaim', 'untagLineClaim', 'claimSuggestion', 'wholeClaimSuggestion']) {
      assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, (OrdersController.prototype as any)[m]), [PERMISSIONS.ORDER_CLAIM_TAG], m);
    }
    assert.strictEqual(PERMISSIONS.ORDER_CLAIM_TAG, 'order:claim_tag');
    const ok = plainToInstance(ClaimTagDto, { expectedAmount: '1200.50', brandId: 'brand-cf', supplierId: 'sup-001', note: ' Scheme ' });
    assert.deepStrictEqual(await validate(ok), []);
    assert.deepStrictEqual([ok.brandId, ok.note, ok.expectedAmount], ['brand-cf', 'Scheme', 1200.5]);
    const bad = plainToInstance(ClaimTagDto, { expectedAmount: 0, supplierId: "x' OR 1=1", brandId: "b' --", note: 'n'.repeat(501) });
    assert.deepStrictEqual((await validate(bad)).map((e) => e.property).sort(), ['brandId', 'expectedAmount', 'note', 'supplierId']);
    const text = plainToInstance(ClaimTagDto, { expectedAmount: 10, brand: 'CHOICE FARMS' });
    assert.deepStrictEqual((await validate(text, { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property), ['brand'], 'the name is never typed');
    assert.deepStrictEqual((await validate(plainToInstance(ClaimTagDto, { expectedAmount: 10.123 }))).map((e) => e.property), ['expectedAmount']);
    assert.deepStrictEqual((await validate(plainToInstance(ClaimTagDto, {}))).map((e) => e.property), ['expectedAmount']);
  });

  await check('A10 prefill: a lot transferred from the godown that received it names that receipt\'s supplier, through v_batch_origin and v_grn_line_suppliers; several suppliers give a list, latest first; opening stock counts as without a receipt', async () => {
    const asked: any = {};
    const world = (origins: any[], receipts: any[]) => {
      const inventory = {
        soldBatchesOfLine: async (companyId: string, orderId: string, orderItemId: string) => { asked.sold = [companyId, orderId, orderItemId]; return ['b-transferred', 'b-opening']; },
        batchOrigins: async (ids: string[]) => { asked.origins = ids; return origins; },
        itemBrands: async (ids: string[]) => { asked.brands = ids; return new Map([['item-1', { brandId: 'brand-cf', brand: 'CHOICE FARMS' }]]); },
      };
      const procurement = { grnLineSuppliers: async (companyId: string, ids: string[]) => { asked.receipts = [companyId, ids]; return receipts; } };
      return new OrderClaimsService({} as any, { findOrThrow: async () => invoiced9() } as any, {} as any, inventory as any, procurement as any);
    };
    // b-transferred came from Main Godown's lot by a transfer: v_batch_origin follows it back to that lot's receipt line gl-1
    const one: any = await world(
      [{ batchId: 'b-transferred', grnLineId: 'gl-1', origin: 'RECEIPT' }, { batchId: 'b-opening', grnLineId: null, origin: 'OPENING' }],
      [{ grnLineId: 'gl-1', grnId: 'grn-1', grnNo: 'GRN-00041/26-27', supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry', receivedOn: '2026-11-02' }],
    ).suggestion('CTL', 'o10', 'oi-10');
    assert.deepStrictEqual(asked, { sold: ['CTL', 'o10', 'oi-10'], origins: ['b-transferred', 'b-opening'], brands: ['item-1'], receipts: ['CTL', ['gl-1']] });
    assert.deepStrictEqual(one, {
      orderId: 'o10', orderItemId: 'oi-10', itemId: 'item-1', itemName: 'Chicken Breast 2kg', brandId: 'brand-cf', brand: 'CHOICE FARMS',
      supplier: { supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry' },
      suppliers: [{ supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry', receipts: [{ grnId: 'grn-1', grnNo: 'GRN-00041/26-27', receivedOn: '2026-11-02' }] }],
      lots: 2,
      lotsWithoutReceipt: 1,
    });
    const two: any = await world(
      [{ batchId: 'b-transferred', grnLineId: 'gl-1', origin: 'RECEIPT' }, { batchId: 'b-transferred', grnLineId: 'gl-2', origin: 'RECEIPT' }, { batchId: 'b-opening', grnLineId: 'gl-3', origin: 'RECEIPT' }],
      [
        { grnLineId: 'gl-1', grnId: 'grn-1', grnNo: 'GRN-1', supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry', receivedOn: '2026-11-02' },
        { grnLineId: 'gl-2', grnId: 'grn-2', grnNo: 'GRN-2', supplierId: 'sup-005', supplierName: 'Travancore Dairy', receivedOn: '2026-11-15' },
        { grnLineId: 'gl-3', grnId: 'grn-1', grnNo: 'GRN-1', supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry', receivedOn: '2026-11-02' },
      ],
    ).suggestion('CTL', 'o10', 'oi-10');
    assert.strictEqual(two.supplier, null, 'several suppliers: the caller chooses');
    assert.deepStrictEqual(two.suppliers.map((s: any) => [s.supplierId, s.receipts.map((r: any) => r.grnNo)]), [['sup-005', ['GRN-2']], ['sup-001', ['GRN-1']]]);
    assert.strictEqual(two.lotsWithoutReceipt, 0);
  });

  await check('A10 readers: the sold lots by order and line from v_sale_line_cost (batch_id only, no cost column), origins from v_batch_origin by batch_id, suppliers from v_grn_line_suppliers by grn_line_id, the brand and its id from v_analytics_items, a brand of the list from v_item_taxa, a supplier and whether it is active from v_supplier_directory', async () => {
    const { InventoryReaderService } = await import('../src/infrastructure/readers/inventory-reader.service');
    const { ProcurementReaderService } = await import('../src/infrastructure/readers/procurement-reader.service');
    const sql: Array<[string, unknown[]]> = [];
    const pool = (rows: any[]) => ({ query: async (q: string, p: unknown[]) => { sql.push([q.replace(/\s+/g, ' ').trim(), p]); return { rows }; } });
    const inv = new InventoryReaderService({ get: (_k: string, d?: string) => d } as any);
    (inv as any).pool = pool([{ batch_id: 'b1', grn_line_id: 'gl-1', origin: 'RECEIPT', item_id: 'item-1', brand_id: 'brand-cf', brand: 'CHOICE FARMS', name: 'Choice Farm', active: false, merged_into_id: 'brand-cf', merged_into_name: 'CHOICE FARMS' }]);
    assert.deepStrictEqual(await inv.soldBatchesOfLine('CTL', 'o10', 'oi-10'), ['b1']);
    assert.deepStrictEqual(await inv.batchOrigins(['b1']), [{ batchId: 'b1', grnLineId: 'gl-1', origin: 'RECEIPT' }]);
    assert.deepStrictEqual(await inv.batchOrigins([]), []);
    assert.deepStrictEqual(await inv.brand('brand-dup'), { name: 'Choice Farm', active: false, mergedInto: { brandId: 'brand-cf', name: 'CHOICE FARMS' } });
    assert.deepStrictEqual(await inv.soldBatchesOfOrder('CTL', 'o10'), ['b1']);
    assert.deepStrictEqual([...(await inv.itemBrands(['item-1', 'item-2']))], [['item-1', { brandId: 'brand-cf', brand: 'CHOICE FARMS' }]]);
    assert.deepStrictEqual([...(await inv.itemBrands([]))], []);
    const none = new InventoryReaderService({ get: (_k: string, d?: string) => d } as any);
    (none as any).pool = { query: async () => ({ rows: [{ item_id: 'item-9', brand_id: null, brand: null }] }) };
    assert.deepStrictEqual([...(await none.itemBrands(['item-9']))], [], 'an item with no brand is left out');
    (none as any).pool = { query: async () => ({ rows: [] }) };
    assert.strictEqual(await none.brand('category-1'), null);
    const proc = new ProcurementReaderService({ get: (_k: string, d?: string) => d } as any);
    (proc as any).pool = pool([{ grn_line_id: 'gl-1', grn_id: 'grn-1', grn_no: 'GRN-1', supplier_id: 'sup-001', supplier_name: 'Kerala', received_on: '2026-11-02', name: 'Kerala', active: false }]);
    assert.deepStrictEqual(await proc.grnLineSuppliers('CTL', ['gl-1']), [{ grnLineId: 'gl-1', grnId: 'grn-1', grnNo: 'GRN-1', supplierId: 'sup-001', supplierName: 'Kerala', receivedOn: '2026-11-02' }]);
    assert.deepStrictEqual(await proc.supplier('CTL', 'sup-001'), { name: 'Kerala', active: false });
    assert.deepStrictEqual(sql, [
      ['SELECT DISTINCT batch_id FROM v_sale_line_cost WHERE company_id = $1 AND order_id = $2 AND order_item_id = $3', ['CTL', 'o10', 'oi-10']],
      ['SELECT batch_id, grn_line_id, origin FROM v_batch_origin WHERE batch_id = ANY($1::uuid[])', [['b1']]],
      ["SELECT t.name, t.active, t.merged_into_id, s.name AS merged_into_name FROM v_item_taxa t LEFT JOIN v_item_taxa s ON s.taxon_id = t.merged_into_id WHERE t.taxon_id = $1 AND t.kind = 'BRAND'", ['brand-dup']],
      ['SELECT DISTINCT batch_id FROM v_sale_line_cost WHERE company_id = $1 AND order_id = $2', ['CTL', 'o10']],
      ['SELECT item_id, brand_id, brand FROM v_analytics_items WHERE item_id = ANY($1::uuid[])', [['item-1', 'item-2']]],
      ['SELECT grn_line_id, grn_id, grn_no, supplier_id, supplier_name, received_on FROM v_grn_line_suppliers WHERE grn_line_id = ANY($1::uuid[]) AND company_id = $2', [['gl-1'], 'CTL']],
      ['SELECT name, active FROM v_supplier_directory WHERE supplier_id = $1 AND company_id = $2', ['sup-001', 'CTL']],
    ]);
    // An outage is a clean 503, never a guess
    (proc as any).pool = { query: async () => { throw new Error('down'); } };
    await assert.rejects(proc.grnLineSuppliers('CTL', ['gl-1']), (e: any) => e.getResponse().error === 'DOWNSTREAM_UNAVAILABLE' && e.getStatus() === 503);
  });

  await check('A10 whole-sale prefill (GET /orders/:id/claim-suggestion): one call across every line, the lots of the order, their suppliers latest first, the brand only when every line shares it; the same shape as the per-line answer, with the line fields null', async () => {
    const asked: any = {};
    const FARMS = { brandId: 'brand-cf', brand: 'CHOICE FARMS' };
    const world = (brands: Map<string, { brandId: string; brand: string }>, receipts: any[]) => {
      const inventory = {
        soldBatchesOfOrder: async (companyId: string, orderId: string) => { asked.sold = [companyId, orderId]; return ['b-line-1', 'b-line-2a', 'b-line-2b']; },
        itemBrands: async (ids: string[]) => { asked.brands = ids; return brands; },
        batchOrigins: async (ids: string[]) => {
          asked.origins = ids;
          return [{ batchId: 'b-line-1', grnLineId: 'gl-1', origin: 'RECEIPT' }, { batchId: 'b-line-2a', grnLineId: 'gl-2', origin: 'RECEIPT' }, { batchId: 'b-line-2b', grnLineId: null, origin: 'OPENING' }];
        },
      };
      const procurement = { grnLineSuppliers: async (companyId: string, ids: string[]) => { asked.receipts = [companyId, ids]; return receipts; } };
      return new OrderClaimsService({} as any, { findOrThrow: async () => invoiced9() } as any, {} as any, inventory as any, procurement as any);
    };
    const two = [
      { grnLineId: 'gl-1', grnId: 'grn-1', grnNo: 'GRN-1', supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry', receivedOn: '2026-11-02' },
      { grnLineId: 'gl-2', grnId: 'grn-2', grnNo: 'GRN-2', supplierId: 'sup-002', supplierName: 'Southern Edible Oils', receivedOn: '2026-11-10' },
    ];
    // The two lines' items have different brands: no brand; two suppliers: a list, latest first, and no single supplier
    const mixed: any = await world(new Map([['item-1', FARMS], ['item-2', { brandId: 'brand-gw', brand: 'GOLD WINNER' }]]), two).wholeSuggestion('CTL', 'o10');
    assert.deepStrictEqual(asked, { sold: ['CTL', 'o10'], brands: ['item-1', 'item-2'], origins: ['b-line-1', 'b-line-2a', 'b-line-2b'], receipts: ['CTL', ['gl-1', 'gl-2']] });
    assert.deepStrictEqual(mixed, {
      orderId: 'o10', orderItemId: null, itemId: null, itemName: null, brandId: null, brand: null, supplier: null,
      suppliers: [
        { supplierId: 'sup-002', supplierName: 'Southern Edible Oils', receipts: [{ grnId: 'grn-2', grnNo: 'GRN-2', receivedOn: '2026-11-10' }] },
        { supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry', receipts: [{ grnId: 'grn-1', grnNo: 'GRN-1', receivedOn: '2026-11-02' }] },
      ],
      lots: 3,
      lotsWithoutReceipt: 1,
    });
    // Every line's item has the same brand, and one supplier: both are given
    const same: any = await world(new Map([['item-1', FARMS], ['item-2', { ...FARMS }]]), [two[0], { ...two[1], supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry' }]).wholeSuggestion('CTL', 'o10');
    assert.deepStrictEqual([same.brandId, same.brand, same.supplier, same.suppliers[0].receipts.map((r: any) => r.grnNo)], ['brand-cf', 'CHOICE FARMS', { supplierId: 'sup-001', supplierName: 'Kerala Cold Chain Poultry' }, ['GRN-2', 'GRN-1']]);
    // A line whose item has no brand: not every line shares one
    const part: any = await world(new Map([['item-1', FARMS]]), two).wholeSuggestion('CTL', 'o10');
    assert.deepStrictEqual([part.brandId, part.brand], [null, null]);
  });

  await check('A10 order view: claim on the order (the whole-sale tag) and on each line (its own tag), null when untagged; no cost', () => {
    const base = invoiced9();
    const order: any = order7({ id: 'o10', status: OrderStatus.DELIVERED, invoiceNo: base.invoiceNo, invoiceDate: base.invoiceDate, releasedAt: base.releasedAt }, [{ id: 'oi-10' }, { id: 'oi-11' }]);
    const tag = (id: string, orderItemId: string | null, amount: number) => ({ id, orderId: 'o10', orderItemId, companyId: 'CTL', invoiceDate: base.invoiceDate, brandId: null, brand: null, supplierId: null, supplierName: null, expectedAmount: R(amount), note: null, taggedBy: 'usr-bil', taggedAt: new Date('2026-11-23T05:00:00.000Z') });
    const view: any = toOrderView9(order, [tag('order:o10', null, 1200), tag('oi-11', 'oi-11', 300)] as any);
    assert.deepStrictEqual(view.claim, { brandId: null, brand: null, supplierId: null, supplierName: null, expectedAmount: 1200, note: null, by: 'usr-bil', at: '2026-11-23T05:00:00.000Z' });
    assert.deepStrictEqual(view.items.map((i: any) => [i.id, i.claim?.expectedAmount ?? null]), [['oi-10', null], ['oi-11', 300]]);
    const plain: any = toOrderView9(order);
    assert.deepStrictEqual([plain.claim, plain.items.map((i: any) => i.claim)], [null, [null, null]]);
  });

  await check('A10 migration and view: order_claims in the one init with its keyset and filter indexes (by brand on the id, none on the name) and two CHECKs; v_order_claims has exactly the contract columns, claim_key and then brand_id appended, granted to the reader', () => {
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8').replace(/\r/g, '');
    for (const line of [
      '"taggedAt" TIMESTAMPTZ(3) NOT NULL,',
      '"invoiceDate" DATE NOT NULL,',
      'CREATE INDEX "order_claims_companyId_invoiceDate_id_idx" ON "order_claims"("companyId", "invoiceDate", "id");',
      'CREATE INDEX "order_claims_companyId_supplierId_invoiceDate_id_idx" ON "order_claims"("companyId", "supplierId", "invoiceDate", "id");',
      'CREATE INDEX "order_claims_companyId_brandId_invoiceDate_id_idx" ON "order_claims"("companyId", "brandId", "invoiceDate", "id");',
      'CREATE INDEX "order_claims_orderId_idx" ON "order_claims"("orderId");',
      'CREATE INDEX "order_claims_companyId_taggedAt_id_idx" ON "order_claims"("companyId", "taggedAt", "id");',
      'CREATE INDEX "order_claims_companyId_supplierId_taggedAt_id_idx" ON "order_claims"("companyId", "supplierId", "taggedAt", "id");',
      'CREATE INDEX "order_claims_companyId_brandId_taggedAt_id_idx" ON "order_claims"("companyId", "brandId", "taggedAt", "id");',
      `ALTER TABLE "order_claims" ADD CONSTRAINT "order_claims_key" CHECK (("orderItemId" IS NOT NULL AND id = "orderItemId"::text) OR ("orderItemId" IS NULL AND id = 'order:' || "orderId"));`,
      'ALTER TABLE "order_claims" ADD CONSTRAINT "order_claims_expected_amount_positive" CHECK ("expectedAmount" > 0);',
    ]) assert.ok(sql.includes(line), line);
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\r/g, '');
    const body = /CREATE OR REPLACE VIEW v_order_claims AS\nSELECT\n([\s\S]*?)\nFROM order_claims c/.exec(views)![1];
    const columns = body.split('\n').map((l) => /AS (\w+),?$/.exec(l.trim())![1]);
    assert.deepStrictEqual(columns, [
      'order_id', 'order_item_id', 'company_id', 'invoice_no', 'invoice_date', 'customer_id', 'customer_name', 'item_id', 'item_name', 'brand',
      'supplier_id', 'supplier_name', 'expected_amount', 'note', 'tagged_by', 'tagged_at', 'claim_key', 'brand_id',
    ]);
    assert.ok(!/ON "order_claims"\([^)]*"brand"/.test(sql), 'no index on the name');
    assert.match(body, /c\."invoiceDate"\s+AS invoice_date/);
    assert.match(body, /c\.id\s+AS claim_key,\n\s+c\."brandId"\s+AS brand_id$/);
    assert.match(views, /GRANT SELECT ON v_order_claims TO choice_order_reader;/);
    // Analytics reads the tags live (no sweep): by invoice date, or "tagged between" on the company-led tag-time index (the only
    // tag-time index); both joins are LEFT JOINs so the totals drop them
    assert.ok(sql.includes('"order_claims_companyId_taggedAt_id_idx" ON "order_claims"("companyId", "taggedAt", "id")'), 'the company-led tag-time index exists');
    assert.ok(!sql.includes('"order_claims_taggedAt_id_idx"'), 'no tag-time index without the company');
    assert.ok(views.includes('FROM order_claims c\nLEFT JOIN sales_orders o ON o.id = c."orderId"\nLEFT JOIN order_items i ON i.id = c."orderItemId";'), 'both joins are LEFT JOINs');
    assert.doesNotMatch(body, /cost/i);
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();

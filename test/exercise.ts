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
import { lineAmounts, orderTotals } from '../src/common/utils/gst-calc.util';
import { PERMISSIONS_KEY } from '../src/common/decorators/permissions.decorator';
import { holdsAnyPermission } from '../src/common/guards/permissions.guard';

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
    const service = new OrdersService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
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

    const broken = new OrdersService({ salesOrder: { findMany: async () => { throw new Error('down'); } } } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    assert.deepStrictEqual(await broken.duplicateWarnings('CTL', { id: 'new', customerId: 'cust-1', items: [{ itemId: 'i1' }] }), []);
  });

  await check('POST /orders answers with warnings whatever the order became', async () => {
    let args: any;
    const prisma = { salesOrder: { findMany: async (a: any) => { args = a; return [{ ...candidate('0002', 0, ['i1']), createdAt: new Date(Date.now() - 5 * 3_600_000) }]; } } };
    const service = new OrdersService(prisma as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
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
    const service = new OrderPriceHoldService(prisma as any, {} as any, pricing as any, {} as any, {} as any, {} as any);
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
      count: async () => { calls.push('count'); return 30; },
    },
  });

  await check('GET /orders page 1: a total, limit + 1 rows read, and the nextCursor that continues after the last row', async () => {
    const calls: any[] = [];
    const rows = [orderRow('o3', '2026-11-09T03:00:00Z'), orderRow('o2', '2026-11-09T02:00:00Z'), orderRow('o1', '2026-11-09T01:00:00Z')];
    const service = new OrdersService(orderPrisma(rows, calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const res: any = await service.listOrders('CTL', { page: 1, limit: 2, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' } as any);
    assert.strictEqual(res.items.length, 2);
    assert.strictEqual(res.pagination.totalItems, 30);
    assert.strictEqual(calls[0].take, 3);
    assert.deepStrictEqual(calls[0].orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
    const decoded = JSON.parse(Buffer.from(res.nextCursor, 'base64url').toString('utf8'));
    assert.deepStrictEqual(decoded, { v: '2026-11-09T02:00:00.000Z', i: 'o2', s: 'createdAt', o: 'desc' });
  });

  await check('GET /orders?cursor=: keyset where after (createdAt, id), no COUNT, totalItems null, nextCursor null at the end', async () => {
    const calls: any[] = [];
    const service = new OrdersService(orderPrisma([orderRow('o1', '2026-11-09T01:00:00Z')], calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const cursor = Buffer.from(JSON.stringify({ v: '2026-11-09T02:00:00.000Z', i: 'o2', s: 'createdAt', o: 'desc' })).toString('base64url');
    const res: any = await service.listOrders('CTL', { page: 1, limit: 2, skip: 0, cursor, sortBy: 'createdAt', sortOrder: 'desc' } as any);
    assert.ok(!calls.includes('count'), 'no COUNT on the cursor path');
    assert.strictEqual(res.pagination.totalItems, null);
    assert.strictEqual(res.nextCursor, null);
    const [scope, after] = calls[0].where.AND;
    assert.strictEqual(scope.companyId, 'CTL');
    assert.deepStrictEqual(after.OR[0], { createdAt: { lt: new Date('2026-11-09T02:00:00.000Z') } });
    assert.deepStrictEqual(after.OR[1], { createdAt: new Date('2026-11-09T02:00:00.000Z'), id: { lt: 'o2' } });
  });

  await check('A cursor made for another sort is 400 INVALID_CURSOR; page and cursor together are 400 CURSOR_WITH_PAGE', async () => {
    const service = new OrdersService(orderPrisma([], []) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const cursor = Buffer.from(JSON.stringify({ v: 'ORD-1', i: 'o2', s: 'orderNo', o: 'desc' })).toString('base64url');
    await assert.rejects(service.listOrders('CTL', { page: 1, limit: 2, skip: 0, cursor, sortBy: 'createdAt', sortOrder: 'desc' } as any), (e: any) => e.response?.error === 'INVALID_CURSOR');
    const { plainToInstance } = await import('class-transformer');
    const { ListOrdersQueryDto } = await import('../src/modules/orders/dto/order.dto');
    assert.throws(() => plainToInstance(ListOrdersQueryDto, { page: '2', cursor }), (e: any) => e.response?.error === 'CURSOR_WITH_PAGE');
  });

  // --- B2: who checked or delivered an order, the delivery dates and late delivery on GET /orders ---------------------

  const { checkedByWhere, deliveredLateWhere, driverWhere, businessDaysBetween, CHECK_NOTE_PREFIXES, LATE_MAX_DAYS } = await import('../src/modules/orders/order-list-filters');
  const { isDeliveredLate } = await import('../src/modules/orders/order-view.mapper');
  const at = (iso: string) => new Date(iso);
  const day = (date: string) => new Date(`${date}T00:00:00.000Z`);

  await check('Late is delivered on a later IST day than wantedBy; no wantedBy is on time; not delivered is null', () => {
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-09T18:29:59.999Z'), wantedBy: day('2026-11-09') }), false, '23:59 IST on the wanted day');
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-09T18:30:00.000Z'), wantedBy: day('2026-11-09') }), true, '00:00 IST the day after');
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-08T20:00:00.000Z'), wantedBy: day('2026-11-09') }), false, '01:30 IST on the wanted day, 8 Nov in UTC');
    assert.strictEqual(isDeliveredLate({ deliveredAt: at('2026-11-12T05:00:00.000Z'), wantedBy: null }), false);
    assert.strictEqual(isDeliveredLate({ deliveredAt: null, wantedBy: day('2026-11-01') }), null);
  });

  await check('GET /orders?late= is one deliveredAt range per IST day: wanted by an earlier day (late), or that day, later or never (on time)', () => {
    const late: any = deliveredLateWhere(true, '2026-11-01', '2026-11-03');
    assert.strictEqual(late.OR.length, 3);
    assert.deepStrictEqual(late.OR[0], { deliveredAt: { gte: at('2026-10-31T18:30:00.000Z'), lt: at('2026-11-01T18:30:00.000Z') }, wantedBy: { lt: day('2026-11-01') } });
    assert.deepStrictEqual(late.OR[2], { deliveredAt: { gte: at('2026-11-02T18:30:00.000Z'), lt: at('2026-11-03T18:30:00.000Z') }, wantedBy: { lt: day('2026-11-03') } });
    assert.deepStrictEqual(deliveredLateWhere(false, '2026-11-01', '2026-11-01'), {
      OR: [{ deliveredAt: { gte: at('2026-10-31T18:30:00.000Z'), lt: at('2026-11-01T18:30:00.000Z') }, OR: [{ wantedBy: null }, { wantedBy: { gte: day('2026-11-01') } }] }],
    });
    assert.deepStrictEqual(businessDaysBetween('2028-02-28', '2028-03-01'), ['2028-02-28', '2028-02-29', '2028-03-01']);
  });

  // The where clause read as PostgreSQL reads it: a comparison with NULL is never true
  const matches = (row: Record<string, Date | null>, where: any): boolean =>
    Object.entries(where).every(([key, cond]: [string, any]) => {
      if (key === 'OR') return cond.some((w: any) => matches(row, w));
      if (key === 'AND') return cond.every((w: any) => matches(row, w));
      const value = row[key];
      if (cond === null) return value === null;
      return Object.entries(cond).every(([op, bound]: [string, any]) => {
        if (value === null || value === undefined) return false;
        const [a, b] = [value.getTime(), bound.getTime()];
        if (op === 'gte') return a >= b;
        if (op === 'lt') return a < b;
        throw new Error(`no ${op} in the late clause`);
      });
    });

  await check('The late clause picks exactly the deliveries isDeliveredLate calls late, and late=false exactly the ones on time', async () => {
    const { businessDate } = await import('../src/common/utils/date.util');
    const rows: Record<string, Date | null>[] = [];
    const wanted = [null, ...businessDaysBetween('2026-10-29', '2026-11-07').map(day)];
    // Every 97 minutes from 28 Oct to 8 Nov (UTC), so deliveries land on both sides of every IST midnight
    for (let t = at('2026-10-28T00:00:00.000Z').getTime(); t < at('2026-11-08T00:00:00.000Z').getTime(); t += 97 * 60_000) {
      for (const wantedBy of wanted) rows.push({ deliveredAt: new Date(t), wantedBy });
    }
    for (const wantedBy of wanted) rows.push({ deliveredAt: null, wantedBy });
    const [from, to] = ['2026-11-01', '2026-11-04'];
    const inRange = (r: Record<string, Date | null>) => !!r.deliveredAt && businessDate(r.deliveredAt) >= from && businessDate(r.deliveredAt) <= to;
    const late = deliveredLateWhere(true, from, to);
    const onTime = deliveredLateWhere(false, from, to);
    let lateCount = 0;
    let onTimeCount = 0;
    for (const r of rows) {
      const rule = isDeliveredLate(r as any);
      assert.strictEqual(matches(r, late), inRange(r) && rule === true, `late: ${r.deliveredAt?.toISOString()} wanted ${r.wantedBy?.toISOString()}`);
      assert.strictEqual(matches(r, onTime), inRange(r) && rule === false, `on time: ${r.deliveredAt?.toISOString()} wanted ${r.wantedBy?.toISOString()}`);
      if (matches(r, late)) lateCount += 1;
      if (matches(r, onTime)) onTimeCount += 1;
    }
    assert.ok(lateCount > 0 && onTimeCount > 0, 'both sets are tried');
  });

  await check('late needs both delivery dates, in order, at most 366 days; the refusals say so in plain words', () => {
    assert.throws(() => deliveredLateWhere(true, '2026-11-01', undefined), (e: any) => e.response?.error === 'DELIVERED_DATES_REQUIRED' && /deliveredFrom and deliveredTo/.test(e.response.message));
    assert.throws(() => deliveredLateWhere(false), (e: any) => e.response?.error === 'DELIVERED_DATES_REQUIRED');
    assert.throws(() => deliveredLateWhere(true, '2026-11-02', '2026-11-01'), (e: any) => e.response?.error === 'INVALID_DATE_RANGE');
    assert.strictEqual(LATE_MAX_DAYS, 366);
    assert.strictEqual((deliveredLateWhere(true, '2025-11-02', '2026-11-02') as any).OR.length, 366);
    assert.throws(
      () => deliveredLateWhere(true, '2025-11-01', '2026-11-02'),
      (e: any) => e.response?.error === 'INVALID_DATE_RANGE' && /at most 366 days of delivery dates at a time; these dates cover 367 days$/.test(e.response.message),
    );
  });

  await check('GET /orders filters checkedBy, driverId, deliveredFrom/To and late in the database, beside the search', async () => {
    const calls: any[] = [];
    const service = new OrdersService(orderPrisma([], calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await service.listOrders('CTL', {
      page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc',
      search: 'ORD', checkedBy: 'usr-god', driverId: 'usr-drv', deliveredFrom: '2026-11-01', deliveredTo: '2026-11-03', late: true,
    } as any);
    const where = calls[0].where;
    assert.strictEqual(where.companyId, 'CTL');
    assert.deepStrictEqual(where.deliveredAt, { gte: at('2026-10-31T18:30:00.000Z'), lt: at('2026-11-03T18:30:00.000Z') });
    assert.strictEqual(where.OR.length, 3, 'the search keeps its own OR');
    assert.strictEqual(where.AND.length, 3);
    assert.deepStrictEqual(where.AND[0], { OR: [{ deliveredByDriverId: 'usr-drv' }, { deliveredByDriverId: null, tripDriverId: 'usr-drv' }] });
    assert.deepStrictEqual(where.AND[0], driverWhere('usr-drv'));
    assert.deepStrictEqual(where.AND[1], {
      OR: [
        { inventoryCheckerId: 'usr-god' },
        { auditLogs: { some: { actorId: 'usr-god', OR: [{ note: { startsWith: 'VERIFIED: ' } }, { note: { startsWith: 'DISCREPANCY_FLAGGED: ' } }] } } },
      ],
    });
    assert.deepStrictEqual(where.AND[1], checkedByWhere('usr-god'));
    assert.deepStrictEqual(where.AND[2], deliveredLateWhere(true, '2026-11-01', '2026-11-03'));
    assert.ok(calls.includes('count'), 'the page path still counts');

    const plain: any[] = [];
    await new OrdersService(orderPrisma([], plain) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { page: 1, limit: 25, skip: 0, sortBy: 'createdAt', sortOrder: 'desc' } as any);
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
    const res: any = await new OrdersService(orderPrisma(rows, []) as any, {} as any, {} as any, staff as any, {} as any, {} as any, {} as any).listOrders('CTL', query);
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
    const degraded: any = await new OrdersService(orderPrisma(rows, []) as any, {} as any, {} as any, down as any, {} as any, {} as any, {} as any).listOrders('CTL', query);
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
      salesOrder: { updateMany: async (a: any) => { updates.push(a.data); return { count: 1 }; } },
      orderAuditLog: { create: async (a: any) => { audits.push(a.data); return a.data; } },
      orderItem: { update: async () => undefined },
    };
    const prisma = { salesOrder: { findUnique: async () => current }, $transaction: async (fn: any) => fn(tx) };
    const workflow = new OrderWorkflowService(prisma as any, new OrderLifecycleService({ add: async () => undefined } as any), {} as any, {} as any, {} as any, {} as any);

    current = order(OrderStatus.PENDING_INVENTORY);
    await workflow.handleInventoryVerified({ orderId: 'o1', verifiedBy: 'usr-god' });
    current = order(OrderStatus.PENDING_INVENTORY);
    await workflow.handleInventoryDiscrepancy({ orderId: 'o1', flaggedBy: 'usr-god2', discrepancies: [{ orderItemId: 'l1', verifiedQty: 1, reason: 'SHORTAGE' }] });
    current = order(OrderStatus.OUT_FOR_DELIVERY);
    await workflow.handleDelivered({ tripId: 't1', orderId: 'o1', deliveredByDriverId: 'usr-drv', deliveredAt: '2026-11-10T05:00:00.000Z' });

    assert.deepStrictEqual(audits.map((a) => a.actorId), ['usr-god', 'usr-god2', 'usr-drv']);
    assert.ok(CHECK_NOTE_PREFIXES.some((p) => audits[0].note.startsWith(p)), audits[0].note);
    assert.ok(CHECK_NOTE_PREFIXES.some((p) => audits[1].note.startsWith(p)), audits[1].note);
    assert.ok(!CHECK_NOTE_PREFIXES.some((p) => audits[2].note.startsWith(p)), 'a delivery is not a check');
    assert.deepStrictEqual([updates[0].inventoryCheckerId, updates[1].inventoryCheckerId], ['usr-god', 'usr-god2']);
    assert.strictEqual(updates[2].deliveredByDriverId, 'usr-drv');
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
      salesOrder: { updateMany: async (a: any) => { Object.assign(current, a.data); return { count: 1 }; } },
      orderAuditLog: { create: async (a: any) => { audits.push(a.data); return a.data; } },
    };
    const prisma = {
      salesOrder: { findUnique: async () => ({ ...current }), findMany: async () => [{ ...current }] },
      orderItem: { updateMany: async () => undefined },
      $transaction: async (fn: any) => fn(tx),
    };
    const workflow = new Workflow(prisma as any, new Lifecycle({ add: async () => undefined } as any), {} as any, {} as any, {} as any, {} as any);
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
    const workflow = new Workflow({ salesOrder: { updateMany: async (a: any) => { calls.push(a); return { count: 2 }; } } } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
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
    const service = new OrdersService(orderPrisma(rows, calls) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const res: any = await service.listOrders('CTL', { page: 1, limit: 2, skip: 0, sortBy: 'deliveredAt', sortOrder: 'desc' } as any);
    assert.deepStrictEqual(calls[0].where, { companyId: 'CTL', deliveredAt: { not: null } });
    assert.deepStrictEqual(calls[0].orderBy, [{ deliveredAt: 'desc' }, { id: 'desc' }]);
    assert.deepStrictEqual(JSON.parse(Buffer.from(res.nextCursor, 'base64url').toString('utf8')), { v: '2026-11-10T05:00:00.000Z', i: 'o2', s: 'deliveredAt', o: 'desc' });

    const next: any[] = [];
    await new OrdersService(orderPrisma([], next) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { page: 1, limit: 2, skip: 0, cursor: res.nextCursor, sortBy: 'deliveredAt', sortOrder: 'desc' } as any);
    assert.deepStrictEqual(next[0].where.AND[1], { OR: [{ deliveredAt: { lt: at('2026-11-10T05:00:00.000Z') } }, { deliveredAt: at('2026-11-10T05:00:00.000Z'), id: { lt: 'o2' } }] }, 'no null branch');

    const ranged: any[] = [];
    await new OrdersService(orderPrisma([], ranged) as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any).listOrders('CTL', { page: 1, limit: 2, skip: 0, sortBy: 'deliveredAt', sortOrder: 'asc', deliveredFrom: '2026-11-10', deliveredTo: '2026-11-10' } as any);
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
      '"tripDriverId" TEXT,',
      'CREATE INDEX "sales_orders_companyId_deliveredAt_id_idx" ON "sales_orders"("companyId", "deliveredAt" DESC, "id" DESC);',
      'CREATE INDEX "sales_orders_companyId_deliveredByDriverId_deliveredAt_idx" ON "sales_orders"("companyId", "deliveredByDriverId", "deliveredAt" DESC);',
      'CREATE INDEX "sales_orders_companyId_tripDriverId_idx" ON "sales_orders"("companyId", "tripDriverId");',
      'CREATE INDEX "order_audit_logs_actorId_timestamp_idx" ON "order_audit_logs"("actorId", "timestamp");',
    ]) assert.ok(sql.includes(line), line);
    assert.ok(!sql.includes('"sales_orders_companyId_deliveredAt_idx"'), 'the (companyId, deliveredAt) index became (companyId, deliveredAt, id)');
    assert.ok(
      sql.trimEnd().endsWith(
        'CREATE INDEX "outbox_events_unpublished_topic_key_seq_idx" ON "outbox_events"("topic", "key", "seq") WHERE "publishedAt" IS NULL;\n' +
          'CREATE INDEX "sales_orders_companyId_invoicedAt_nulls_last_id_idx" ON "sales_orders"("companyId", "invoicedAt" DESC NULLS LAST, "id" DESC);',
      ),
      'the hand-kept indexes are kept',
    );
  });

  // --- Trip release reads its orders and credit days once -----------------------------------------------------------

  await check('trip_released reads every stop order in one IN query and credit days in one ANY read', async () => {
    const { OrderWorkflowService } = await import('../src/modules/orders/order-workflow.service');
    const finds: any[] = [];
    const creditReads: string[][] = [];
    const order = (id: string, customerId: string) => ({ id, orderNo: id, customerId, companyId: 'CTL', status: OrderStatus.LOAD_CHECKED, releasedAt: null, paymentMode: 'CREDIT', invoiceNo: null, invoicedAt: null, grandTotal: new Prisma.Decimal(100), items: [] });
    const prisma = {
      salesOrder: { findMany: async (a: any) => { finds.push(a); return [order('o1', 'c1'), order('o2', 'c2')]; }, findUnique: async () => { throw new Error('no per-stop read'); } },
      $transaction: async () => undefined,
    };
    const customers = { creditDaysOf: async (ids: string[]) => { creditReads.push(ids); return new Map([['c1', 15], ['c2', 30]]); }, getCreditSnapshot: async () => { throw new Error('no per-stop read'); } };
    const lifecycle = { canTransition: () => true };
    const service = new OrderWorkflowService(prisma as any, lifecycle as any, {} as any, customers as any, {} as any, {} as any);
    await service.handleTripReleased({ tripId: 't1', orders: [{ orderId: 'o1', invoiceNo: 'CW-1' }, { orderId: 'o2', invoiceNo: 'CW-2' }] });
    assert.strictEqual(finds.length, 1);
    assert.deepStrictEqual(finds[0].where, { id: { in: ['o1', 'o2'] } });
    assert.deepStrictEqual(creditReads, [['c1', 'c2']]);
  });

  // --- Stage 3: bring-in from Tally (docs/architecture/tally-bring-in-contract.md; demo bringIn.ts bringInSale) -------------

  const { TallyBringInService, voucherInstant, priceCheckNote, onAccountPayment, BRING_IN_REASONS } = await import('../src/modules/orders/tally-bring-in.service');
  const { OrderPricingService } = await import('../src/modules/orders/order-pricing.service');
  const { businessDate } = await import('../src/common/utils/date.util');

  /** A fake world: one customer, one item at 100 a unit (5% GST), 50 available at Main Godown, nothing used yet. */
  const bringInWorld = (over: { stock?: number; billRef?: string | null; docNo?: string | null } = {}) => {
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
          return rows.find((r) => r.invoiceNo === where.invoiceNo) ?? null;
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
      customerId: 'cust-1', code: 'C1', name: 'Hotel Sea Pearl', customerType: 'HORECA', gstin: null, stateCode: '32', defaultPriceLevel: 'INSTITUTIONAL',
      creditDays: 30, creditLimit: new Prisma.Decimal(0), currentOutstanding: new Prisma.Decimal(0), overdueAmount: new Prisma.Decimal(0), oldestOverdueDueDate: null,
      oldestOverdueRef: null, companyId: 'CTL', channel: 'INSTITUTIONAL', seriesPrefix: 'CW', ownerId: null, sisterCompany: null,
    };
    const customerReader: any = {
      getCreditSnapshot: async (id: string) => {
        if (id !== 'cust-1') throw new (require('@nestjs/common').NotFoundException)({ error: 'CUSTOMER_NOT_FOUND' });
        return customer;
      },
      customerPrices: async () => new Map(),
      billWithRef: async (_c: string, ref: string) => (ref === over.billRef ? { billRef: ref, orderId: null, opening: true } : null),
    };
    const item = { id: 'itm-oil', sku: 'OIL1', name: 'Sunflower Oil 1L', primaryUom: 'Nos', hsnCode: '1512', gstRate: new Prisma.Decimal(5), dormant: false, mrp: new Prisma.Decimal(150), uomPrecision: 0 };
    const inventory: any = {
      findCatalogItems: async (ids: string[]) => new Map(ids.filter((i) => i === item.id).map((i) => [i, item])),
      godownNames: async (_c: string, ids: string[]) => new Map(ids.filter((g) => g === 'gdn-chk').map((g) => [g, 'Main Godown'])),
      godownsIn: async (_c: string, ids: string[]) => new Set(ids.filter((g) => g === 'gdn-chk')),
      availableStock: async () => new Map([['itm-oil|gdn-chk', new Prisma.Decimal(over.stock ?? 50)]]),
      itemPrices: async () => new Map([['itm-oil', { INSTITUTIONAL: new Prisma.Decimal(100) }]]),
      itemCosts: async () => new Map([['itm-oil', new Prisma.Decimal(70)]]),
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
  const today = businessDate();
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
    await refusedWith(bringInWorld({ docNo: 'CW-07000/26-27' }).service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.NUMBER_USED);
    await refusedWith(bringInWorld({ billRef: 'CW-07000/26-27' }).service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.NUMBER_USED, /opening bill/);
    const w = bringInWorld();
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ customerId: 'cust-x' })), BRING_IN_REASONS.UNKNOWN_PARTY, /is not a customer in the app\. Add the customer first/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-x', godownId: 'gdn-chk', qty: 1, rate: 100 }] })), BRING_IN_REASONS.UNKNOWN_ITEM, /is not a product in the app/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 0, rate: 100 }] })), BRING_IN_REASONS.NO_QUANTITY, /this line of the Tally sale has no quantity/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 3, rate: 33.333 }] })), BRING_IN_REASONS.RATE_NOT_HELD, /is not quantity × a rate the app can hold/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 10, rate: 100, value: 1001 }] })), BRING_IN_REASONS.RATE_NOT_HELD);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ tallyTotal: 1049 })), BRING_IN_REASONS.TOTAL_DIFFERS, /The app's arithmetic gives .* Tally says .*the tax or round-off was changed there/);
    await refusedWith(bringInWorld({ stock: 4 }).service.bringIn(actor, 'tok', 'CTL', bringInDto()), BRING_IN_REASONS.STOCK_SHORT, /Tally has 10 Nos, but only 4 Nos is available at Main Godown\. Sort the stock out first/);
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ tallyOrigin: { masterId: 1, voucherNo: null, voucherDate: '2999-01-01' } })), BRING_IN_REASONS.FUTURE_DATE);
    assert.strictEqual(w.rows.length, 0);
    assert.strictEqual(w.mints.length, 0);
  });

  await check('Bring-in compares Tally\'s value as tally-sync now sends it: 100 for 3 Nos is not 3 × 33.33, 1000 for 10 × 100 is', async () => {
    const w = bringInWorld();
    // tally-sync sends rate = round2(|amount| / qty) and value = round2(|amount|) on every sale line (demo bringInSale)
    await refusedWith(w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 3, rate: 33.33, value: 100 }] })), BRING_IN_REASONS.RATE_NOT_HELD, /Tally's value .*100\.00 is not quantity × a rate the app can hold/);
    assert.deepStrictEqual(await w.service.bringIn(actor, 'tok', 'CTL', bringInDto({ dryRun: true, lines: [{ itemId: 'itm-oil', godownId: 'gdn-chk', qty: 10, rate: 100, value: 1000 }] })), { ok: true });
    assert.strictEqual(w.rows.length, 0);
  });

  await check('Keyset indexes: order list by invoicedAt has a NULLS LAST index; counter receipts sort completedAt as not nullable', () => {
    // The one migration (18 Nov 2026): the hand-kept keyset index is at the end of init
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8');
    assert.match(sql, /CREATE INDEX "sales_orders_companyId_invoicedAt_nulls_last_id_idx" ON "sales_orders"\("companyId", "invoicedAt" DESC NULLS LAST, "id" DESC\);/);
    assert.doesNotMatch(sql, /DROP INDEX/);
    const counter = readFileSync(join(process.cwd(), 'src', 'modules', 'orders', 'counter-sales.service.ts'), 'utf8');
    assert.match(counter, /where\.completedAt = dateRange\(query\.from, query\.to\) \?\? \{ not: null \};/);
    assert.match(counter, /nullable: false, date: true/);
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8');
    const sales = /CREATE OR REPLACE VIEW v_tally_sales AS([\s\S]*?);/.exec(views)![1];
    assert.match(sales, /o\."tallyMasterId"\s+AS tally_master_id,\s+--[^\n]*\n\s+o\."tallyBroughtInBy"\s+AS tally_brought_in_by\s+FROM sales_orders o/);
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
    const orders: any = { findOrThrow: async () => ({ id: 'ord-1', orderNo: 'ORD-2026-0099', status: OrderStatus.DRAFT, deliveryRequired: false, paymentComponents: null, tallyMasterId: 4711 }) };
    const service = new CounterSalesService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, orders, {} as any);
    await assert.rejects(service.counterComplete(actor, 'tok', 'CTL', 'ord-1', { components: [], creditAmount: 0 } as any), (e: any) => e.getResponse().error === 'BROUGHT_IN_FROM_TALLY');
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

  // Every GST rate the business uses (the owner, 18 Nov 2026), worked out by hand on one ₹10.10 line: half each as CGST and
  // SGST within the state, the whole as IGST across states, each rounded half up to the paisa
  await check('every GST rate, 0, 5, 12, 18, 28 and 40%, splits into CGST and SGST or IGST to the paisa', () => {
    assert.deepStrictEqual(GST_RATES, [0, 5, 12, 18, 28, 40]);
    const expected: Record<number, { half: string; igst: string }> = {
      0: { half: '0.00', igst: '0.00' },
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
    const totals = orderTotals(GST_RATES.map((rate) => lineAmounts(1, '10.10', rate, false)));
    const tax = Object.values(expected).reduce((s, e) => s.plus(e.half).plus(e.half), new Prisma.Decimal(0));
    assert.strictEqual(totals.cgstAmount.plus(totals.sgstAmount).toFixed(2), tax.toFixed(2));
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();

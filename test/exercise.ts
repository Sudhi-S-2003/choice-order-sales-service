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
    const sql = readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261110100000_nulls_last_keyset_indexes', 'migration.sql'), 'utf8');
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

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();

/**
 * 0.2.0 D2-47 on PostgreSQL itself, small: orders priced from the company settings snapshot (last known good).
 *  - The seller's state comes from the snapshot: a buyer in the same state is CGST and SGST per line, another state IGST.
 *  - Each order records the settings version it was priced under; a later settings change reaches new orders only.
 *  - Compliance down with a fresh snapshot: orders go on. A snapshot past 12 hours: 503 SETTINGS_UNAVAILABLE, no order.
 *
 * It fills the database it is given, so it refuses one that already has this service's tables. Run it against a throwaway
 * PostgreSQL 18 with SETTINGS_TEST_DATABASE_URL (npm run test:settings-orders-db; _wip-0.2.0/tools/run-db-suite.sh FRESH=1).
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { SettingsSnapshotReader, storeSettings } from '../src/common/settings/settings-snapshot';
import { lineAmounts } from '../src/common/utils/gst-calc.util';
import { ComplianceSettingsReaderService } from '../src/infrastructure/readers/compliance-settings-reader.service';
import { CreditAllowanceService } from '../src/modules/orders/credit-allowance.service';
import { OrderLifecycleService } from '../src/modules/orders/order-lifecycle.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { seedId } from '../prisma/seed-ids';

const tid = (name: string): string => seedId(`test:settings-orders:${name}`);
Logger.overrideLogger(false);

const url = process.env.SETTINGS_TEST_DATABASE_URL;
const amt = (n: number | string) => new Prisma.Decimal(n);
const actor = { id: tid('usr-bil'), role: 'BILLING' };
const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const HOUR = 3_600_000;
const codeOf = (e: any) => e?.getResponse?.().error ?? String(e?.message ?? e);

const customer = (id: string, stateCode: string): any => ({
  customerId: id, name: 'Test customer', gstin: null, stateCode, priceLevelCode: null, creditDays: 0, creditCycle: null, active: true, creditLimit: amt(0),
  currentOutstanding: amt(0), overdueAmount: amt(0), companyId: 'CTL', channel: 'INSTITUTIONAL', sisterCompany: null, minShelfLifeDays: 0,
});
const settingsFor = (stateCode: string, warnPct = 80) => ({
  companyId: 'CTL', companyName: 'Test', companyPhone: '', companyStateCode: stateCode, businessTimeZone: 'Asia/Kolkata', creditWarnPct: warnPct, overdueGraceDays: 30,
  ewayThreshold: '50000', nearExpiryDays: 30, rateAlertPct: 10, changeFloat: '4000', poApprovalLimit: '50000', creditNoteLimit: '5000', pettyCashLimit: '2000',
  officeCashLedger: 'OFFICE', mdCashLedger: 'MD',
});
/** The pricing step with the real per-line GST: 18% on ₹333.33 and 5% on ₹100, split by the order's supply. */
const priced = (ctx: { isInterState: boolean }, items: any[]) => {
  const lines = items.map((l) => ({
    itemId: l.itemId, sku: 'ITEM', itemName: 'Test item', uom: 'Nos', hsnCode: '0401', godownId: l.godownId, requestedQty: amt(l.quantity), unitPrice: amt(l.unitPrice), gstRate: amt(l.gstRate),
    listPrice: amt(l.unitPrice), priceSource: 'LEVEL', priceLabel: null, rateReason: null, rateNote: null, chosenBatchId: null, shelfNote: null,
    ...lineAmounts(l.quantity, l.unitPrice, l.gstRate, ctx.isInterState),
  }));
  const sum = (k: string) => lines.reduce((s, l: any) => s.plus(l[k]), amt(0));
  const zero = amt(0);
  return {
    lines,
    totals: { subtotal: sum('taxableAmount'), cgstAmount: sum('cgstAmount'), sgstAmount: sum('sgstAmount'), igstAmount: sum('igstAmount'), extraCharges: zero, discountAmount: zero, roundOff: zero, grandTotal: sum('lineTotal') },
    check: { lines: [], discount: { over: false, amount: zero }, needsApproval: false, holdReasons: [], missing: [] },
    shelfShort: [],
  };
};
const items = [
  { itemId: tid('i1'), godownId: tid('g1'), quantity: 1, unitPrice: 333.33, gstRate: 18 },
  { itemId: tid('i2'), godownId: tid('g1'), quantity: 1, unitPrice: 100, gstRate: 5 },
];
const form = (customerId: string): any => ({ customerId, priceLevel: 'INSTITUTIONAL', deliveryRequired: true, paymentMode: 'CREDIT', submitToInventory: false, priority: 'STANDARD', items });

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack ?? String(err)]);
  }
}

async function main() {
  if (!url) throw new Error('Set SETTINGS_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const { rows } = await pg.query(`SELECT to_regclass('public.sales_orders') AS t`);
  if (rows[0].t !== null) throw new Error('This database already has order-sales tables: give the test a throwaway database.');
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
  await pg.end();

  const prisma = new PrismaClient({ datasources: { db: { url } } });
  let now = Date.now();
  const snapshots = new SettingsSnapshotReader(prisma as any, quiet, () => now);
  // The real reader on the real snapshot; compliance itself is never asked (its pool would fail: no URL)
  const settings = new ComplianceSettingsReaderService({ get: (_: string, d?: string) => d } as any, { current: (c: string) => snapshots.current(c) } as any);
  const lifecycle = new OrderLifecycleService(new OutboxService());
  const customers = new Map([[tid('kerala'), customer(tid('kerala'), '32')], [tid('karnataka'), customer(tid('karnataka'), '29')]]);
  const customerReader: any = { getCreditSnapshot: async (id: string) => customers.get(id) };
  const pricing: any = { priceOrder: async (ctx: any, list: any[]) => priced(ctx, list), assertStock: async () => undefined, assertLevel: async () => undefined };
  const allowances = new CreditAllowanceService(prisma as any, lifecycle, customerReader, { namesOf: async () => new Map() } as any);
  const orders = new OrdersService(prisma as any, customerReader, {} as any, {} as any, lifecycle, pricing, settings as any, allowances);
  const place = async (customerId: string) => {
    const { id } = await orders.createOrder(actor, 'tok', 'CTL', form(customerId));
    return prisma.salesOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { unitPrice: 'desc' } } } });
  };
  const store = (version: number, stateCode: string, warnPct = 80) => storeSettings(prisma as any, { version, settings: settingsFor(stateCode, warnPct) }, 'event', quiet, new Date(now));

  try {
    await check('no snapshot yet: an order is refused with 503 SETTINGS_UNAVAILABLE, and none is made', async () => {
      await assert.rejects(place(tid('kerala')), (e: any) => e?.getStatus?.() === 503 && codeOf(e) === 'SETTINGS_UNAVAILABLE');
      assert.strictEqual(await prisma.salesOrder.count(), 0);
    });

    await check('GST per line from the snapshot\'s state: same state CGST and SGST, another state IGST, each order with its version', async () => {
      assert.strictEqual(await store(3, '32'), 'STORED');
      snapshots.forget();
      const intra = await place(tid('kerala'));
      assert.deepStrictEqual([intra.isInterState, intra.placeOfSupply, intra.settingsVersion], [false, '32', 3]);
      // 18% of 333.33 = 59.9994: 30.00 each half (round half up of 29.9997); 5% of 100: 2.50 each
      assert.deepStrictEqual(intra.items.map((l) => [l.cgstAmount.toFixed(2), l.sgstAmount.toFixed(2), l.igstAmount.toFixed(2)]), [['30.00', '30.00', '0.00'], ['2.50', '2.50', '0.00']]);
      const inter = await place(tid('karnataka'));
      assert.deepStrictEqual([inter.isInterState, inter.placeOfSupply, inter.settingsVersion], [true, '29', 3]);
      assert.deepStrictEqual(inter.items.map((l) => [l.cgstAmount.toFixed(2), l.sgstAmount.toFixed(2), l.igstAmount.toFixed(2)]), [['0.00', '0.00', '60.00'], ['0.00', '0.00', '5.00']]);
      assert.deepStrictEqual([inter.cgstAmount.toFixed(2), inter.igstAmount.toFixed(2), inter.grandTotal.toFixed(2)], ['0.00', '65.00', '498.33']);
    });

    await check('Ship to (0.2.0 D2-52): its state is the place of supply, third party delivery keeps the ledger state, an edit re-splits the tax', async () => {
      const shipTo = { name: 'Lake View Kitchen', address: '4 Ring Road', city: 'Bengaluru', pincode: '560001', stateCode: '29', gstin: '29BBBBB1111B1ZJ' };
      const placeWith = async (extra: object) => {
        const { id } = await orders.createOrder(actor, 'tok', 'CTL', { ...form(tid('kerala')), ...extra });
        return prisma.salesOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { unitPrice: 'desc' } } } });
      };
      // A Kerala customer, goods shipped to Karnataka: inter-state, IGST per line
      const shipped = await placeWith({ shipTo });
      assert.deepStrictEqual([shipped.placeOfSupply, shipped.isInterState, shipped.shipToName, shipped.shipToStateCode, shipped.shipToGstin, shipped.thirdPartyDelivery], ['29', true, 'Lake View Kitchen', '29', '29BBBBB1111B1ZJ', false]);
      assert.deepStrictEqual(shipped.items.map((l) => [l.cgstAmount.toFixed(2), l.igstAmount.toFixed(2)]), [['0.00', '60.00'], ['0.00', '5.00']]);
      // The same, sent on to a third party on the customer's instruction: the customer's Kerala, CGST and SGST
      const third = await placeWith({ shipTo, thirdPartyDelivery: true });
      assert.deepStrictEqual([third.placeOfSupply, third.isInterState, third.shipToStateCode, third.thirdPartyDelivery], ['32', false, '29', true]);
      assert.deepStrictEqual(third.items.map((l) => [l.cgstAmount.toFixed(2), l.igstAmount.toFixed(2)]), [['30.00', '0.00'], ['2.50', '0.00']]);
      // No Ship to: the customer's state, and the columns empty
      const plain = await placeWith({});
      assert.deepStrictEqual([plain.placeOfSupply, plain.isInterState, plain.shipToName, plain.thirdPartyDelivery], ['32', false, null, false]);
      // An edit of the draft that clears the Ship to: back to Kerala, the tax split again; the trail says so
      // The pricing stand-in reads each line's rate from the line, as the order's own lines carry it
      const lines = items.map((i) => ({ itemId: i.itemId, godownId: i.godownId, quantity: i.quantity, unitPrice: i.unitPrice, gstRate: i.gstRate }));
      await orders.adjustOrder(actor, 'tok', 'CTL', shipped.id, { adjustedItems: lines, resubmitToInventory: false, shipTo: null } as any);
      const cleared = await prisma.salesOrder.findUniqueOrThrow({ where: { id: shipped.id }, include: { items: { orderBy: { unitPrice: 'desc' } } } });
      assert.deepStrictEqual([cleared.placeOfSupply, cleared.isInterState, cleared.shipToName, cleared.thirdPartyDelivery], ['32', false, null, false]);
      assert.deepStrictEqual(cleared.items.map((l) => [l.cgstAmount.toFixed(2), l.igstAmount.toFixed(2)]), [['30.00', '0.00'], ['2.50', '0.00']]);
      const trail = await prisma.orderAuditLog.findMany({ where: { orderId: shipped.id }, orderBy: { timestamp: 'asc' } });
      assert.ok(trail.some((t: any) => /SHIP_TO_SET: .*Ship to Lake View Kitchen, Bengaluru 560001 \(state 29\)/.test(t.note ?? '')), 'the Ship to is on the trail');
      assert.ok(trail.some((t: any) => /SHIP_TO_SET: .*Ship to cleared/.test(t.note ?? '')), 'clearing it is on the trail');
      // Refused, nothing made: a tick with no Ship to, a consignee GSTIN of another state
      const count = await prisma.salesOrder.count();
      await assert.rejects(placeWith({ thirdPartyDelivery: true }), (e: any) => codeOf(e) === 'SHIP_TO_INVALID');
      await assert.rejects(placeWith({ shipTo: { ...shipTo, gstin: '32BBBBB1111B1Z6' } }), (e: any) => codeOf(e) === 'SHIP_TO_INVALID');
      assert.strictEqual(await prisma.salesOrder.count(), count);
    });

    await check('compliance down for 11 hours, snapshot confirmed before: orders go on; a settings change reaches new orders only', async () => {
      const before = await place(tid('kerala'));
      now += 11 * HOUR;
      snapshots.forget();
      const later = await place(tid('kerala'));
      assert.strictEqual(later.settingsVersion, 3, 'still the last known good version');
      // The company moves state (version 4): a Kerala buyer is now inter-state for new orders; the earlier order is as it was
      assert.strictEqual(await store(4, '29'), 'STORED');
      snapshots.forget();
      const moved = await place(tid('kerala'));
      assert.deepStrictEqual([moved.isInterState, moved.settingsVersion], [true, 4]);
      const again = await prisma.salesOrder.findUniqueOrThrow({ where: { id: before.id } });
      assert.deepStrictEqual([again.isInterState, again.settingsVersion, again.cgstAmount.toFixed(2)], [false, 3, before.cgstAmount.toFixed(2)]);
    });

    await check('past 12 hours without a check: 503 SETTINGS_UNAVAILABLE, and no order is made', async () => {
      const count = await prisma.salesOrder.count();
      now += 12 * HOUR + 60_000;
      snapshots.forget();
      await assert.rejects(place(tid('kerala')), (e: any) => e?.getStatus?.() === 503 && codeOf(e) === 'SETTINGS_UNAVAILABLE' && e.getResponse().details.reason === 'EXPIRED');
      assert.strictEqual(await prisma.salesOrder.count(), count);
    });
  } finally {
    await prisma.$disconnect();
  }
  for (const [name, ok, why] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${why ? `\n      ${why}` : ''}`);
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

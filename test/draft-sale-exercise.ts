/**
 * A counter sale of a saved draft (POST /orders/counter-sale with order.orderId) on PostgreSQL itself: the draft becomes the sale
 * and keeps its number, document link and owner; a second click is harmless; a refused receipt puts the draft back; an unconfirmed
 * one is finished by counter-complete, dated when the sale began; two sales, or a sale and an edit, at once: one wins.
 *
 * It fills the database it is given, so it refuses one that already has this service's tables. Run it against a throwaway
 * PostgreSQL 18, as test/allowance-concurrency.ts says, with DRAFT_SALE_TEST_DATABASE_URL.
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { OrderStatus, Prisma, PrismaClient } from '@prisma/client';
import { CounterSalesService } from '../src/modules/orders/counter-sales.service';
import { CreditAllowanceService } from '../src/modules/orders/credit-allowance.service';
import { OrderLifecycleService } from '../src/modules/orders/order-lifecycle.service';
import { OrdersController } from '../src/modules/orders/orders.controller';
import { OrdersService } from '../src/modules/orders/orders.service';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { seedId } from '../prisma/seed-ids';
/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:${name}`);

Logger.overrideLogger(false);

const url = process.env.DRAFT_SALE_TEST_DATABASE_URL;
const amt = (n: number | string) => new Prisma.Decimal(n);
const actor = { id: tid('usr-bil'), role: 'BILLING' };
const rules = { companyStateCode: '32', warnPct: 80, overdueGraceDays: 30, ewayThreshold: 50000 };
const customer = (id: string): any => ({
  customerId: id, name: `Customer ${id}`, gstin: null, stateCode: '32', priceLevelCode: null, creditDays: 0, creditCycle: null, active: true, creditLimit: amt(0),
  currentOutstanding: amt(0), overdueAmount: amt(0), companyId: 'CTL', channel: 'INSTITUTIONAL', sisterCompany: null, minShelfLifeDays: 0,
});
const priced = (items: any[]) => {
  const lines = items.map((l) => {
    const total = amt(l.unitPrice).times(l.quantity);
    return {
      itemId: l.itemId, sku: 'MILK1', itemName: 'Milk 1L', uom: 'Nos', hsnCode: '0401', godownId: l.godownId, requestedQty: amt(l.quantity), unitPrice: amt(l.unitPrice), gstRate: amt(0),
      listPrice: amt(l.unitPrice), priceSource: 'LEVEL', priceLabel: null, rateReason: null, rateNote: null, chosenBatchId: null, shelfNote: null,
      taxableAmount: total, cgstAmount: amt(0), sgstAmount: amt(0), igstAmount: amt(0), lineTotal: total,
    };
  });
  const grandTotal = lines.reduce((s, l) => s.plus(l.lineTotal), amt(0));
  const zero = amt(0);
  return {
    lines,
    totals: { subtotal: grandTotal, cgstAmount: zero, sgstAmount: zero, igstAmount: zero, extraCharges: zero, discountAmount: zero, roundOff: zero, grandTotal },
    check: { lines: [], discount: { over: false, amount: zero }, needsApproval: false, holdReasons: [], missing: [] },
    shelfShort: [],
  };
};
const item = (quantity: number, itemId = tid('i1')) => ({ itemId, godownId: tid('g1'), quantity, unitPrice: 100 });
const form = (over: Record<string, unknown> = {}): any => ({
  customerId: tid('c1'), priceLevel: 'INSTITUTIONAL', deliveryRequired: true, paymentMode: 'CREDIT', submitToInventory: false, priority: 'STANDARD', items: [item(2)], ...over,
});
const sale = (orderId: string, quantity = 3): any => ({
  order: { orderId, customerId: tid('c1'), priceLevel: 'INSTITUTIONAL', paymentMode: 'CASH', priority: 'STANDARD', items: [item(quantity), item(1, tid('i2'))] },
  payment: { components: [{ mode: 'CASH', amount: quantity * 100 + 100 }], creditAmount: 0 },
});
const codeOf = (e: any) => e?.getResponse?.().error ?? String(e?.message ?? e);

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
  if (!url) throw new Error('Set DRAFT_SALE_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const { rows } = await pg.query(`SELECT to_regclass('public.sales_orders') AS t`);
  if (rows[0].t !== null) throw new Error('This database already has order-sales tables: give the test a throwaway database.');
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
  await pg.end();

  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const lifecycle = new OrderLifecycleService(new OutboxService());
  const customerReader: any = { getCreditSnapshot: async (id: string) => customer(id), activeCounterReceipt: async () => null };
  const settings: any = { getSettings: async () => rules, liveDocuments: async () => [] };
  const pricing: any = { priceOrder: async (_c: any, items: any[]) => priced(items), assertStock: async () => undefined, assertLevel: async () => undefined };
  const allowances = new CreditAllowanceService(prisma as any, lifecycle, customerReader, { namesOf: async () => new Map() } as any);
  const orders = new OrdersService(prisma as any, customerReader, {} as any, {} as any, lifecycle, pricing, settings, allowances);
  const down: { receipt: Error | null; minted: any[] } = { receipt: null, minted: [] };
  const receipts: any = {
    recordCounterReceipt: async (_t: string, _c: string, body: any) => {
      if (down.receipt) throw down.receipt;
      return { id: tid(`rct-${body.orderId}`), receiptNo: `RCT-${body.orderId}` };
    },
  };
  const compliance: any = {
    generateInvoice: async (_t: string, _c: string, body: any) => {
      down.minted.push(body);
      return { invoiceNo: `CW-${body.orderId}`, einvoice: null, ewayBill: null };
    },
  };
  const counter = new CounterSalesService(prisma as any, receipts, compliance, customerReader, lifecycle, pricing, orders, settings, allowances);
  const sell = (dto: any) => counter.counterSale(actor, 'tok', 'CTL', dto);
  const draftOf = async (over: Record<string, unknown> = {}) => (await orders.createOrder(actor, 'tok', 'CTL', form(over))).id as string;
  const read = (id: string) => prisma.salesOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { id: 'asc' } } } });
  const edit = (id: string) => orders.createOrder(actor, 'tok', 'CTL', form({ orderId: id, items: [item(5)] }));

  try {
    await check('The draft becomes the sale: number, document link, owner kept; the sent lines; a second click and an edit are refused', async () => {
      const id = await draftOf({ sourceDocumentId: tid('doc-1') });
      const createdAt = new Date(Date.now() - 3 * 86_400_000);
      await prisma.salesOrder.update({ where: { id }, data: { createdAt, billingOwnerId: tid('usr-took-over') } });
      const before = await read(id);
      const done: any = await sell(sale(id));
      const after = await read(id);
      assert.deepStrictEqual([done.id, done.orderNo, done.status, done.receiptNo], [id, before.orderNo, 'COMPLETED_COUNTER', `RCT-${id}`]);
      assert.deepStrictEqual([after.sourceDocumentId, after.billingOwnerId, after.billingAgentId, after.deliveryRequired, after.grandTotal.toString()], [tid('doc-1'), tid('usr-took-over'), tid('usr-bil'), false, '400']);
      assert.deepStrictEqual(after.items.map((i) => [i.itemId, i.requestedQty.toString()]).sort(), [[tid('i1'), '3'], [tid('i2'), '1']].sort());
      assert.strictEqual(await prisma.salesOrder.count(), 1, 'no second order');
      assert.ok(new Date(down.minted[0].issuedAt).getTime() > createdAt.getTime() + 2 * 86_400_000, 'dated at the sale, not at the draft');
      const events = (await prisma.outboxEvent.findMany()).map((e) => e.value as any).filter((e) => e.eventType === 'choice.order.counter_completed');
      assert.deepStrictEqual(events.map((e) => [e.orderId, e.instant]), [[id, true]]);
      await assert.rejects(sell(sale(id)), (e: any) => codeOf(e) === 'ORDER_ALREADY_INVOICED' && e.getResponse().details.receiptNo === `RCT-${id}`);
      await assert.rejects(edit(id), (e) => codeOf(e) === 'ORDER_INVALID_STATE');
      assert.strictEqual(down.minted.length, 1);
    });

    await check('A refused receipt puts the draft back as it was, lines with their ids; it can be edited, and sold again', async () => {
      const id = await draftOf();
      const before = await read(id);
      down.receipt = new UnprocessableEntityException({ error: 'COUNTER_RECEIPT_MISMATCH', message: 'no' });
      await assert.rejects(sell(sale(id)), (e) => codeOf(e) === 'COUNTER_RECEIPT_MISMATCH');
      down.receipt = null;
      const after = await read(id);
      // The sale's write and its undo each move the Tally stamp and version (0.2.0 pieces 12 and 13): bookkeeping, not the draft
      const plain = (o: typeof before) => ({ ...o, updatedAt: null, tallyChangedAt: null, tallyVersion: null });
      assert.deepStrictEqual(plain(after), plain(before));
      assert.ok(after.tallyVersion > before.tallyVersion, 'a sale that was undone is still a change the views announce');
      await edit(id);
      await sell(sale(id));
      assert.strictEqual((await read(id)).status, OrderStatus.COMPLETED_COUNTER);
    });

    await check('An unconfirmed receipt keeps the sale in flight: no edit, no second sale (SALE_IN_PROGRESS); counter-complete finishes it, dated when it began', async () => {
      const id = await draftOf();
      await prisma.salesOrder.update({ where: { id }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
      down.receipt = new ServiceUnavailableException({ error: 'DOWNSTREAM_UNAVAILABLE', message: 'no answer' });
      await assert.rejects(sell(sale(id)), (e) => codeOf(e) === 'DOWNSTREAM_UNAVAILABLE');
      down.receipt = null;
      await assert.rejects(edit(id), (e) => codeOf(e) === 'SALE_IN_PROGRESS');
      await assert.rejects(orders.adjustOrder(actor, 'tok', 'CTL', id, { adjustedItems: [item(1)], resubmitToInventory: false } as any), (e) => codeOf(e) === 'SALE_IN_PROGRESS');
      await assert.rejects(sell(sale(id)), (e) => codeOf(e) === 'SALE_IN_PROGRESS');
      const started = await prisma.orderAuditLog.findFirstOrThrow({ where: { orderId: id, note: 'DRAFT_SAVED: Counter sale started' } });
      await counter.counterComplete(actor, 'tok', 'CTL', id, sale(id).payment);
      assert.strictEqual(down.minted[down.minted.length - 1].issuedAt, started.timestamp.toISOString());
      assert.strictEqual((await read(id)).status, OrderStatus.COMPLETED_COUNTER);
    });

    await check('Two sales of one draft at once, and a sale and an edit at once: one wins, the other is refused by name', async () => {
      const refusedOne = async (runs: Promise<unknown>[]) => {
        const settled = await Promise.allSettled(runs);
        assert.strictEqual(settled.filter((s) => s.status === 'fulfilled').length, 1, settled.map((s) => (s.status === 'rejected' ? codeOf(s.reason) : 'ok')).join(', '));
        return settled.flatMap((s) => (s.status === 'rejected' ? [codeOf(s.reason)] : []))[0];
      };
      const two = await draftOf();
      assert.ok(['SALE_IN_PROGRESS', 'ORDER_ALREADY_INVOICED', 'ORDER_INVALID_STATE'].includes(await refusedOne([sell(sale(two)), sell(sale(two, 7))])));
      const row = await read(two);
      assert.ok(['400', '800'].includes(row.grandTotal.toString()) && row.items.length === 2, 'one sale, whole');
      // Both read the draft first; the edit's transaction starts after the sale has taken it
      const mixed = await draftOf();
      const stale = await read(mixed);
      await sell(sale(mixed));
      await assert.rejects(prisma.$transaction((tx) => orders.lockFreeDraft(tx, stale as any)), (e) => codeOf(e) === 'ORDER_INVALID_STATE');
      // And the sale that read it before an edit
      const edited = await draftOf();
      const seen = await read(edited);
      await edit(edited);
      await assert.rejects(prisma.$transaction((tx) => orders.lockFreeDraft(tx, seen as any, seen.updatedAt)), (e) => codeOf(e) === 'ORDER_INVALID_STATE');
    });

    await check('Another book, a cancelled draft and a caller without order:update are refused', async () => {
      const id = await draftOf();
      await assert.rejects(counter.counterSale(actor, 'tok', 'FS', sale(id)), (e) => codeOf(e) === 'ORDER_NOT_FOUND');
      const controller: any = Object.assign(Object.create(OrdersController.prototype), { counterSales: { counterSale: async () => 'sold' } });
      const user = (permissions: string[]): any => ({ id: tid('u'), roleCode: 'BILLING', permissions });
      await assert.rejects(controller.counterSale(user(['order:counter_sale']), 'tok', 'CTL', sale(id)), (e: any) => e.getStatus() === 403);
      assert.strictEqual(await controller.counterSale(user(['order:counter_sale', 'order:update']), 'tok', 'CTL', sale(id)), 'sold');
      await prisma.salesOrder.update({ where: { id }, data: { status: OrderStatus.CANCELLED } });
      await assert.rejects(sell(sale(id)), (e) => codeOf(e) === 'ORDER_INVALID_STATE');
    });
  } finally {
    await prisma.$disconnect();
  }

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed on PostgreSQL`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

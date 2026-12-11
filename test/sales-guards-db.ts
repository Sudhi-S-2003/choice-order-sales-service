/**
 * 0.2.0 piece 5 on PostgreSQL itself, small: the guards around a sale.
 *  - F5: every failure after the counter receipt names the order (a refusal keeps its code; any other fault is 500
 *    SALE_IN_PROGRESS), so the till finishes it through counter-complete and never sells it twice.
 *  - F21: a draft with a counter sale in flight is never cancelled (its receipt would be orphaned).
 *  - D2-40: a Tally draft changed between a cancel's read and its lock is refused BROUGHT_IN_FROM_TALLY, not cancelled.
 *  - F20: two edits of one order at once, a draft or one already placed: one wins, the other is refused, nothing is overwritten.
 *  - F14: a reservation that fails gives back what the order counted on the supervisor's allowance today.
 *  - 5-11b: an order invoiced by a release that did not finish is revoked to the depot with its invoice, refused while its trip
 *    is releasing, eight revokes at once leave one; a refused change never says "the trip has started" unless it is on the road.
 *
 * It fills the database it is given, so it refuses one that already has this service's tables. Run it against a throwaway
 * PostgreSQL 18 with SALES_GUARDS_TEST_DATABASE_URL (npm run test:sales-guards-db; _wip-0.2.0/tools/run-db-suite.sh FRESH=1).
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger, UnprocessableEntityException } from '@nestjs/common';
import { OrderStatus, Prisma, PrismaClient } from '@prisma/client';
import { CounterSalesService } from '../src/modules/orders/counter-sales.service';
import { CreditAllowanceService } from '../src/modules/orders/credit-allowance.service';
import { OrderLifecycleService } from '../src/modules/orders/order-lifecycle.service';
import { OrderWorkflowService } from '../src/modules/orders/order-workflow.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { businessToday, toDbDate } from '../src/common/utils/date.util';
import { seedId } from '../prisma/seed-ids';

/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:guards:${name}`);

Logger.overrideLogger(false);

const url = process.env.SALES_GUARDS_TEST_DATABASE_URL;
const amt = (n: number | string) => new Prisma.Decimal(n);
const actor = { id: tid('usr-bil'), role: 'BILLING' };
const rules = { companyStateCode: '32', warnPct: 80, overdueGraceDays: 30, ewayThreshold: 50000 };
const customer = (id: string): any => ({
  customerId: id, name: 'Test customer', gstin: null, stateCode: '32', priceLevelCode: null, creditDays: 0, creditCycle: null, active: true, creditLimit: amt(0),
  currentOutstanding: amt(0), overdueAmount: amt(0), companyId: 'CTL', channel: 'INSTITUTIONAL', sisterCompany: null, minShelfLifeDays: 0,
});
const priced = (items: any[]) => {
  const lines = items.map((l) => {
    const total = amt(l.unitPrice).times(l.quantity);
    return {
      itemId: l.itemId, sku: 'ITEM', itemName: 'Test item', uom: 'Nos', hsnCode: '0401', godownId: l.godownId, requestedQty: amt(l.quantity), unitPrice: amt(l.unitPrice), gstRate: amt(0),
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
const newSale = (quantity = 3): any => ({
  order: { customerId: tid('c1'), priceLevel: 'INSTITUTIONAL', paymentMode: 'CASH', priority: 'STANDARD', items: [item(quantity)] },
  payment: { components: [{ mode: 'CASH', amount: quantity * 100 }], creditAmount: 0 },
});
const cash = (amount: number): any => ({ components: [{ mode: 'CASH', amount }], creditAmount: 0 });
const codeOf = (e: any) => e?.getResponse?.().error ?? String(e?.message ?? e);
const statusOf = (e: any) => e?.getStatus?.();
const detailsOf = (e: any) => e?.getResponse?.().details ?? {};

/** Holds every caller at the pricing step until `n` have reached it: two edits read the order, then both go on at once. */
function barrier(n: number) {
  let arrived = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  return async () => {
    arrived += 1;
    if (arrived >= n) open();
    await gate;
  };
}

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
  if (!url) throw new Error('Set SALES_GUARDS_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const { rows } = await pg.query(`SELECT to_regclass('public.sales_orders') AS t`);
  if (rows[0].t !== null) throw new Error('This database already has order-sales tables: give the test a throwaway database.');
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
  await pg.end();

  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const lifecycle = new OrderLifecycleService(new OutboxService());
  const customerReader: any = { getCreditSnapshot: async (id: string) => customer(id), activeCounterReceipt: async () => null };
  /** Runs once between a cancel's read of the order and its transaction (the cancel asks compliance for live documents there). */
  let betweenReadAndCancel: (() => Promise<void>) | null = null;
  const settings: any = {
    getSettings: async () => rules,
    liveDocuments: async () => {
      const run = betweenReadAndCancel;
      betweenReadAndCancel = null;
      if (run) await run();
      return [];
    },
  };
  let wait: (() => Promise<void>) | null = null;
  const pricing: any = {
    priceOrder: async (_c: any, items: any[]) => {
      if (wait) await wait();
      return priced(items);
    },
    assertStock: async () => undefined,
    assertLevel: async () => undefined,
  };
  const allowances = new CreditAllowanceService(prisma as any, lifecycle, customerReader, { namesOf: async () => new Map() } as any);
  const orders = new OrdersService(prisma as any, customerReader, {} as any, {} as any, lifecycle, pricing, settings, allowances);
  let releasing = false;
  const workflow = new OrderWorkflowService(prisma as any, lifecycle, orders, customerReader, {} as any, settings, allowances, { isReleasing: async () => releasing } as any);
  const fail: { invoice: Error | null } = { invoice: null };
  const receipts: any = { recordCounterReceipt: async (_t: string, _c: string, body: any) => ({ id: tid(`rct-${body.orderId}`), receiptNo: `RCT-${body.orderId}` }) };
  const compliance: any = {
    generateInvoice: async (_t: string, _c: string, body: any) => {
      if (fail.invoice) throw fail.invoice;
      return { invoiceNo: `CW-${body.orderId}`, einvoice: null, ewayBill: null };
    },
  };
  const counter = new CounterSalesService(prisma as any, receipts, compliance, customerReader, lifecycle, pricing, orders, settings, allowances);
  const read = (id: string) => prisma.salesOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { id: 'asc' } } } });
  const draftOf = async (over: Record<string, unknown> = {}) => (await orders.createOrder(actor, 'tok', 'CTL', form(over))).id as string;
  const cancel = (id: string) => workflow.cancelOrder(actor, 'CTL', id, { reason: 'Test' } as any);

  try {
    await check('F5, F21: a fault after the receipt is 500 SALE_IN_PROGRESS naming the order; it cannot be cancelled; counter-complete finishes it, once', async () => {
      const before = await prisma.salesOrder.count();
      fail.invoice = new Error('connection reset');
      const err: any = await counter.counterSale(actor, 'tok', 'CTL', newSale(3)).then(() => null, (e) => e);
      fail.invoice = null;
      assert.ok(err, 'the sale is refused');
      assert.deepStrictEqual([statusOf(err), codeOf(err)], [500, 'SALE_IN_PROGRESS']);
      const orderId = detailsOf(err).orderId;
      assert.ok(orderId, 'the failure names the order');
      assert.strictEqual(await prisma.salesOrder.count(), before + 1, 'one order, kept for the retry');
      const kept = await read(orderId);
      assert.deepStrictEqual([kept.status, kept.paymentComponents !== null], [OrderStatus.DRAFT, true]);
      await assert.rejects(cancel(orderId), (e) => codeOf(e) === 'SALE_IN_PROGRESS', 'F21: a sale in flight is not cancelled');
      await counter.counterComplete(actor, 'tok', 'CTL', orderId, cash(300));
      const done = await read(orderId);
      assert.deepStrictEqual([done.status, done.receiptNo], [OrderStatus.COMPLETED_COUNTER, `RCT-${orderId}`]);
      assert.strictEqual(await prisma.salesOrder.count(), before + 1, 'never sold twice');
      const completed = (await prisma.outboxEvent.findMany({ take: 100 })).filter((e) => (e.value as any).eventType === 'choice.order.counter_completed' && (e.value as any).orderId === orderId);
      assert.strictEqual(completed.length, 1);
    });

    await check('F5: a refusal after the receipt keeps its own code and status, with the order named', async () => {
      fail.invoice = new UnprocessableEntityException({ error: 'BATCH_EXPIRED', message: 'expired', details: { batchId: tid('b1') } });
      const err: any = await counter.counterSale(actor, 'tok', 'CTL', newSale(2)).then(() => null, (e) => e);
      fail.invoice = null;
      assert.deepStrictEqual([statusOf(err), codeOf(err), detailsOf(err).batchId], [422, 'BATCH_EXPIRED', tid('b1')]);
      assert.ok(detailsOf(err).orderId && detailsOf(err).orderNo, 'orderId and orderNo added');
      await counter.counterComplete(actor, 'tok', 'CTL', detailsOf(err).orderId, cash(200));
      assert.strictEqual((await read(detailsOf(err).orderId)).status, OrderStatus.COMPLETED_COUNTER);
    });

    await check('F21: a draft with no sale in flight still cancels', async () => {
      const id = await draftOf();
      await cancel(id);
      assert.strictEqual((await read(id)).status, OrderStatus.CANCELLED);
    });

    await check('D2-40: a Tally draft that took a sale mark between the cancel\'s read and its transaction is refused 409 BROUGHT_IN_FROM_TALLY under its lock (assertFreeDraft via lockFreeDraft); nothing is cancelled', async () => {
      const id = await draftOf();
      // What the bring-in leaves when compliance answered 503: a draft of origin TALLY with no sale mark (tally-bring-in.service.ts)
      await prisma.salesOrder.update({ where: { id }, data: { origin: 'TALLY', tallyMasterId: 4242, tallyBroughtInBy: actor.id } as any });
      // The row changes after the cancel read it (no sale in flight then) and before its lock. Staged by a direct write: no app path
      // puts a sale mark on a Tally draft (a sale or an edit of one is refused under the same lock)
      betweenReadAndCancel = async () => {
        await prisma.$executeRaw`UPDATE sales_orders SET "paymentComponents" = '[{"mode":"CASH","amount":200}]'::jsonb WHERE id = ${id}::uuid`;
      };
      const err: any = await cancel(id).then(() => null, (e) => e);
      assert.strictEqual(betweenReadAndCancel, null, 'the row was changed between the read and the transaction');
      assert.deepStrictEqual([statusOf(err), codeOf(err), detailsOf(err).orderId, detailsOf(err).tallyMasterId], [409, 'BROUGHT_IN_FROM_TALLY', id, 4242]);
      const after = await read(id);
      assert.deepStrictEqual([after.status, after.cancelledAt], [OrderStatus.DRAFT, null]);
      const cancelled = (await prisma.outboxEvent.findMany({ take: 500 })).filter((e) => (e.value as any).eventType === 'choice.order.cancelled' && (e.value as any).orderId === id);
      assert.strictEqual(cancelled.length, 0, 'no cancel event');
    });

    await check('F20: two saves of one draft at once: one wins, the other is refused, the winner\'s lines stand', async () => {
      const id = await draftOf();
      wait = barrier(2);
      const outcomes = await Promise.allSettled([
        orders.createOrder(actor, 'tok', 'CTL', form({ orderId: id, items: [item(5)] })),
        orders.createOrder(actor, 'tok', 'CTL', form({ orderId: id, items: [item(7)] })),
      ]);
      wait = null;
      const won = outcomes.filter((o) => o.status === 'fulfilled');
      const lost = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      assert.deepStrictEqual([won.length, lost.length], [1, 1], JSON.stringify(outcomes.map((o) => o.status)));
      assert.strictEqual(codeOf(lost[0].reason), 'ORDER_INVALID_STATE');
      const qty = (await read(id)).items.map((i) => i.requestedQty.toString());
      assert.ok(qty.length === 1 && ['5', '7'].includes(qty[0]), `one save's lines whole: ${qty}`);
    });

    await check('F20: two edits of a placed order at once: one wins, the other is refused', async () => {
      const id = await draftOf({ items: [item(4), item(3, tid('i2'))] });
      await prisma.salesOrder.update({ where: { id }, data: { status: OrderStatus.VERIFIED } });
      await prisma.orderItem.updateMany({ where: { orderId: id }, data: { verifiedQty: amt(1), reservedQty: amt(1) } });
      await prisma.$executeRaw`UPDATE order_items SET "verifiedQty" = "requestedQty", "reservedQty" = "requestedQty" WHERE "orderId" = ${id}::uuid`;
      wait = barrier(2);
      const adjust = (items: any[]) => orders.adjustOrder(actor, 'tok', 'CTL', id, { adjustedItems: items, resubmitToInventory: false } as any);
      const outcomes = await Promise.allSettled([adjust([item(4)]), adjust([item(3, tid('i2'))])]);
      wait = null;
      const lost = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
      assert.deepStrictEqual([outcomes.length - lost.length, lost.length], [1, 1], JSON.stringify(outcomes.map((o) => (o.status === 'rejected' ? codeOf(o.reason) : 'ok'))));
      assert.strictEqual(codeOf(lost[0].reason), 'ORDER_INVALID_STATE');
      assert.strictEqual((await read(id)).items.length, 1, 'one edit applied whole');
    });

    await check('F14: a failed reservation gives back what the order counted on the allowance today; the trail says so', async () => {
      const id = await draftOf();
      const order = await read(id);
      const today = toDbDate(businessToday());
      const allowance = await prisma.creditAllowance.create({
        data: {
          companyId: 'CTL', customerId: tid('c1'), customerName: 'Test customer', kind: 'STANDING', amountPerDay: amt(1000), startDate: today, sourceOrderId: id,
          sourceOrderNo: order.orderNo, grantedBy: tid('usr-sup'), reason: 'Test', days: { create: { businessDate: today, used: amt(400) } },
        } as any,
      });
      await prisma.creditAllowanceUse.create({ data: { allowanceId: allowance.id, orderId: id, businessDate: today, amount: amt(400), kind: 'USE', actorId: actor.id } });
      await prisma.salesOrder.update({ where: { id }, data: { status: OrderStatus.PENDING_INVENTORY, creditAllowanceId: allowance.id, creditAllowanceAmount: amt(400) } });
      await workflow.handleReservationFailed({ orderId: id, orderNo: order.orderNo, reason: 'Out of stock' } as any);
      const day = await prisma.creditAllowanceDay.findFirstOrThrow({ where: { allowanceId: allowance.id } });
      assert.strictEqual(day.used.toString(), '0', 'the 400 came back');
      const after = await read(id);
      assert.deepStrictEqual([after.status, after.creditAllowanceAmount.toString(), after.creditAllowanceId], [OrderStatus.DRAFT, '0', null]);
      const trail = await prisma.orderAuditLog.findMany({ where: { orderId: id }, orderBy: { timestamp: 'asc' }, take: 20 });
      assert.ok(trail.some((t) => t.note?.includes('back to the supervisor')), 'CREDIT_ALLOWANCE_RETURNED in the trail');
      // Delivered again: nothing more comes back
      await workflow.handleReservationFailed({ orderId: id, orderNo: order.orderNo, reason: 'Out of stock' } as any);
      assert.strictEqual((await prisma.creditAllowanceDay.findFirstOrThrow({ where: { allowanceId: allowance.id } })).used.toString(), '0');
    });

    // 0.2.0 step 5-11b (D2-60): an order a release invoiced and did not release, on a truck being loaded
    const onTruckInvoiced = async (status: OrderStatus = OrderStatus.LOADING, over: Record<string, unknown> = {}) => {
      const id = await draftOf();
      await prisma.salesOrder.update({
        where: { id },
        data: { status, deliveryTripId: tid('trip-1'), tripNumber: 'TRIP-G-1', vehicleReg: 'KL-01-GD-1001', invoiceNo: `CW-${id.slice(0, 4)}/26-27`, invoicedAt: new Date(), releasedAt: null, ...over } as any,
      });
      return id;
    };
    const revokeOf = (id: string) => workflow.revokeFromTrip(actor, 'CTL', id, { reason: 'Customer asked to hold it' } as any);
    const revokedEvents = async (id: string) => (await prisma.outboxEvent.findMany({ take: 500 })).filter((e) => (e.value as any).eventType === 'choice.order.revoked' && (e.value as any).orderId === id).map((e) => e.value as any);

    await check('5-11b: an order invoiced by a release that did not finish is revoked back to the depot with its invoice (never to staging, its number kept); the event carries the invoice for inventory', async () => {
      for (const status of [OrderStatus.LOADING, OrderStatus.LOAD_CHECKED]) {
        const id = await onTruckInvoiced(status);
        const before = await read(id);
        const view: any = await revokeOf(id);
        const after = await read(id);
        assert.deepStrictEqual([after.status, after.invoiceNo, after.invoicedAt?.getTime(), after.deliveryTripId], [OrderStatus.RETURNED_TO_DEPOT, before.invoiceNo, before.invoicedAt?.getTime(), null]);
        assert.strictEqual(view.status, OrderStatus.RETURNED_TO_DEPOT);
        const [event] = await revokedEvents(id);
        assert.deepStrictEqual([event.status, event.invoiceNo, event.tripNumber, event.tripId], [OrderStatus.RETURNED_TO_DEPOT, before.invoiceNo, 'TRIP-G-1', tid('trip-1')]);
        const trail = await prisma.orderAuditLog.findMany({ where: { orderId: id }, orderBy: { timestamp: 'asc' }, take: 20 });
        const note = trail.map((t) => t.note ?? '').find((n) => n.startsWith('REVOKED_FROM_TRIP')) ?? trail.map((t) => t.note ?? '').join(' | ');
        assert.match(note, /back at the depot, still invoiced as CW-\w+\/26-27 \(invoiced by a release that did not finish\)/);
      }
    });

    await check('5-11b: while its trip is releasing the revoke is refused (409 TRIP_RELEASING) and nothing changes', async () => {
      const id = await onTruckInvoiced();
      releasing = true;
      const err = await revokeOf(id).then(() => null, (e) => e);
      releasing = false;
      assert.deepStrictEqual([statusOf(err), codeOf(err)], [409, 'TRIP_RELEASING']);
      assert.deepStrictEqual([(await read(id)).status, (await revokedEvents(id)).length], [OrderStatus.LOADING, 0]);
    });

    await check('5-11b: the words of a refused change say what happened: invoiced by an unfinished release, released, on the road or delivered; "the trip has started" only on the road', async () => {
      const said = async (id: string) => {
        try {
          orders.assertBeforeRelease((await read(id)) as any, 'edited');
          return 'allowed';
        } catch (e: any) {
          return String(e.getResponse().message);
        }
      };
      const unfinished = await said(await onTruckInvoiced());
      assert.match(unfinished, /was invoiced as CW-\w+\/26-27 by a release of TRIP-G-1 that did not finish; it can no longer be edited\. Release the trip again, or revoke the order: it goes back to the depot with its invoice\./);
      assert.ok(!/started/.test(unfinished), unfinished);
      const releasedAt = new Date();
      const waiting = await said(await onTruckInvoiced(OrderStatus.ASSIGNED_TO_VEHICLE, { releasedAt }));
      assert.match(waiting, /was released on TRIP-G-1 as CW-\w+\/26-27; it can no longer be edited\./);
      assert.match(await said(await onTruckInvoiced(OrderStatus.OUT_FOR_DELIVERY, { releasedAt })), /was released on TRIP-G-1 as CW-\w+\/26-27 and the trip has started;/);
      assert.match(await said(await onTruckInvoiced(OrderStatus.DELIVERED, { releasedAt })), /and delivered;/);
    });

    await check('5-11b: eight revokes of that order at once: one wins, the rest are refused, one event, the invoice kept', async () => {
      const id = await onTruckInvoiced();
      const before = await read(id);
      const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => revokeOf(id)));
      const won = outcomes.filter((o) => o.status === 'fulfilled').length;
      const codes = outcomes.flatMap((o) => (o.status === 'rejected' ? [codeOf(o.reason)] : []));
      assert.strictEqual(won, 1, JSON.stringify(codes));
      assert.ok(codes.every((c) => ['ORDER_INVALID_STATE', 'ORDER_ALREADY_INVOICED', 'NOT_ON_TRUCK'].includes(c)), JSON.stringify(codes));
      assert.strictEqual((await revokedEvents(id)).length, 1);
      const after = await read(id);
      assert.deepStrictEqual([after.status, after.invoiceNo], [OrderStatus.RETURNED_TO_DEPOT, before.invoiceNo]);
    });
  } finally {
    await prisma.$disconnect();
  }

  for (const [name, ok, error] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${error ? `\n      ${error.split('\n').slice(0, 6).join('\n      ')}` : ''}`);
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

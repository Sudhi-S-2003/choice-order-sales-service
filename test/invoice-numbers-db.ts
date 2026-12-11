/**
 * 0.2.0 step 4-2 on PostgreSQL itself, small: order-sales follows the number Tally gives (choice-doc plans/0.2.0/TALLY-NUMBERS-AND-IDS.md
 * section 5, order-sales). Compliance creates a sales invoice without a number while Tally numbers its series (step 4-1) and tells the
 * number with choice.compliance.document_minted once it has applied tally-sync's voucher.numbered; this service takes it from there.
 *  - A counter sale completes at once with no number: invoiced (invoicedAt), the trail and the events say the number is pending.
 *  - A trip release without a number invoices the order all the same; a re-release without one never wipes a number come since.
 *  - document_minted read before trip_released (the topics are read in any order): the release keeps what it stamped.
 *  - document_minted stamps the number once: delivered twice, out of order, or to 8 consumers at once, one change and one trail line;
 *    a different number later is kept out.
 *  - Step 5-1: the number is unique per company and financial year (invoiceFy from invoiceDate): 31 Mar and 1 Apr of two years take
 *    one number, a second order in one year is kept out, a replay changes nothing.
 *  - The sister company's incoming waits for the seller's number (v_sister_invoices and its lines).
 *  - The counter receipt: receivables may answer with no number (its id, the ERP reference, is the link); the receipts list shows the
 *    number receivables holds now.
 *  - Step 4-4 (D2-40): an order brought in from Tally (the real bring-in) is origin TALLY and its events say fromTally; a counter sale made
 *    in the app is CHOICE_ERP; the order detail and list show origin.
 *
 * It fills the database it is given. Run it against a throwaway PostgreSQL 18 with INVOICE_NUMBERS_TEST_DATABASE_URL
 * (npm run test:invoice-numbers-db; _wip-0.2.0/tools/run-db-suite.sh applies the init and the contract views first).
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { OrderStatus, Prisma, PrismaClient } from '@prisma/client';
import { CounterSalesService } from '../src/modules/orders/counter-sales.service';
import { CreditAllowanceService } from '../src/modules/orders/credit-allowance.service';
import { OrderLifecycleService } from '../src/modules/orders/order-lifecycle.service';
import { OrderWorkflowService } from '../src/modules/orders/order-workflow.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { TallyBringInService } from '../src/modules/orders/tally-bring-in.service';
import { TallyNumbersConsumer } from '../src/modules/orders/tally-numbers.consumer';
import { businessToday } from '../src/common/utils/date.util';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { seedId } from '../prisma/seed-ids';

/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:numbers:${name}`);

const logged: string[] = [];
Logger.overrideLogger({ log: () => undefined, warn: () => undefined, debug: () => undefined, verbose: () => undefined, error: (m: unknown) => void logged.push(String(m)) });

const url = process.env.INVOICE_NUMBERS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const amt = (n: number | string) => new Prisma.Decimal(n);
const actor = { id: tid('usr-bil'), role: 'BILLING' };
const rules = { companyStateCode: '32', warnPct: 80, overdueGraceDays: 30, ewayThreshold: 50000, settingsVersion: 1 };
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
const item = (quantity: number) => ({ itemId: tid('i1'), godownId: tid('g1'), quantity, unitPrice: 1 });
const form = (over: Record<string, unknown> = {}): any => ({
  customerId: tid('c1'), priceLevel: 'INSTITUTIONAL', deliveryRequired: true, paymentMode: 'CASH', submitToInventory: false, priority: 'STANDARD', items: [item(2)], ...over,
});
const newSale = (quantity = 3): any => ({
  order: { customerId: tid('c1'), priceLevel: 'INSTITUTIONAL', paymentMode: 'CASH', priority: 'STANDARD', items: [item(quantity)] },
  payment: { components: [{ mode: 'CASH', amount: quantity }], creditAmount: 0 },
});
const minted = (orderId: string, over: Record<string, unknown> = {}): any => ({
  eventId: tid(`evt-${orderId}-${JSON.stringify(over)}`),
  eventType: 'choice.compliance.document_minted',
  actorId: 'svc:compliance-einvoice-service',
  payload: {
    orderId, docType: 'INV', docNo: 'CW-00001/26-27', invoicedAt: null, invoiceDate: null, irn: null, ackNo: null, ewbNo: null,
    einvoiceStatus: 'PENDING_RETRY', ewayBillStatus: 'NOT_APPLICABLE', isSandbox: true, ...over,
  },
});

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack ?? String(err)]);
  }
}

/** The init and the contract views when the runner has not applied them (its own database name read as this one's). */
async function prepare(pg: Client) {
  const { rows } = await pg.query(`SELECT to_regclass('public.sales_orders') AS t, to_regclass('public.v_sister_invoices') AS v, current_database() AS db`);
  if (rows[0].t === null) await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
  if (rows[0].v === null) {
    const views = readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').replace(/\bchoice_order_db\b/g, rows[0].db);
    await pg.query(views);
  }
  const { rows: busy } = await pg.query(`SELECT count(*)::int AS n FROM sales_orders`);
  if (busy[0].n > 0) throw new Error('This database already has orders: give the test a throwaway database.');
}

async function main() {
  if (!url || !/(throwaway|test)/i.test(new URL(url).pathname)) throw new Error('Set INVOICE_NUMBERS_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
  const pg = new Client({ connectionString: url });
  await pg.connect();
  await prepare(pg);

  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const lifecycle = new OrderLifecycleService(new OutboxService());
  const customerReader: any = {
    getCreditSnapshot: async (id: string) => customer(id),
    creditTermsOf: async () => new Map(),
    activeCounterReceipt: async () => null,
  };
  const settings: any = { getSettings: async () => rules, liveDocuments: async () => [] };
  const pricing: any = { priceOrder: async (_c: any, items: any[]) => priced(items), assertStock: async () => undefined, assertLevel: async () => undefined };
  const allowances = new CreditAllowanceService(prisma as any, lifecycle, customerReader, { namesOf: async () => new Map() } as any);
  const orders = new OrdersService(prisma as any, customerReader, {} as any, {} as any, lifecycle, pricing, settings, allowances);
  const workflow = new OrderWorkflowService(prisma as any, lifecycle, orders, customerReader, { namesOf: async () => new Map() } as any, settings, allowances, { isReleasing: async () => false } as any);
  // Compliance while Tally numbers the series (step 4-1): the document is made, its number is null
  const numbers: { invoiceNo: string | null; receiptNo: string | null } = { invoiceNo: null, receiptNo: null };
  const receipts: any = { recordCounterReceipt: async (_t: string, _c: string, body: any) => ({ id: tid(`rct-${body.orderId}`), receiptNo: numbers.receiptNo }) };
  const compliance: any = { generateInvoice: async () => ({ invoiceNo: numbers.invoiceNo, einvoice: null, ewayBill: null, einvoiceStatus: 'PENDING_RETRY', ewayBillStatus: 'NOT_APPLICABLE' }) };
  const counter = new CounterSalesService(prisma as any, receipts, compliance, customerReader, lifecycle, pricing, orders, settings, allowances);
  const read = (id: string) => prisma.salesOrder.findUniqueOrThrow({ where: { id } });
  const trail = (id: string) => prisma.orderAuditLog.findMany({ where: { orderId: id }, orderBy: [{ timestamp: 'asc' }, { id: 'asc' }], take: 50 });
  const events = async (type: string, orderId: string) =>
    (await prisma.outboxEvent.findMany({ orderBy: { createdAt: 'asc' }, take: 200 })).map((e) => e.value as any).filter((v) => v.eventType === type && v.orderId === orderId);
  /** A delivery order loaded and checked, ready to be released. */
  const loaded = async (over: Record<string, unknown> = {}) => {
    const id = (await orders.createOrder(actor, 'tok', 'CTL', form())).id as string;
    await prisma.salesOrder.update({ where: { id }, data: { status: OrderStatus.LOAD_CHECKED, deliveryTripId: tid('trip-1'), tripNumber: 'TRIP-N-1', ...over } });
    return id;
  };
  const release = (orderId: string, invoiceNo: string | null) =>
    workflow.handleTripReleased({ tripId: tid('trip-1'), tripNumber: 'TRIP-N-1', vehicleReg: 'KL-01-AB-1', releasedBy: actor.id, releasedAt: new Date().toISOString(), orders: [{ orderId, invoiceNo, grandTotal: 2, extraCharges: 0, stopPriority: 1 }] });

  try {
    await check('A counter sale while Tally numbers: completed at once, invoiced with no number; the trail and counter_completed say so; document_minted then stamps it', async () => {
      numbers.invoiceNo = null;
      numbers.receiptNo = 'RCT-00001/26-27';
      const sale = await counter.counterSale(actor, 'tok', 'CTL', newSale(3));
      const id = sale.orderId;
      const done = await read(id);
      assert.deepStrictEqual([done.status, done.invoiceNo, done.invoicedAt !== null, done.invoiceDate !== null, done.receiptNo], [OrderStatus.COMPLETED_COUNTER, null, true, true, 'RCT-00001/26-27']);
      assert.strictEqual(sale.invoiceNo, null, 'the answer says no number yet');
      const note = (await trail(id)).map((t) => t.note ?? '').find((n) => n.startsWith('COUNTER_SALE: '));
      assert.strictEqual(note, 'COUNTER_SALE: Invoice (number pending from Tally), receipt RCT-00001/26-27 (CASH)');
      const [completed] = await events('choice.order.counter_completed', id);
      assert.deepStrictEqual([completed.invoiceNo, completed.receiptNo, typeof completed.invoiceDate], [null, 'RCT-00001/26-27', 'string']);
      await workflow.handleDocumentMinted(minted(id, { docNo: 'CR-00007/26-27', invoicedAt: done.invoicedAt!.toISOString() }));
      const numbered = await read(id);
      assert.deepStrictEqual([numbered.invoiceNo, numbered.status, numbered.invoicedAt!.getTime()], ['CR-00007/26-27', OrderStatus.COMPLETED_COUNTER, done.invoicedAt!.getTime()]);
      assert.ok((await trail(id)).some((t) => t.note === 'Document CR-00007/26-27: e-Invoice PENDING_RETRY, e-Way Bill NOT_APPLICABLE'));
    });

    await check('document_minted is applied once: twice, out of order (an older event after the IRN), and by 8 consumers at once: one change, one trail line', async () => {
      numbers.receiptNo = null;
      const { orderId: id } = await counter.counterSale(actor, 'tok', 'CTL', newSale(2));
      const first = minted(id, { docNo: 'CR-00008/26-27' });
      const lines = async () => (await trail(id)).filter((t) => t.note?.startsWith('Document CR-00008/26-27')).length;
      await Promise.all(Array.from({ length: 8 }, () => workflow.handleDocumentMinted(first)));
      assert.strictEqual((await read(id)).invoiceNo, 'CR-00008/26-27');
      assert.strictEqual(await lines(), 1, '8 at once: one trail line');
      await workflow.handleDocumentMinted(first);
      assert.strictEqual(await lines(), 1, 'delivered again: nothing');
      // The IRN later (the retry worker): it is added; the first event again after it changes nothing
      await workflow.handleDocumentMinted(minted(id, { docNo: 'CR-00008/26-27', irn: 'IRN-8', ackNo: 'ACK-8', einvoiceStatus: 'GENERATED' }));
      await workflow.handleDocumentMinted(first);
      const after = await read(id);
      assert.deepStrictEqual([after.invoiceNo, (after.einvoice as any)?.irn], ['CR-00008/26-27', 'IRN-8']);
      assert.strictEqual(await lines(), 2, 'one line for the number, one for the IRN');
      // Another number for the same order is never stamped over the one held
      logged.length = 0;
      await workflow.handleDocumentMinted(minted(id, { docNo: 'CR-00099/26-27' }));
      assert.strictEqual((await read(id)).invoiceNo, 'CR-00008/26-27');
      assert.ok(logged.some((l) => l.includes('keeping CR-00008/26-27')), 'logged');
      // A credit note's document or an event without a number is not the order's invoice
      await workflow.handleDocumentMinted(minted(id, { docType: 'CN', docNo: 'CN-1' }));
      await workflow.handleDocumentMinted(minted(id, { docNo: null }));
      assert.strictEqual((await read(id)).invoiceNo, 'CR-00008/26-27');
    });

    await check('step 5-1: an invoice number is unique per company and financial year: one number on 31 Mar 2027 and on 1 Apr 2027 (00:10 IST) both stamped; a third in the first year kept out; a replay changes nothing', async () => {
      numbers.receiptNo = null;
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await counter.counterSale(actor, 'tok', 'CTL', newSale(2))).orderId);
      const at = (instant: string, date: string) => ({ docNo: 'CW-FY-1', invoicedAt: instant, invoiceDate: date });
      await workflow.handleDocumentMinted(minted(ids[0], at('2027-03-31T06:30:00.000Z', '2027-03-31')));
      // 00:10 IST on 1 April is 18:40 UTC on 31 March: compliance dated it 1 April, the new year
      const next = minted(ids[1], at('2027-03-31T18:40:00.000Z', '2027-04-01'));
      await workflow.handleDocumentMinted(next);
      await assert.rejects(workflow.handleDocumentMinted(minted(ids[2], at('2026-04-01T06:30:00.000Z', '2026-04-01'))), /still on another order/);
      const [first, second, third] = await Promise.all(ids.map(read));
      assert.deepStrictEqual([first.invoiceNo, second.invoiceNo, third.invoiceNo], ['CW-FY-1', 'CW-FY-1', null], 'one number, two years; the same year twice is kept out');
      const years = await pg.query(`SELECT "invoiceFy" AS y FROM sales_orders WHERE id = ANY($1::uuid[]) ORDER BY "invoiceDate"`, [ids]);
      assert.deepStrictEqual(years.rows.map((r) => r.y), [2026, 2026, 2027], 'invoiceFy from the invoice date: 1 Apr 2026 and 31 Mar 2027 one year, 1 Apr 2027 the next');
      const lines = async () => (await trail(ids[1])).filter((t) => t.note?.startsWith('Document CW-FY-1')).length;
      await workflow.handleDocumentMinted(next);
      assert.strictEqual(await lines(), 1, 'replayed: nothing changes');
    });

    await check('A trip release without a number invoices the order (released, invoicedAt) with none and logs no mismatch; document_minted then stamps it', async () => {
      const id = await loaded();
      logged.length = 0;
      await release(id, null);
      const out = await read(id);
      assert.deepStrictEqual([out.status, out.invoiceNo, out.invoicedAt !== null, out.releasedAt !== null], [OrderStatus.ASSIGNED_TO_VEHICLE, null, true, true]);
      assert.deepStrictEqual(logged, [], 'no "event says null" error');
      assert.ok((await trail(id)).some((t) => t.note === 'ASSIGNED_TO_VEHICLE: Invoice (number pending from Tally); released on TRIP-N-1 stop 1 on KL-01-AB-1'));
      await workflow.handleDocumentMinted(minted(id, { docNo: 'CW-00011/26-27' }));
      assert.strictEqual((await read(id)).invoiceNo, 'CW-00011/26-27');
    });

    await check('A re-release whose event has no number keeps the number the order got meanwhile; one with a number keeps the order\'s', async () => {
      const id = await loaded({ invoiceNo: 'CW-00012/26-27', invoicedAt: new Date('2026-12-02T05:00:00.000Z'), invoiceDate: new Date('2026-12-02'), releasedAt: new Date('2026-12-02T05:00:00.000Z') });
      logged.length = 0;
      await release(id, null);
      const out = await read(id);
      assert.deepStrictEqual([out.status, out.invoiceNo], [OrderStatus.ASSIGNED_TO_VEHICLE, 'CW-00012/26-27']);
      assert.deepStrictEqual(logged, []);
      assert.ok((await trail(id)).some((t) => t.note?.startsWith('RERELEASED: Already invoiced as CW-00012/26-27; out again on TRIP-N-1')));
    });

    await check('document_minted read before trip_released (another topic): the release keeps the number and the IRN it brought, and writes none of its own over them', async () => {
      const id = await loaded();
      await workflow.handleDocumentMinted(minted(id, { docNo: 'CW-00014/26-27', irn: 'IRN-14', ackNo: 'ACK-14', einvoiceStatus: 'GENERATED' }));
      assert.deepStrictEqual([(await read(id)).status, (await read(id)).invoiceNo], [OrderStatus.LOAD_CHECKED, 'CW-00014/26-27'], 'stamped, the status untouched');
      logged.length = 0;
      await workflow.handleTripReleased({
        tripId: tid('trip-1'), tripNumber: 'TRIP-N-1', vehicleReg: 'KL-01-AB-1', releasedBy: actor.id, releasedAt: new Date().toISOString(),
        orders: [{ orderId: id, invoiceNo: null, grandTotal: 2, extraCharges: 0, stopPriority: 1, einvoice: { status: 'PENDING_RETRY' } }],
      });
      const out = await read(id);
      assert.deepStrictEqual([out.status, out.invoiceNo, (out.einvoice as any)?.irn], [OrderStatus.ASSIGNED_TO_VEHICLE, 'CW-00014/26-27', 'IRN-14']);
      assert.deepStrictEqual(logged, []);
      assert.ok((await trail(id)).some((t) => t.note === 'ASSIGNED_TO_VEHICLE: Invoice CW-00014/26-27; released on TRIP-N-1 stop 1 on KL-01-AB-1'));
    });

    await check('The sister company\'s incoming waits for the seller\'s number: an invoiced, released sale to it without one is on neither view; numbered, it is', async () => {
      const id = await loaded({ sisterCompany: 'FS' });
      await release(id, null);
      const seen = async () => {
        const { rows: heads } = await pg.query(`SELECT invoice_no FROM v_sister_invoices WHERE invoice_id = $1::uuid`, [id]);
        const { rows: lines } = await pg.query(`SELECT line_id FROM v_sister_invoice_lines WHERE invoice_id = $1::uuid`, [id]);
        return [heads.map((h) => h.invoice_no), lines.length];
      };
      assert.deepStrictEqual(await seen(), [[], 0]);
      await workflow.handleDocumentMinted(minted(id, { docNo: 'CW-00013/26-27' }));
      assert.deepStrictEqual(await seen(), [['CW-00013/26-27'], 1]);
    });

    // 0.2.0 step 5-14: the counter receipts list (GET /orders/receipts), which showed receivables' number for a receipt the order held
    // none for, was removed (API-CLEANUP section 2); the order keeps the receipt id until voucher.numbered brings the number (below)
    await check('The counter receipt by its reference: receivables answering no number keeps the receipt id and no number', async () => {
      numbers.receiptNo = null;
      const { orderId: id } = await counter.counterSale(actor, 'tok', 'CTL', newSale(4));
      const done = await read(id);
      assert.deepStrictEqual([done.receiptId, done.receiptNo], [tid(`rct-${id}`), null]);
      const note = (await trail(id)).map((t) => t.note ?? '').find((n) => n.startsWith('COUNTER_SALE: '));
      assert.strictEqual(note, 'COUNTER_SALE: Invoice (number pending from Tally), receipt (number pending from Tally) (CASH)');
    });

    await check('4-3: Tally\'s receipt number from voucher.numbered (kind RECEIPT) is stored on the order: 8 copies at once write once and trail once; never replaces a number; other kinds and other receipts change nothing', async () => {
      numbers.receiptNo = null;
      const { orderId: id } = await counter.counterSale(actor, 'tok', 'CTL', newSale(5));
      const receiptId = tid(`rct-${id}`);
      const tallyConsumer = new TallyNumbersConsumer({ get: (_k: string, d: unknown) => d } as any, {} as any, workflow);
      const msg = (over: Record<string, unknown> = {}) => ({
        topic: 'tally-sync-events',
        message: {
          headers: { eventType: Buffer.from('choice.tally.voucher_numbered') },
          value: Buffer.from(JSON.stringify({ eventId: `${tid('job-r5')}:NUMBERED`, eventType: 'choice.tally.voucher_numbered', companyId: 'CTL', kind: 'RECEIPT', docId: receiptId, number: '17', ...over })),
        },
      }) as any;
      const lines = async () => (await trail(id)).filter((t) => t.note === 'Receipt 17: numbered by Tally').length;
      // A sale's number, or a receipt of another order, is not this order's receipt
      assert.strictEqual(await tallyConsumer.handle(msg({ kind: 'SALES', docId: id })), false);
      assert.strictEqual((await read(id)).receiptNo, null);
      assert.strictEqual(await tallyConsumer.handle(msg({ docId: tid('rct-nobody') })), false);
      assert.strictEqual(await tallyConsumer.handle(msg({ docId: 'not-a-uuid' })), false);
      assert.strictEqual((await read(id)).receiptNo, null);
      const took = await Promise.all(Array.from({ length: 8 }, () => tallyConsumer.handle(msg())));
      assert.deepStrictEqual([took.filter(Boolean).length, (await read(id)).receiptNo, await lines()], [1, '17', 1], '8 at once: one change, one trail line');
      assert.strictEqual(await tallyConsumer.handle(msg()), false, 'replayed: nothing');
      assert.strictEqual(await tallyConsumer.handle(msg({ eventId: 'other', number: '18' })), false, 'another number never replaces it');
      assert.strictEqual((await read(id)).receiptNo, '17');
      assert.strictEqual(await tallyConsumer.handle(msg({ eventId: 'again', number: '19', previousNumber: '17' })), true, 'deleted in Tally and sent again: its new number');
    });

    await check('A bill deleted in Tally: marked, its number goes to the next bill and both are found by it; sent again it takes the new number; cancelled there and back; the list filters each', async () => {
      numbers.receiptNo = null;
      const tallyConsumer = new TallyNumbersConsumer({ get: (_k: string, d: unknown) => d } as any, {} as any, workflow);
      const told = (type: string, over: Record<string, unknown>) =>
        tallyConsumer.handle({ topic: 'tally-sync-events', message: { headers: {}, value: Buffer.from(JSON.stringify({ eventId: 'e', eventType: `choice.tally.${type}`, companyId: 'CTL', kind: 'SALES', ...over })) } } as any);
      const [a, b] = [(await counter.counterSale(actor, 'tok', 'CTL', newSale(2))).orderId, (await counter.counterSale(actor, 'tok', 'CTL', newSale(2))).orderId];
      await workflow.handleDocumentMinted(minted(a, { docNo: 'CW-GONE-1' }));
      // compliance's message before tally-sync's: it waits
      await assert.rejects(workflow.handleDocumentMinted(minted(b, { docNo: 'CW-GONE-1' })), /still on another order/);
      assert.strictEqual(await told('voucher_numbered', { docId: b, number: 'CW-GONE-1', removedDocIds: [a] }), true);
      await workflow.handleDocumentMinted(minted(b, { docNo: 'CW-GONE-1' }));
      assert.deepStrictEqual([(await read(a)).tallyGone, (await read(a)).invoiceNo, (await read(b)).tallyGone, (await read(b)).invoiceNo], ['REMOVED', 'CW-GONE-1', null, 'CW-GONE-1']);
      const listed = async (tally?: string) => (await pg.query(`SELECT id FROM sales_orders WHERE "invoiceNo" = 'CW-GONE-1' AND ${tally === 'REMOVED' ? `"tallyGone" = 'REMOVED'` : 'TRUE'}`)).rows.map((r) => r.id);
      assert.deepStrictEqual([(await listed()).length, await listed('REMOVED')], [2, [a]]);
      await workflow.handleDocumentMinted(minted(a, { docNo: 'CW-GONE-2' }));
      assert.deepStrictEqual([(await read(a)).invoiceNo, (await read(a)).tallyGone], ['CW-GONE-2', null], 'sent again');
      await told('voucher_standing', { docId: b, standing: 'CANCELLED' });
      assert.strictEqual((await read(b)).tallyGone, 'CANCELLED');
      await told('voucher_standing', { docId: b, standing: 'IN_TALLY' });
      assert.strictEqual((await read(b)).tallyGone, null);
    });
    await check('step 4-4 (D2-40): an order brought in from Tally is TALLY, its events say fromTally; one made in the app is CHOICE_ERP; GET /orders and /orders/:id show origin', async () => {
      // The bring-in through its own service: Tally's number, adopted by compliance (a stand-in that answers it)
      const catalog = { id: tid('i1'), sku: 'ITEM', name: 'Test item', primaryUom: 'Nos', hsnCode: '0401', gstRate: amt(0), dormant: false, mrp: amt(0), uomPrecision: 0 };
      const inventory: any = {
        findCatalogItems: async (ids: string[]) => new Map(ids.filter((i) => i === catalog.id).map((i) => [i, catalog])),
        godownNames: async (_c: string, ids: string[]) => new Map(ids.filter((g) => g === tid('g1')).map((g) => [g, 'Main Godown'])),
        availableStock: async () => new Map([[`${tid('i1')}|${tid('g1')}`, amt(100)]]),
      };
      const reader: any = { ...customerReader, billWithRef: async () => null, receiptsOfOrder: async () => [] };
      const bringIn = new TallyBringInService(prisma as any, reader, inventory, { ...settings, invoiceDocument: async () => null }, lifecycle, pricing, orders, counter);
      numbers.invoiceNo = 'CW-T44/26-27';
      const res: any = await bringIn.bringIn(actor, 'tok', 'CTL', {
        dryRun: false, sourceRequestId: 'tally-bring-in:t44:sale', tallyOrigin: { masterId: 4404, voucherNo: 'CW-T44/26-27', voucherDate: businessToday() },
        customerId: tid('c44'), channel: 'INSTITUTIONAL', invoiceNo: 'CW-T44/26-27', lines: [{ itemId: tid('i1'), godownId: tid('g1'), qty: 2, rate: 1 }], tallyTotal: 2,
      } as any);
      numbers.invoiceNo = null;
      const brought = await read(res.orderId);
      assert.deepStrictEqual([brought.origin, brought.status, brought.invoiceNo, brought.tallyMasterId, brought.tallyBroughtInAt !== null], ['TALLY', OrderStatus.COMPLETED_COUNTER, 'CW-T44/26-27', 4404, true]);
      const [completed] = await events('choice.order.counter_completed', brought.id);
      const [charged] = await events('choice.order.charged_to_account', brought.id);
      assert.deepStrictEqual([completed.fromTally, completed.tallyMasterId, charged.fromTally, charged.tallyMasterId], [true, 4404, true, 4404]);

      // A counter sale made in the app
      const { orderId: madeId } = await counter.counterSale(actor, 'tok', 'CTL', newSale(1));
      const made = await read(madeId);
      assert.strictEqual(made.origin, 'CHOICE_ERP');
      const [madeEvent] = await events('choice.order.counter_completed', madeId);
      assert.strictEqual('fromTally' in madeEvent, false);

      // The API: the detail and the list carry origin; tallyOrigin only on the brought-in one
      const ordersApi = new OrdersService(prisma as any, reader, {} as any, {} as any, lifecycle, pricing, settings, allowances);
      const detail: any = await ordersApi.getOrder('CTL', brought.id);
      assert.deepStrictEqual([detail.origin, detail.tallyOrigin?.masterId], ['TALLY', 4404]);
      const madeDetail: any = await ordersApi.getOrder('CTL', madeId);
      assert.deepStrictEqual([madeDetail.origin, madeDetail.tallyOrigin], ['CHOICE_ERP', null]);
      const listed: any = await ordersApi.listOrders('CTL', { page: 1, limit: 50, sortBy: 'createdAt', sortOrder: 'desc', customerId: tid('c44') } as any);
      assert.deepStrictEqual(listed.items.map((o: any) => [o.id, o.origin]), [[brought.id, 'TALLY']]);
      const listedMade: any = await ordersApi.listOrders('CTL', { page: 1, limit: 50, sortBy: 'createdAt', sortOrder: 'desc', customerId: tid('c1') } as any);
      assert.ok(listedMade.items.length > 0 && listedMade.items.every((o: any) => o.origin === 'CHOICE_ERP'));
    });
  } finally {
    await prisma.$disconnect();
    await pg.end();
  }

  for (const [name, ok, error] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${error ? `\n      ${error.split('\n').slice(0, 8).join('\n      ')}` : ''}`);
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed} of ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

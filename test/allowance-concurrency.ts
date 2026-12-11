/**
 * The supervisor's credit allowance on PostgreSQL itself (release 0.1.0, S2; choice-doc plans/0.1.0/S2-CREDIT.md 3.7): bills sent
 * at the same moment against the last of an allowance never pass for more than it has, two supervisors giving one at the same
 * moment never leave two live allowances, and the init migration and the contract views apply. The order paths are the real
 * services over a real database; only the readers of other services' data and the price check are stand-ins.
 *
 * It fills the database it is given, so it refuses one that already has this service's tables. Run it against a throwaway
 * container and remove it afterwards:
 *
 *   docker network create allowance-test
 *   docker run -d --name allowance-pg --network allowance-test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=choice_order_db postgres:16-alpine
 *   docker run --rm --network allowance-test -v <repo>:/app -v <node_modules volume>:/app/node_modules -w /app \
 *     -e ALLOWANCE_TEST_DATABASE_URL=postgresql://postgres:test@allowance-pg:5432/choice_order_db choice-node26-openssl \
 *     bash -c "npx prisma generate && npm run test:allowance-db"
 *   docker rm -f allowance-pg && docker network rm allowance-test
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { OrderStatus, Prisma, PrismaClient } from '@prisma/client';
import { OrdersService } from '../src/modules/orders/orders.service';
import { OrderWorkflowService } from '../src/modules/orders/order-workflow.service';
import { OrderLifecycleService } from '../src/modules/orders/order-lifecycle.service';
import { CreditAllowanceService } from '../src/modules/orders/credit-allowance.service';
import { OutboxService } from '../src/infrastructure/messaging/outbox.service';
import { businessToday, toDbDate } from '../src/common/utils/date.util';
import { seedId } from '../prisma/seed-ids';
/** A test row's id by its readable name (D2-22b: ids are uuid columns): the same name gives the same id. */
const tid = (name: string): string => seedId(`test:${name}`);

Logger.overrideLogger(false);

const url = process.env.ALLOWANCE_TEST_DATABASE_URL;
const amt = (n: number | string) => new Prisma.Decimal(n);
const billing = (n: number) => ({ id: tid(`usr-bil-${n}`), role: 'BILLING' });
const sup = { id: tid('usr-sup'), role: 'SUPERVISOR' };
const rules = { companyStateCode: '32', warnPct: 80, overdueGraceDays: 30, ewayThreshold: 50000 };

// Every customer is at its limit: any bill on credit goes over it, a block the allowance may pass
const customer = (id: string): any => ({
  customerId: id, code: id.toUpperCase(), name: `Customer ${id}`, customerType: 'HORECA', gstin: null, stateCode: '32', priceLevelCode: null,
  creditDays: 30, creditCycle: null, active: true, creditLimit: amt(100000), currentOutstanding: amt(100000), overdueAmount: amt(0), oldestOverdueDueDate: null,
  oldestOverdueRef: null, companyId: 'CTL', channel: 'INSTITUTIONAL', seriesPrefix: 'CW', ownerId: null, sisterCompany: null,
});

const priced = (items: any[]) => {
  const lines = items.map((l) => {
    const total = amt(l.unitPrice).times(l.quantity);
    return {
      itemId: l.itemId, sku: 'MILK1', itemName: 'Milk 1L', uom: 'Nos', hsnCode: '0401', godownId: l.godownId, requestedQty: amt(l.quantity), unitPrice: amt(l.unitPrice),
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

const form = (customerId: string, amount: number): any => ({
  customerId, deliveryRequired: true, paymentMode: 'CREDIT', submitToInventory: true, priority: 'STANDARD', items: [{ itemId: tid('i1'), godownId: tid('g1'), quantity: 1, unitPrice: amount }],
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

async function prepare(databaseUrl: string) {
  const pg = new Client({ connectionString: databaseUrl });
  await pg.connect();
  try {
    const { rows } = await pg.query(`SELECT to_regclass('public.sales_orders') AS t`);
    if (rows[0].t !== null) throw new Error('This database already has order-sales tables: give the test a throwaway database.');
    await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
    await pg.query(readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8'));
  } finally {
    await pg.end();
  }
}

async function main() {
  if (!url) {
    console.error('Set ALLOWANCE_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
    process.exitCode = 1;
    return;
  }
  await prepare(url);
  const withPool = `${url}${url.includes('?') ? '&' : '?'}connection_limit=20`;
  process.env.ORDERS_DATABASE_URL = withPool;
  process.env.ORDERS_DATABASE_DIRECT_URL = url;
  const prisma = new PrismaClient({ datasources: { db: { url: withPool } } });
  const lifecycle = new OrderLifecycleService(new OutboxService());
  const customerReader = { getCreditSnapshot: async (id: string) => customer(id), activeCounterReceipt: async () => null };
  const settings = { getSettings: async () => rules, liveDocuments: async () => [] };
  const pricing = { assertLevel: async () => undefined, priceOrder: async (_ctx: any, items: any[]) => priced(items), assertStock: async () => undefined };
  const allowances = new CreditAllowanceService(prisma as any, lifecycle, customerReader as any, { namesOf: async () => new Map() } as any);
  const orders = new OrdersService(prisma as any, customerReader as any, {} as any, {} as any, lifecycle, pricing as any, settings as any, allowances);
  const workflow = new OrderWorkflowService(prisma as any, lifecycle, orders, customerReader as any, {} as any, settings as any, allowances, { isReleasing: async () => false } as any);
  const today = toDbDate(businessToday());
  const usedToday = async (customerId: string) => {
    const a = await prisma.creditAllowance.findFirst({ where: { customerId, status: 'ACTIVE' } });
    const d = a ? await prisma.creditAllowanceDay.findUnique({ where: { allowanceId_businessDate: { allowanceId: a.id, businessDate: today } } }) : null;
    return d?.used.toString() ?? '0';
  };
  /** A bill held on credit, approved with an allowance of `perDay`: the bill is its first use. */
  const grant = async (customerId: string, bill: number, perDay: number) => {
    const held: any = await orders.createOrder(billing(0), 'tok', 'CTL', form(customerId, bill));
    assert.strictEqual(held.status, OrderStatus.CREDIT_HOLD);
    return workflow.approveCredit(sup, 'CTL', held.id, { note: 'Owner called', allowance: { kind: 'STANDING', amount: perDay } });
  };

  try {
    await check('The init migration and the contract views apply to an empty PostgreSQL 16', async () => {
      const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS n FROM pg_indexes WHERE indexname = 'credit_allowances_one_active_per_customer'`;
      assert.strictEqual(Number(n), 1);
      const [{ v }] = await prisma.$queryRaw<{ v: bigint }[]>`SELECT COUNT(*) AS v FROM pg_views WHERE viewname = 'v_analytics_credit_allowance_uses'`;
      assert.strictEqual(Number(v), 1);
    });

    await check('Two bills at the same moment against the last ₹600: exactly one passes, the other is held, ₹600 used', async () => {
      await grant(tid('c-two'), 400, 1000);
      assert.strictEqual(await usedToday(tid('c-two')), '400');
      const both: any[] = await Promise.all([orders.createOrder(billing(1), 'tok', 'CTL', form(tid('c-two'), 600)), orders.createOrder(billing(2), 'tok', 'CTL', form(tid('c-two'), 600))]);
      assert.deepStrictEqual(both.map((o) => o.status).sort(), [OrderStatus.CREDIT_HOLD, OrderStatus.PENDING_INVENTORY].sort());
      assert.strictEqual(await usedToday(tid('c-two')), '1000');
      const passed = both.find((o) => o.status === OrderStatus.PENDING_INVENTORY);
      const held = both.find((o) => o.status === OrderStatus.CREDIT_HOLD);
      assert.deepStrictEqual([passed.creditOverrideApproved, passed.creditOverrideBy, passed.creditAllowanceAmount], [false, null, 600]);
      assert.strictEqual(await prisma.creditOverride.count({ where: { orderId: held.id, status: 'PENDING' } }), 1);
      assert.strictEqual(await prisma.creditOverride.count({ where: { orderId: passed.id } }), 0, 'a pass opens no override request');
    });

    await check('Twelve bills of ₹150 at the same moment against ₹600 left: four pass, eight are held, never more than the allowance', async () => {
      await grant(tid('c-many'), 400, 1000);
      const all: any[] = await Promise.all(Array.from({ length: 12 }, (_, i) => orders.createOrder(billing(i + 1), 'tok', 'CTL', form(tid('c-many'), 150))));
      const passed = all.filter((o) => o.status === OrderStatus.PENDING_INVENTORY);
      assert.deepStrictEqual([passed.length, all.length - passed.length], [4, 8]);
      assert.strictEqual(await usedToday(tid('c-many')), '1000');
      const uses = await prisma.creditAllowanceUse.findMany({ where: { allowance: { customerId: tid('c-many') }, kind: 'USE' } });
      assert.deepStrictEqual([uses.length, uses.reduce((s, u) => s.plus(u.amount), amt(0)).toString()], [5, '1000'], 'the approved bill and four passes');
      const audits = await prisma.orderAuditLog.count({ where: { orderId: { in: passed.map((o) => o.id) }, note: { startsWith: 'CREDIT_ALLOWANCE_USED' } } });
      assert.strictEqual(audits, 4);
    });

    await check('A use waits for one in flight on the same day, then decides on the row it left: ₹300 fitted before, not after ₹400 more', async () => {
      await grant(tid('c-wait'), 400, 1000); // ₹600 left
      let firstClaimed!: () => void;
      const claimed = new Promise<void>((resolve) => (firstClaimed = resolve));
      const first = prisma.$transaction(
        async (tx) => {
          const c = await allowances.claim(tx as any, 'CTL', tid('c-wait'), amt(400));
          firstClaimed();
          await new Promise((resolve) => setTimeout(resolve, 600)); // holds the day's row, uncommitted
          return c;
        },
        { timeout: 15_000 },
      );
      await claimed;
      const started = Date.now();
      // Against the committed row (₹400 used) ₹300 fits; against the row the first leaves (₹800 used) it does not
      const second = await prisma.$transaction((tx) => allowances.claim(tx as any, 'CTL', tid('c-wait'), amt(300)), { timeout: 15_000 });
      const waited = Date.now() - started;
      const one = await first;
      assert.deepStrictEqual([one?.amount.toString(), one?.leftAfter.toString()], ['400', '200']);
      assert.strictEqual(second, null, 'the second re-checked used + 300 <= 1000 on the latest row');
      assert.ok(waited >= 400, `the second waited for the first to commit (${waited} ms)`);
      assert.strictEqual(await usedToday(tid('c-wait')), '800');
      const third = await prisma.$transaction((tx) => allowances.claim(tx as any, 'CTL', tid('c-wait'), amt(200)));
      assert.strictEqual(third?.leftAfter.toString(), '0', 'what is left still fits');
    });

    await check('A bill cancelled the same day gives its amount back on the database too', async () => {
      await grant(tid('c-back'), 400, 1000);
      const passed: any = await orders.createOrder(billing(1), 'tok', 'CTL', form(tid('c-back'), 500));
      assert.strictEqual(await usedToday(tid('c-back')), '900');
      await workflow.cancelOrder(billing(1), 'CTL', passed.id, { reason: 'Customer changed mind' });
      assert.strictEqual(await usedToday(tid('c-back')), '400');
      const kinds = (await prisma.creditAllowanceUse.findMany({ where: { orderId: passed.id }, orderBy: { kind: 'asc' } })).map((u) => [u.kind, u.amount.toString()]);
      assert.deepStrictEqual(kinds, [['USE', '500'], ['RETURN', '500']]);
    });

    await check('Two supervisors give an allowance for the same customer at the same moment: never two live ones', async () => {
      const a: any = await orders.createOrder(billing(1), 'tok', 'CTL', form(tid('c-race'), 300));
      const b: any = await orders.createOrder(billing(2), 'tok', 'CTL', form(tid('c-race'), 300));
      const outcomes = await Promise.allSettled([
        workflow.approveCredit(sup, 'CTL', a.id, { note: 'One', allowance: { kind: 'TODAY', amount: 1000 } }),
        workflow.approveCredit({ id: tid('usr-sup-2'), role: 'SUPERVISOR' }, 'CTL', b.id, { note: 'Two', allowance: { kind: 'TODAY', amount: 2000 } }),
      ]);
      const refused = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];
      for (const r of refused) assert.strictEqual(r.reason?.getResponse?.().error, 'ALLOWANCE_CHANGED', String(r.reason));
      assert.ok(refused.length <= 1);
      assert.strictEqual(await prisma.creditAllowance.count({ where: { customerId: tid('c-race'), status: 'ACTIVE' } }), 1);
      if (refused.length === 0) assert.strictEqual(await prisma.creditAllowance.count({ where: { customerId: tid('c-race'), status: 'ENDED' } }), 1, 'one after the other: the later ends the earlier');
    });

    await check('Revoked: the next bill is held; the database refuses a second live allowance and a day below zero', async () => {
      const given: any = await grant(tid('c-rev'), 100, 1000);
      await allowances.revoke(sup, 'CTL', given.creditAllowance.id, { reason: 'Payment bounced' });
      const next: any = await orders.createOrder(billing(1), 'tok', 'CTL', form(tid('c-rev'), 100));
      assert.strictEqual(next.status, OrderStatus.CREDIT_HOLD);
      // c-many has its live allowance: a second ACTIVE row for it breaks the partial unique index (the only unique key on these columns)
      await assert.rejects(
        prisma.$executeRaw`INSERT INTO credit_allowances (id, "companyId", "customerId", "customerName", kind, "amountPerDay", "startDate", status, "sourceOrderId", "sourceOrderNo", "grantedBy", reason, "updatedAt") VALUES (${tid('al-dup')}::uuid, 'CTL', ${tid('c-many')}::uuid, 'x', 'TODAY', 1, CURRENT_DATE, 'ACTIVE', ${tid('o')}::uuid, 'o', 'u', 'r', NOW())`,
        new RegExp(`23505[\\s\\S]*\\("companyId", "customerId"\\)=\\(CTL, ${tid('c-many')}\\) already exists`),
      );
      // An ENDED one beside it is fine: the index covers ACTIVE rows only
      await prisma.$executeRaw`INSERT INTO credit_allowances (id, "companyId", "customerId", "customerName", kind, "amountPerDay", "startDate", status, "sourceOrderId", "sourceOrderNo", "grantedBy", reason, "updatedAt") VALUES (${tid('al-old')}::uuid, 'CTL', ${tid('c-many')}::uuid, 'x', 'TODAY', 1, CURRENT_DATE, 'ENDED', ${tid('o')}::uuid, 'o', 'u', 'r', NOW())`;
      await assert.rejects(prisma.$executeRaw`UPDATE credit_allowance_days SET used = -1`, /credit_allowance_days_used_not_negative/);
      await assert.rejects(prisma.$executeRaw`UPDATE credit_allowances SET "amountPerDay" = 0`, /credit_allowances_amount_positive/);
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

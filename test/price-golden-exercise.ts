/**
 * Which price applies (P6e). First the golden cases: prices as they were resolved on 25 Nov 2026, before price levels became data
 * (test/fixtures/price.golden.json, recorded from that code and never recorded again): every seeded level and channel, with and
 * without a customer's price, batches and MRP. The same answers now, with no rule, no fallback and the levels every company starts
 * with. Then the cases of the new rules, fixed here: every kind and scope, precedence, decimals, fallbacks, dates, a saved price that
 * is behind. In memory.
 *
 *   npx ts-node test/price-golden-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { applicablePrice, CustomerPriceRow, CustomerPriceRule, PriceFacts, PriceLevelFact } from '../src/common/utils/customer-price.util';
import { channelPriceLevel } from '../src/modules/orders/channel-policy';
import { OrderPricingService } from '../src/modules/orders/order-pricing.service';
import { lineAmounts } from '../src/common/utils/gst-calc.util';
import { invoiceRateLines, priceCheckView, rateOverrideDetails } from '../src/modules/orders/price-check';
import { BASE_LEVELS } from './price-kit';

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
const D = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n);
const golden = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'price.golden.json'), 'utf8'));
const KEYS = ['rate', 'listPrice', 'source', 'customer', 'deviationPct', 'needsReason', 'reasonMissing', 'cutHold', 'above', 'belowCost', 'belowMinMargin', 'shortShelf', 'cost', 'marginPct'];

/**
 * The same case on the code as it is now. A customer who was at a level on the institutional channel has it as its own level (and
 * one at INSTITUTIONAL none, asked both ways); on the other channels the level came from the channel, so the customer has none.
 */
async function run(c: any, own: string | null) {
  const item = golden.items[c.item];
  const inventory: any = {
    findCatalogItems: async (ids: string[]) =>
      new Map(ids.map((id) => [id, { id, sku: 'OIL1', name: 'Sunflower Oil 1L', primaryUom: 'Nos', hsnCode: '1512', gstRate: D(5), dormant: false, mrp: D(item.mrp), uomPrecision: 0, brandId: 'b1', categoryId: 'c1' }])),
    priceLevels: async () => BASE_LEVELS,
    itemPrices: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, Object.fromEntries(Object.entries(item.prices).map(([k, v]) => [k, D(v as number)]))])),
    itemCosts: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, D(70)])),
    batchCosts: async () => (c.batches ?? []).map((b: any) => ({ ...b, itemId: 'itm', godownId: 'gdn', lot: 1, expiryDate: golden.batchExpiry, qtyFree: D(b.qtyFree), costRate: D(b.costRate) })),
    orderReservedBatches: async () => [],
  };
  const row: CustomerPriceRow = { kind: 'FIXED', unitPrice: D(c.customerPrice ?? 1), effectiveFrom: '2026-01-01', effectiveTo: null };
  const customers: any = {
    customerPrices: async () => ({ prices: new Map(c.customerPrice === null ? [] : [['itm', { row, source: 'SAMPLES', sampleCount: 3, lastDate: '2026-10-01', levelLabel: 'S' }]]), rules: [] }),
  };
  const pricing = new OrderPricingService({ pricingSettings: { findUnique: async () => null } } as any, inventory, customers, { lastCosts: async () => null } as any);
  const level = c.orderLevel ?? channelPriceLevel({ priceLevelCode: own }, c.channel);
  const result = await pricing.check('CTL', 'cust-1', {
    priceLevel: level,
    isInterState: false,
    minShelfLifeDays: 0,
    items: [{ itemId: 'itm', godownId: 'gdn', quantity: 2, unitPrice: c.rate, rateReason: 'BULK' as any, chosenBatchId: c.chosen ?? null }],
  });
  const v: any = priceCheckView(result);
  return { level, line: Object.fromEntries(KEYS.map((k) => [k, v.lines[0][k] ?? null])), holdReasons: v.holdReasons, warnings: v.warnings, missing: v.missing, audit: rateOverrideDetails(result, level) };
}

const DAY = '2026-11-25';
const levels = (over: Record<string, string | null> = {}) =>
  new Map<string, PriceLevelFact>([...BASE_LEVELS.values(), { code: 'HOTEL', name: 'Hotels', kind: 'LIST' as const, fallbackCode: null }].map((l) => [l.code, { ...l, fallbackCode: over[l.code] ?? l.fallbackCode }]));
const item = (over: Partial<PriceFacts> = {}): PriceFacts => ({ mrp: D(150), levelPrices: { INSTITUTIONAL: D(100), CASH_AND_CARRY: D(110.5), LULU: D(95.75) }, brandId: 'b1', categoryId: 'c1', customerPrice: null, ...over });
const rule = (over: Omit<Partial<CustomerPriceRule>, 'percent'> & { percent: Prisma.Decimal.Value }): CustomerPriceRule => ({ ruleId: 'r-all', scope: 'ALL', scopeId: null, baseLevelCode: 'CASH_AND_CARRY', effectiveFrom: '2026-01-01', effectiveTo: null, ...over, percent: D(over.percent) });
const percentRow = (over: Record<string, unknown> = {}): CustomerPriceRow => ({ kind: 'PERCENT', baseLevelCode: 'CASH_AND_CARRY', percent: D(10), effectiveFrom: '2026-01-01', effectiveTo: null, unitPrice: D(121.55), basePrice: D(110.5), ...over }) as CustomerPriceRow;
const fixedRow = (over: Record<string, unknown> = {}): CustomerPriceRow => ({ kind: 'FIXED', unitPrice: D(88.4), effectiveFrom: '2026-01-01', effectiveTo: null, ...over }) as CustomerPriceRow;
const priceOf = (facts: PriceFacts, level: string, rules: CustomerPriceRule[] = [], fallbacks: Record<string, string | null> = {}) => {
  const a = applicablePrice(facts, level, { levels: levels(fallbacks), rules, day: DAY });
  return [a.source, a.price && a.price.toFixed(Math.max(2, a.price.decimalPlaces())), a.label, a.behind];
};

async function main() {
  await check(`Golden: ${golden.cases.length} cases give the prices, sources, holds and words of 25 Nov 2026`, async () => {
    assert.ok(golden.cases.length >= 100);
    for (const c of golden.cases) {
      const owns = c.channel !== 'INSTITUTIONAL' ? [null] : c.customerLevel === 'INSTITUTIONAL' ? [null, 'INSTITUTIONAL'] : [c.customerLevel];
      for (const own of owns) assert.deepStrictEqual(JSON.parse(JSON.stringify(await run(c, own))), c.expected, c.name);
    }
  });

  await check('The customer’s own level applies on every channel (the new freedom), else the channel’s', () => {
    assert.deepStrictEqual(['INSTITUTIONAL', 'RETAIL', 'LULU'].map((ch) => channelPriceLevel({ priceLevelCode: 'HOTEL' }, ch as any)), ['HOTEL', 'HOTEL', 'HOTEL']);
    assert.deepStrictEqual(['INSTITUTIONAL', 'RETAIL', 'LULU'].map((ch) => channelPriceLevel({ priceLevelCode: null }, ch as any)), ['INSTITUTIONAL', 'CASH_AND_CARRY', 'LULU']);
  });

  await check('A new level falls back, and on, to a price; MRP is the item’s; none is none', () => {
    assert.deepStrictEqual(priceOf(item(), 'HOTEL'), ['NONE', null, null, false]);
    assert.deepStrictEqual(priceOf(item(), 'HOTEL', [], { HOTEL: 'LULU' }), ['LEVEL', '95.75', 'Hotels (Lulu (S) price)', false]);
    assert.deepStrictEqual(priceOf(item(), 'HOTEL', [], { HOTEL: 'RETAIL', RETAIL: 'CASH_AND_CARRY' }), ['LEVEL', '110.50', 'Hotels (Cash & Carry price)', false]);
    assert.deepStrictEqual(priceOf(item(), 'HOTEL', [], { HOTEL: 'MRP' }), ['LEVEL', '150.00', 'Hotels (MRP price)', false]);
    assert.deepStrictEqual(priceOf(item({ mrp: D(0) }), 'HOTEL', [], { HOTEL: 'MRP' }), ['NONE', null, null, false]);
  });

  await check('Which decides: typed, then the item’s percentage, then brand, category, all, then the level', () => {
    const all = rule({ percent: 5 });
    const category = rule({ ruleId: 'r-cat', scope: 'CATEGORY', scopeId: 'c1', percent: 6 });
    const brand = rule({ ruleId: 'r-brand', scope: 'BRAND', scopeId: 'b1', percent: 7 });
    const other = rule({ ruleId: 'r-other', scope: 'BRAND', scopeId: 'b2', percent: 50 });
    const rules = [all, category, brand, other];
    assert.deepStrictEqual(priceOf(item({ customerPrice: fixedRow() }), 'LULU', rules), ['CUSTOMER', '88.40', null, false]);
    assert.deepStrictEqual(priceOf(item({ customerPrice: percentRow() }), 'LULU', rules), ['CUSTOMER_RULE', '121.55', 'Cash & Carry + 10%', false]);
    assert.deepStrictEqual(priceOf(item(), 'LULU', rules), ['CUSTOMER_RULE', '118.235', 'Cash & Carry + 7%', true], 'no saved row yet: worked out, and asked for');
    assert.deepStrictEqual(priceOf(item({ brandId: null }), 'LULU', rules).slice(1, 3), ['117.13', 'Cash & Carry + 6%']);
    assert.deepStrictEqual(priceOf(item({ brandId: null, categoryId: null }), 'LULU', rules).slice(1, 3), ['116.025', 'Cash & Carry + 5%']);
    assert.deepStrictEqual(priceOf(item(), 'LULU', [other]), ['LEVEL', '95.75', 'Lulu (S)', false]);
  });

  await check('A price has 4 decimals, half up; the sign of the percentage; the customer’s own level as the base; a base with a fallback', () => {
    const p = (percent: Prisma.Decimal.Value, base: number | null = null, baseLevelCode = 'CASH_AND_CARRY', level = 'LULU', fb = {}) =>
      priceOf(base === null ? item() : item({ levelPrices: { CASH_AND_CARRY: D(base), LULU: D(95.75) } }), level, [rule({ percent, baseLevelCode })], fb).slice(1, 3);
    assert.deepStrictEqual(p('5.263', 10), ['10.5263', 'Cash & Carry + 5.263%']);
    assert.deepStrictEqual(p('33.3333', 10.05), ['13.4', 'Cash & Carry + 33.3333%'].map((v, i) => (i === 0 ? '13.40' : v)), '13.39999665 at the 4th decimal');
    assert.deepStrictEqual(p('33.3333', 99.99), ['133.32', 'Cash & Carry + 33.3333%'], '133.31996667 at the 4th decimal');
    assert.deepStrictEqual(p('33.3333', 10.01), ['13.3467', 'Cash & Carry + 33.3333%']);
    assert.deepStrictEqual(p('0.005', 1), ['1.0001', 'Cash & Carry + 0.005%'], '1.00005 half up');
    assert.deepStrictEqual(p(5), ['116.025', 'Cash & Carry + 5%']);
    assert.deepStrictEqual(p(-2.5), ['107.7375', 'Cash & Carry - 2.5%']);
    assert.deepStrictEqual(p(0), ['110.50', 'Cash & Carry']);
    assert.deepStrictEqual(p(10, null, 'CUSTOMER_LEVEL', 'INSTITUTIONAL'), ['110.00', 'Institutional + 10%']);
    assert.deepStrictEqual(p(10, null, 'RETAIL', 'LULU', { RETAIL: 'CASH_AND_CARRY' }), ['121.55', 'Retail + 10% (Cash & Carry price)']);
    assert.deepStrictEqual(p(10, null, 'RETAIL'), ['95.75', 'Lulu (S)'], 'a base with no price: the level');
    assert.deepStrictEqual(p('-99.99', 10), ['0.001', 'Cash & Carry - 99.99%']);
    assert.deepStrictEqual(p('-99.999', 1), ['95.75', 'Lulu (S)'], '0.00001 is nothing: the level');
  });

  await check('What is saved is judged at the customer’s own level and for its state: an order at another level, a deactivated customer, a dormant item', () => {
    const onOwn = { percent: D(10), baseLevelCode: 'CUSTOMER_LEVEL' };
    const saved = { kind: 'RULE', ruleId: 'r-all', ...onOwn, effectiveFrom: '2026-01-01', effectiveTo: null, unitPrice: D(110), basePrice: D(100) } as CustomerPriceRow;
    const at = (level: string, over: Partial<PriceFacts>, customer = { level: 'INSTITUTIONAL', active: true }) => {
      const a = applicablePrice(item(over), level, { levels: levels(), rules: [rule(onOwn)], day: DAY, customer });
      return [a.price?.toString(), a.behind];
    };
    assert.deepStrictEqual(at('INSTITUTIONAL', { customerPrice: saved }), ['110', false]);
    assert.deepStrictEqual(at('LULU', { customerPrice: saved }), ['105.325', false], 'the order’s level gives another price; what is saved is right');
    assert.deepStrictEqual(at('LULU', { customerPrice: saved }, { level: 'LULU', active: true }), ['105.325', true], 'the customer moved to another level');
    assert.deepStrictEqual(at('INSTITUTIONAL', {}), ['110', true], 'a row is missing');
    assert.deepStrictEqual(at('INSTITUTIONAL', {}, { level: 'INSTITUTIONAL', active: false }), ['110', false], 'none is kept for a deactivated customer');
    assert.deepStrictEqual(at('INSTITUTIONAL', { dormant: true }), ['110', false], 'nor for a dormant item');
  });

  await check('A line is billed at 4 decimals: at its price it needs no reason and no hold, a paisa’s hundredth off it does; the amount is rounded once', async () => {
    assert.strictEqual(lineAmounts(1000, '10.5263', 5, false).taxableAmount.toFixed(2), '10526.30');
    assert.strictEqual(lineAmounts(3, '10.5263', 5, false).taxableAmount.toFixed(2), '31.58', '31.5789');
    const typed = { kind: 'FIXED', unitPrice: D('98.1234'), effectiveFrom: '2026-01-01', effectiveTo: null } as CustomerPriceRow;
    const calculated = percentRow({ percent: D('5.263'), basePrice: D(10), unitPrice: D('10.5263') });
    const at = async (row: CustomerPriceRow, rate: number) => {
      const c = { item: 'cheap', customerPrice: null, channel: 'RETAIL', rate };
      golden.items.cheap = { mrp: 150, prices: { CASH_AND_CARRY: 10 } };
      const inventory: any = {
        findCatalogItems: async (ids: string[]) => new Map(ids.map((id) => [id, { id, sku: 'S', name: 'Oil', primaryUom: 'Nos', hsnCode: '1512', gstRate: D(5), dormant: false, mrp: D(150), uomPrecision: 0, brandId: null, categoryId: null }])),
        priceLevels: async () => BASE_LEVELS, itemPrices: async () => new Map([['itm', { CASH_AND_CARRY: D(10) }]]), itemCosts: async () => new Map([['itm', D(5)]]), batchCosts: async () => [], orderReservedBatches: async () => [],
      };
      const customers: any = { customerPrices: async () => ({ prices: new Map([['itm', { row, source: 'MANUAL', sampleCount: null, lastDate: null, levelLabel: null }]]), rules: [] }) };
      const pricing = new OrderPricingService({ pricingSettings: { findUnique: async () => null } } as any, inventory, customers, { lastCosts: async () => null } as any);
      const l: any = priceCheckView(await pricing.check('CTL', 'c', { priceLevel: 'CASH_AND_CARRY', isInterState: false, items: [{ itemId: 'itm', godownId: 'g', quantity: 1, unitPrice: c.rate }] })).lines[0];
      return [l.rate, l.listPrice, l.needsReason, l.above, l.cutHold, l.reasonMissing];
    };
    assert.deepStrictEqual(await at(calculated, 10.5263), [10.5263, 10.5263, false, false, false, false]);
    assert.deepStrictEqual(await at(calculated, 10.5264), [10.5264, 10.5263, true, true, false, true]);
    assert.deepStrictEqual(await at(calculated, 10.53), [10.53, 10.5263, true, true, false, true]);
    assert.deepStrictEqual(await at(typed, 98.1234), [98.1234, 98.1234, false, false, false, false]);
    const off = invoiceRateLines([{ itemId: 'i', itemName: 'Oil', unitPrice: D('10.5264'), listPrice: D('10.5263'), rateReason: 'BULK' as any, rateNote: null }, { itemId: 'j', itemName: 'Ghee', unitPrice: D('10.5263'), listPrice: D('10.5263'), rateReason: null, rateNote: null }], null);
    assert.deepStrictEqual(off.map((l) => [l.itemId, l.listRate, l.billedRate]), [['i', 10.5263, 10.5264]]);
  });

  await check('A rule ended the day before, one that starts tomorrow, and one on its last day; a typed price not in force', () => {
    assert.deepStrictEqual(priceOf(item(), 'LULU', [rule({ percent: 5, effectiveTo: '2026-11-24' })])[0], 'LEVEL');
    assert.deepStrictEqual(priceOf(item(), 'LULU', [rule({ percent: 5, effectiveFrom: '2026-11-26' })])[0], 'LEVEL');
    assert.deepStrictEqual(priceOf(item(), 'LULU', [rule({ percent: 5, effectiveTo: DAY })])[0], 'CUSTOMER_RULE');
    assert.deepStrictEqual(priceOf(item({ customerPrice: fixedRow({ effectiveTo: '2026-11-24' }) }), 'LULU', [rule({ percent: 5 })]).slice(0, 2), ['CUSTOMER_RULE', '116.025']);
    assert.deepStrictEqual(priceOf(item({ customerPrice: fixedRow({ effectiveFrom: '2026-11-26' }) }), 'LULU').slice(0, 2), ['LEVEL', '95.75']);
  });

  await check('A saved price is used while its base holds; behind its base, its percentage or its rule it is worked out and asked for', () => {
    const saved = (over: Record<string, unknown> = {}) => ({ kind: 'RULE', ruleId: 'r-all', baseLevelCode: 'CASH_AND_CARRY', percent: D(5), effectiveFrom: '2026-01-01', effectiveTo: null, unitPrice: D(116.025), basePrice: D(110.5), ...over }) as CustomerPriceRow;
    const rules = [rule({ percent: 5 })];
    const of = (row: CustomerPriceRow, some = rules) => priceOf(item({ customerPrice: row }), 'LULU', some);
    assert.deepStrictEqual(of(saved()), ['CUSTOMER_RULE', '116.025', 'Cash & Carry + 5%', false]);
    assert.deepStrictEqual(of(saved({ basePrice: D(100), unitPrice: D(105) })), ['CUSTOMER_RULE', '116.025', 'Cash & Carry + 5%', true], 'the base moved');
    assert.deepStrictEqual(of(saved({ percent: D(3), unitPrice: D(113.815) })), ['CUSTOMER_RULE', '116.025', 'Cash & Carry + 5%', true], 'the rule’s percentage moved');
    assert.deepStrictEqual(of(saved(), [rule({ percent: 5 }), rule({ ruleId: 'r-brand', scope: 'BRAND', scopeId: 'b1', percent: 7 })]), ['CUSTOMER_RULE', '118.235', 'Cash & Carry + 7%', true], 'another rule decides now');
    assert.deepStrictEqual(of(saved(), []), ['LEVEL', '95.75', 'Lulu (S)', true], 'no rule stands behind it any more');
    assert.deepStrictEqual(of(percentRow({ basePrice: D(100), unitPrice: D(110) })), ['CUSTOMER_RULE', '121.55', 'Cash & Carry + 10%', true], 'a percentage behind its base');
  });

  await check('customer-price.util.ts is the same file in order-sales, receivables and document-scan', () => {
    const sha = createHash('sha256').update(readFileSync(join(__dirname, '..', 'src', 'common', 'utils', 'customer-price.util.ts'), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
    assert.strictEqual(sha, readFileSync(join(__dirname, 'fixtures', 'customer-price.sha256'), 'utf8').trim());
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();

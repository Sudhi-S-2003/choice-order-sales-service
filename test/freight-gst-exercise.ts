/**
 * Freight at 18%, SAC 9965, as its own line whatever the goods' rate (0.2.0 D2-52, piece 9e). Each case is worked out by hand to
 * the paisa: CGST = SGST = round2(freight x 18 / 200) within the state, IGST = round2(freight x 18 / 100) across, the order's
 * goods taxes unchanged, and the grand total rounded to the rupee with the freight and its GST inside. Compliance
 * (test/freight-bos-exercise.ts) and tally-sync work the same cases out to the same paisa. In memory.
 *
 *   npx ts-node test/freight-gst-exercise.ts
 */
import 'reflect-metadata';
import * as assert from 'assert';
import { Prisma } from '@prisma/client';
import { freightAmounts, grossBeforeDiscount, lineAmounts, orderTotals } from '../src/common/utils/gst-calc.util';
import { freightGstView } from '../src/modules/orders/order-view.mapper';

const results: [string, boolean, string?][] = [];
function check(name: string, run: () => void) {
  try {
    run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err.message]);
  }
}
const s = (n: Prisma.Decimal) => n.toFixed(2);

// Goods of the cases: 10 x 25.50 and 2 x 420.00 at 5% (taxable 255.00 + 840.00 = 1,095.00)
const fivePct = (inter: boolean) => [lineAmounts(10, '25.50', 5, inter), lineAmounts(2, '420', 5, inter)];

check('5% goods plus 350.00 freight, within the state: 31.50 + 31.50 on the freight, grand total 1,563', () => {
  const t = orderTotals(fivePct(false), '350', 0, false);
  // Goods: 255.00 x 2.5% = 6.375 -> 6.38, 840.00 x 2.5% = 21.00: CGST = SGST = 27.38
  assert.deepStrictEqual([s(t.subtotal), s(t.cgstAmount), s(t.sgstAmount), s(t.igstAmount)], ['1095.00', '27.38', '27.38', '0.00']);
  assert.deepStrictEqual([s(t.freightGst.taxableAmount), s(t.freightGst.cgstAmount), s(t.freightGst.sgstAmount), s(t.freightGst.igstAmount), s(t.freightGst.lineTotal)], ['350.00', '31.50', '31.50', '0.00', '413.00']);
  // 1,095.00 + 54.76 + 350.00 + 63.00 = 1,562.76
  assert.deepStrictEqual([s(t.extraCharges), s(t.roundOff), t.grandTotal.toFixed(0)], ['350.00', '0.24', '1563']);
});

check('0% goods plus 500.00 freight, within the state: the freight is still taxed, 45.00 + 45.00, grand total 6,090', () => {
  const t = orderTotals([lineAmounts(100, '55', 0, false)], '500', 0, false);
  assert.deepStrictEqual([s(t.subtotal), s(t.cgstAmount), s(t.sgstAmount)], ['5500.00', '0.00', '0.00']);
  assert.deepStrictEqual([s(t.freightGst.cgstAmount), s(t.freightGst.sgstAmount), s(t.freightGst.igstAmount)], ['45.00', '45.00', '0.00']);
  assert.deepStrictEqual([s(t.roundOff), t.grandTotal.toFixed(0)], ['0.00', '6090']);
});

check('5% goods plus 275.50 freight, inter-state: IGST 49.59 on the freight, grand total 1,475', () => {
  const t = orderTotals(fivePct(true), '275.50', 0, true);
  // Goods: 255.00 x 5% = 12.75, 840.00 x 5% = 42.00
  assert.deepStrictEqual([s(t.subtotal), s(t.cgstAmount), s(t.sgstAmount), s(t.igstAmount)], ['1095.00', '0.00', '0.00', '54.75']);
  // 275.50 x 18% = 49.59
  assert.deepStrictEqual([s(t.freightGst.cgstAmount), s(t.freightGst.sgstAmount), s(t.freightGst.igstAmount), s(t.freightGst.lineTotal)], ['0.00', '0.00', '49.59', '325.09']);
  // 1,095.00 + 54.75 + 275.50 + 49.59 = 1,474.84
  assert.deepStrictEqual([s(t.roundOff), t.grandTotal.toFixed(0)], ['0.16', '1475']);
});

check('freight rounds half up as a goods line does: 12.50 within the state is 1.125 -> 1.13 each', () => {
  const f = freightAmounts('12.50', false);
  assert.deepStrictEqual([s(f.cgstAmount), s(f.sgstAmount), s(f.lineTotal)], ['1.13', '1.13', '14.76']);
});

check('no freight adds no tax, and the totals are those of the goods alone', () => {
  const t = orderTotals(fivePct(false), 0, 0, false);
  assert.deepStrictEqual([s(t.freightGst.lineTotal), s(t.roundOff), t.grandTotal.toFixed(0)], ['0.00', '0.24', '1150']);
});

check('the discount stays after tax, and is measured against the freight with its GST', () => {
  const t = orderTotals(fivePct(false), '350', '62.76', false);
  // 1,562.76 - 62.76 = 1,500.00; the freight's GST is not touched by the discount
  assert.deepStrictEqual([s(t.freightGst.cgstAmount), s(t.roundOff), t.grandTotal.toFixed(0)], ['31.50', '0.00', '1500']);
  assert.strictEqual(s(grossBeforeDiscount(t)), '1562.76');
});

check("the order's view shows the freight's GST split, from the same engine", () => {
  assert.deepStrictEqual(freightGstView(new Prisma.Decimal('350'), false), { freightCgst: 31.5, freightSgst: 31.5, freightIgst: 0 });
  assert.deepStrictEqual(freightGstView(new Prisma.Decimal('275.50'), true), { freightCgst: 0, freightSgst: 0, freightIgst: 49.59 });
  assert.deepStrictEqual(freightGstView(new Prisma.Decimal(0), false), { freightCgst: 0, freightSgst: 0, freightIgst: 0 });
});

for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
const passed = results.filter(([, ok]) => ok).length;
console.log(`\n${passed} of ${results.length} checks passed`);
process.exitCode = passed === results.length ? 0 : 1;

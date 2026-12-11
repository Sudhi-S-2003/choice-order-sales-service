/**
 * Every read of many rows in src that names no limit of its own, with what bounds it (the paging audit, 24 Nov 2026). A new one fails
 * here until it is limited, or listed with its reason; so does an entry whose read is gone. Run: npm run test:queries
 */
import { audit } from './query-scan';

const ONE_ORDER = 'one order by its key: at most MAX_ORDER_LINES (200) lines';
const PAGE_IDS = 'the ids of one page (100) or of one order (200 lines)';
const R = 'infrastructure/readers/';
const M = 'modules/orders/';

const SNAPSHOT = 'the settings snapshot (0.2.0 D2-47): one company\'s row, the minute\'s run row or one alert, by its key; the run rows older than a day';

const REGISTER: Record<string, string> = {
  // Company settings as last known good (0.2.0 D2-47, common/settings/settings-snapshot.ts)
  'common/settings/settings-snapshot.ts#storeSettings raw': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (2)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (3)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (4)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#storeSettings raw (5)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#tick raw': SNAPSHOT,
  'common/settings/settings-snapshot.ts#tick raw (2)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#tick raw (3)': SNAPSHOT,
  'common/settings/settings-snapshot.ts#setAlert raw': SNAPSHOT,
  'common/settings/settings-snapshot.ts#setAlert raw (2)': SNAPSHOT,
  'infrastructure/settings/settings-snapshot.service.ts#constructor reader': 'v_system_settings: one row per company (two), LIMIT 100',
  // 0.2.0 step 5-19a: the reader's database watched for the C5 cache line (a pass-through of the snapshot's own statements
  // above, each by its key) and GET /metrics (src/modules/health/metric-gauges.ts: the timeout, then one capped count)
  'infrastructure/settings/settings-snapshot.service.ts#$queryRaw raw': "the settings snapshot reader's own statements, passed through: one company by its key",
  'infrastructure/settings/settings-snapshot.service.ts#watchedDb raw': "the settings snapshot reader's own writes, passed through: one company by its key",
  'modules/health/metrics.controller.ts#collect raw': 'SET LOCAL statement_timeout: no rows',
  'modules/health/metrics.controller.ts#collect raw (2)': 'one row: a count capped at COUNT_CAP (100,000) along its index, test:index-plans-db',
  // Parked Kafka events (0.2.0 F8, N1): one row by its key, written or closed
  'infrastructure/messaging/parked-events.ts#park raw': 'one row by its key',
  'infrastructure/messaging/parked-events.service.ts#replay raw': 'one row by its key',
  'infrastructure/messaging/parked-events.service.ts#resolve raw': 'one row by its key',
  [`${R}compliance-settings-reader.service.ts#liveDocuments reader`]: 'the documents of one order',
  [`${R}customer-reader.service.ts#getCreditSnapshot reader`]: 'one customer by its key',
  [`${R}customer-reader.service.ts#read reader`]: 'the runner of the statements below it, each by one key or by ids of a page',
  [`${R}inventory-reader.service.ts#findCatalogItems reader`]: PAGE_IDS,
  [`${R}inventory-reader.service.ts#godownsIn reader`]: PAGE_IDS,
  [`${R}inventory-reader.service.ts#godownNames reader`]: PAGE_IDS,
  [`${R}inventory-reader.service.ts#availableStock reader`]: `${PAGE_IDS}, times the godowns (a short master)`,
  [`${R}inventory-reader.service.ts#itemPrices reader`]: `${PAGE_IDS}, times the price levels`,
  [`${R}inventory-reader.service.ts#itemCosts reader`]: PAGE_IDS,
  [`${R}inventory-reader.service.ts#mergedInto reader`]: "the brands and categories of one customer's rules: at most 200",
  [`${R}inventory-reader.service.ts#orderReservedBatches reader`]: "one order's reservations",
  [`${R}inventory-reader.service.ts#soldBatchesOfLine reader`]: "one line's lots",
  [`${R}inventory-reader.service.ts#soldBatchesOfOrder reader`]: "one order's lots",
  [`${R}inventory-reader.service.ts#batchOrigins reader`]: "one order's lots, each with its receipt lines",
  [`${R}inventory-reader.service.ts#itemBrands reader`]: PAGE_IDS,
  [`${R}inventory-reader.service.ts#brand reader`]: 'one row by its key',
  [`${R}inventory-reader.service.ts#query reader`]: 'the runner of the statements above',
  [`${R}logistics-reader.service.ts#tripStatusCounts reader`]: 'one row per trip status',
  [`${R}procurement-reader.service.ts#grnLineSuppliers reader`]: "the receipt lines of one order's lots",
  [`${R}procurement-reader.service.ts#supplier reader`]: 'one row by its key',
  [`${R}procurement-reader.service.ts#query reader`]: 'the runner of the statements above',
  [`${R}procurement-reader.service.ts#lastCosts reader`]: PAGE_IDS,
  [`${R}staff-reader.service.ts#namesOf reader`]: PAGE_IDS,
  [`${R}staff-reader.service.ts#openHandover reader`]: 'one row by its key',
  'modules/health/health.controller.ts#readiness raw': 'one row',
  [`${M}credit-allowance.service.ts#list creditAllowance.findMany (2)`]: "the list helper's keys of one range: it gives the take",
  [`${M}order-workflow.service.ts#listCreditOverrides creditOverride.findMany (2)`]: "the list helper's keys of one range: it gives the take",
  [`${M}orders.service.ts#listOrders salesOrder.findMany (2)`]: "the list helper's keys of one range: it gives the take",
  [`${M}orders.service.ts#listChecked salesOrder.findMany`]: 'the ids of one page (100)',
  [`${M}orders.service.ts#listIssued salesOrder.findMany`]: 'the ids of one page (100)',
  [`${M}credit-allowance.service.ts#claim raw`]: 'one row: one ACTIVE allowance per customer (credit_allowances_one_active_per_customer)',
  [`${M}order-workflow.service.ts#lockedInvoice raw`]: 'one order by its key, locked FOR UPDATE (0.2.0 step 4-2)',
  [`${M}credit-allowance.service.ts#giveBack creditAllowanceUse.findMany`]: "one order's uses on one day: the kinds (two)",
  [`${M}credit-allowance.service.ts#orderAllowance creditAllowanceUse.findMany`]: "one order's uses of one allowance, a day's kinds each",
  [`${M}credit-allowance.service.ts#usedOn creditAllowanceDay.findMany`]: 'one day of each allowance of a page (unique by allowance and day)',
  [`${M}order-workflow.service.ts#findManyForEvent salesOrder.findMany`]: "the stops of one trip, in chunks of MAX_BINDS",
  [`${M}orders.service.ts#getOrder orderClaim.findMany`]: `${ONE_ORDER}, one tag each and one for the sale`,
  [`${M}orders.service.ts#lineCounts orderItem.groupBy`]: 'the orders of one page (100)',
  [`${M}orders.service.ts#auditRateOverrides orderAuditLog.findMany`]: "one order's rate notes, one per line and rate",
};

const { sites, unexplained, stale } = audit('src', REGISTER);
for (const s of unexplained) console.log(`FAIL  ${s.key} (line ${s.line}) names no limit and is not in the register: ${s.text}`);
for (const k of stale) console.log(`FAIL  ${k} is in the register and no longer in src`);
const failed = unexplained.length + stale.length;
console.log(`${sites.length} reads of many rows, ${Object.keys(REGISTER).length} registered`);
console.log(`\n${failed ? 0 : 1} of 1 checks passed`);
process.exitCode = failed ? 1 : 0;

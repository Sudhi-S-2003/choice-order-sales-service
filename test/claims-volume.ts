/**
 * Claim tags at volume on PostgreSQL itself (release 0.1.0 A10; S3-BUILD-CONTRACT.md 7.5 and 7.6; choice-doc
 * system-architecture/architecture/background-jobs.md 1a). Analytics' Possible claims reads the tags live from v_order_claims
 * (claims.service.ts tagRows and totals): a keyset page by company and invoice dates, (invoice_date, claim_key) ascending or
 * descending, optionally filtered by supplier or brand; the "tagged between" page by (tagged_at, claim_key) in both directions;
 * and the totals (COUNT, SUM) under each of those filters. A brand is filtered by id, with the ids merged into it (P6 M6): one read
 * per id on the whole index key, which stays exact for a brand whose tags all lie at one end of the window. With tens of
 * thousands of orders, lines and tags, in each state the tables can be in (analysed and never vacuumed, every tag updated since,
 * analysed again, vacuumed; autovacuum is off for them), each of those reads, run through the view as the reader role, uses the
 * index meant for it with no Seq Scan on a growing table and no sort; the keyset walk in both directions neither repeats nor
 * skips a tag while tags are added and removed between pages; each page stays inside its time budget. The init migration and
 * the contract views are applied first. With throwaway copies of inventory's and procurement's databases (see "The claim prefill's
 * reads" below), it also checks the claim prefill's lookups there, as their reader roles.
 *
 * It fills the database it is given: a throwaway one only (its name says scratch, throwaway, tmp, temp or test; never port 5432
 * unless CLAIMS_TEST_I_MEAN_IT names it), with no order-sales tables yet. For example:
 *
 *   docker network create claims-test
 *   docker run -d --name claims-pg --network claims-test -e POSTGRES_PASSWORD=test -e PGPORT=5433 postgres:16-alpine
 *   docker exec claims-pg psql -p 5433 -U postgres -c "CREATE DATABASE scratch_claims"
 *   docker run --rm --network claims-test -v <repo>:/app -v <node_modules volume>:/app/node_modules -w /app \
 *     -e CLAIMS_TEST_DATABASE_URL=postgresql://postgres:test@claims-pg:5433/scratch_claims choice-node26-openssl \
 *     bash -c "npx prisma generate && npm run test:claims-db"
 *   docker rm -f claims-pg && docker network rm claims-test
 */
import * as assert from 'assert';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';

const url = process.env.CLAIMS_TEST_DATABASE_URL;
const THROWAWAY = /(scratch|throwaway|tmp|temp|test)/i;
const ORDERS = 40_000; // invoice dates from 1 Oct 2025, order g on day g % 400; one in five is FS's
const WHOLE_SALE_TAGS = 10_000; // orders 1..10000 tagged as a whole
const LINE_TAGS = 20_000; // the first line of orders 10001..30000
const PAGE_BUDGET_MS = 250;
// The walk: CTL's tags invoiced in January 2026 (days 92 to 121), about 1,800 of them
const FROM = '2026-01-01';
const TO = '2026-01-30';

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.stack ?? String(err)]);
  }
}

/** Every node of an EXPLAIN (FORMAT JSON) plan. */
function nodes(plan: any): any[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

/** Runs `fn` as the reader role, as analytics connects. */
async function asReader<T>(pg: Client, fn: () => Promise<T>): Promise<T> {
  await pg.query('SET ROLE choice_order_reader');
  try {
    return await fn();
  } finally {
    await pg.query('RESET ROLE');
  }
}

/** The plan of a query as the reader role runs it, through the view. */
async function planAsReader(pg: Client, sql: string, params: unknown[] = []): Promise<any[]> {
  return asReader(pg, async () => {
    const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
    return nodes(rows[0]['QUERY PLAN'][0].Plan);
  });
}

const GROWING = ['order_claims', 'sales_orders', 'order_items'];

/** The plan reads order_claims through `index`, reads no growing table by Seq Scan, and (unless allowed) does not sort. */
function assertIndexed(plan: any[], index: string, opts: { sortAllowed?: boolean } = {}) {
  const seq = plan.filter((n) => n['Node Type'] === 'Seq Scan' && GROWING.includes(n['Relation Name']));
  assert.deepStrictEqual(seq.map((n) => n['Relation Name']), [], 'no Seq Scan on a growing table');
  const used = plan.map((n) => n['Index Name']).filter(Boolean);
  assert.ok(used.includes(index), `uses ${index}, used ${JSON.stringify(used)}`);
  if (!opts.sortAllowed) assert.ok(!plan.some((n) => /Sort/.test(n['Node Type'])), 'the index gives the order: no sort');
}

/**
 * Analytics' page (claims.service.ts tagRows): one keyset page of the company's tags between two invoice dates, with its columns
 * (all but tagged_on, which only formats tagged_at), so the order and the line are read as the report reads them.
 */
function pageSql(dir: 'ASC' | 'DESC', withCursor: boolean, filter: '' | 'supplier' | 'brand' = '') {
  const where = ['company_id = $1', 'invoice_date >= $2::date', 'invoice_date <= $3::date'];
  if (filter === 'supplier') where.push('supplier_id = $4');
  if (filter === 'brand') where.push('brand_id = $4');
  const n = where.length;
  if (withCursor) where.push(`(invoice_date, claim_key) ${dir === 'DESC' ? '<' : '>'} ($${n + 1}::date, $${n + 2}::text)`);
  return `SELECT claim_key AS tag_key, order_id, order_item_id, invoice_no, invoice_date::text AS date, customer_id, customer_name, item_id, item_name,
                  brand, supplier_id, supplier_name, expected_amount, note, tagged_by
             FROM v_order_claims
           WHERE ${where.join(' AND ')} ORDER BY invoice_date ${dir}, tag_key ${dir} LIMIT 100`;
}

/** Analytics' totals (claims.service.ts totals): one COUNT and SUM under the same filters. */
function totalsSql(filter: '' | 'supplier' | 'brand' = '') {
  const where = ['company_id = $1', 'invoice_date >= $2::date', 'invoice_date <= $3::date'];
  if (filter === 'supplier') where.push('supplier_id = $4');
  if (filter === 'brand') where.push('brand_id = $4');
  return `SELECT COUNT(*)::int AS tags, COALESCE(SUM(expected_amount), 0)::text AS expected FROM v_order_claims WHERE ${where.join(' AND ')}`;
}

type Keyset = 'invoice_date' | 'tagged_at';

/** A page by a brand and those merged into it, both keysets: the read per id on the whole index key (the view's comment). */
function brandPageSql(by: Keyset, dir: 'ASC' | 'DESC', withCursor: boolean) {
  const type = by === 'invoice_date' ? 'date' : 'timestamptz';
  const cmp = dir === 'DESC' ? '<' : '>';
  return `SELECT p.* FROM unnest($4::text[]) AS b(id) CROSS JOIN LATERAL (
            SELECT claim_key AS tag_key, invoice_date::text AS date, to_char(tagged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at, invoice_date, tagged_at,
                   order_id, order_item_id, invoice_no, customer_id, customer_name, item_id, item_name, brand_id, brand, supplier_id, supplier_name, expected_amount, note, tagged_by
              FROM v_order_claims
             WHERE (company_id, brand_id, ${by}) >= ($1, b.id, $2::${type}) AND (company_id, brand_id, ${by}) ${by === 'tagged_at' ? '<' : '<='} ($1, b.id, $3::${type})
                   ${withCursor ? `AND (company_id, brand_id, ${by}, claim_key) ${cmp} ($1, b.id, $5::${type}, $6::text)` : ''}
             ORDER BY company_id ${dir}, brand_id ${dir}, ${by} ${dir}, claim_key ${dir} LIMIT 100) p
           ORDER BY p.${by} ${dir}, p.tag_key ${dir} LIMIT 100`;
}

/** Its totals: the ids by = ANY, with the window. */
const brandTotalsSql = (by: Keyset) =>
  `SELECT COUNT(*)::int AS tags, COALESCE(SUM(expected_amount), 0)::text AS expected FROM v_order_claims WHERE company_id = $1 AND ${by} >= $2::${by === 'invoice_date' ? 'date' : 'timestamptz'} AND ${by} ${by === 'tagged_at' ? '<' : '<='} $3::${by === 'invoice_date' ? 'date' : 'timestamptz'} AND brand_id = ANY($4::text[])`;

/**
 * Analytics' "tagged between" page on Possible claims: the company's tags made between two moments, keyset (tagged_at,
 * claim_key), with the same columns as the invoice-date page.
 */
function taggedPageSql(dir: 'ASC' | 'DESC', withCursor: boolean, filter: '' | 'supplier' | 'brand' = '') {
  const where = ['company_id = $1', 'tagged_at >= $2::timestamptz', 'tagged_at < $3::timestamptz'];
  if (filter === 'supplier') where.push('supplier_id = $4');
  if (filter === 'brand') where.push('brand_id = $4');
  const n = where.length;
  if (withCursor) where.push(`(tagged_at, claim_key) ${dir === 'DESC' ? '<' : '>'} ($${n + 1}::timestamptz, $${n + 2}::text)`);
  return `SELECT claim_key AS tag_key, to_char(tagged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at, order_id, order_item_id, invoice_no,
                  invoice_date::text AS date, customer_id, customer_name, item_id, item_name, brand, supplier_id, supplier_name, expected_amount, note, tagged_by
             FROM v_order_claims
           WHERE ${where.join(' AND ')} ORDER BY tagged_at ${dir}, tag_key ${dir} LIMIT 100`;
}

/** Its totals: one COUNT and SUM under the same moments, optionally with a supplier or a brand. */
function taggedTotalsSql(filter: '' | 'supplier' | 'brand' = '') {
  const where = ['company_id = $1', 'tagged_at >= $2::timestamptz', 'tagged_at < $3::timestamptz'];
  if (filter === 'supplier') where.push('supplier_id = $4');
  if (filter === 'brand') where.push('brand_id = $4');
  return `SELECT COUNT(*)::int AS tags, COALESCE(SUM(expected_amount), 0)::text AS expected FROM v_order_claims WHERE ${where.join(' AND ')}`;
}

/** Walks the "tagged between" keyset to the end in one direction, changing tags between pages. */
async function walkTagged(pg: Client, dir: 'ASC' | 'DESC', from: string, to: string, between: (page: number) => Promise<void>) {
  const seen: string[] = [];
  const times: number[] = [];
  let cursor: { at: string; key: string } | null = null;
  for (let page = 0; page < 200; page += 1) {
    const started = Date.now();
    const { rows } = await asReader(pg, () =>
      pg.query(taggedPageSql(dir, cursor !== null), cursor ? ['CTL', from, to, cursor.at, cursor.key] : ['CTL', from, to]),
    );
    times.push(Date.now() - started);
    if (rows.length === 0) break;
    seen.push(...rows.map((r) => r.tag_key as string));
    const last = rows[rows.length - 1];
    cursor = { at: last.at, key: last.tag_key };
    await between(page);
  }
  return { seen, times };
}

/** The keys of CTL's tags made between two moments, as they stand, in walk order. */
async function taggedKeys(pg: Client, from: string, to: string, dir: 'ASC' | 'DESC'): Promise<string[]> {
  const { rows } = await pg.query(
    `SELECT id FROM order_claims WHERE "companyId" = 'CTL' AND "taggedAt" >= $1::timestamptz AND "taggedAt" < $2::timestamptz ORDER BY "taggedAt" ${dir}, id ${dir}`,
    [from, to],
  );
  return rows.map((r) => r.id as string);
}

/** Whole-sale tags for these orders, invoiced on the order's date, as the tag route writes them. */
async function addWholeSaleTags(pg: Client, orderNumbers: number[]): Promise<string[]> {
  const { rows } = await pg.query(
    `INSERT INTO order_claims (id, "orderId", "orderItemId", "companyId", "invoiceDate", "expectedAmount", "taggedBy", "taggedAt")
     SELECT 'order:' || o.id, o.id, NULL, o."companyId", o."invoiceDate", 250, 'usr-bil', now()
     FROM sales_orders o WHERE o.id = ANY($1::text[])
     RETURNING id`,
    [orderNumbers.map((g) => `o-${g}`)],
  );
  return rows.map((r) => r.id as string);
}

/** Orders g in [lo, hi] invoiced on day `day` (g % 400 = day), CTL's only. */
const ordersOnDay = (day: number, lo: number, hi: number) =>
  Array.from({ length: hi - lo + 1 }, (_, i) => lo + i).filter((g) => g % 400 === day && g % 5 !== 0);

/**
 * Walks the January keyset to the end in one direction, as analytics does, changing tags between pages; returns the keys read
 * and each page's time.
 */
async function walk(pg: Client, dir: 'ASC' | 'DESC', between: (page: number) => Promise<void>) {
  const seen: string[] = [];
  const times: number[] = [];
  let cursor: { date: string; key: string } | null = null;
  for (let page = 0; page < 200; page += 1) {
    const started = Date.now();
    const { rows } = await asReader(pg, () =>
      pg.query(pageSql(dir, cursor !== null), cursor ? ['CTL', FROM, TO, cursor.date, cursor.key] : ['CTL', FROM, TO]),
    );
    times.push(Date.now() - started);
    if (rows.length === 0) break;
    seen.push(...rows.map((r) => r.tag_key as string));
    const last = rows[rows.length - 1];
    cursor = { date: last.date, key: last.tag_key };
    await between(page);
  }
  return { seen, times };
}

/** The keys of CTL's January tags as they stand, in walk order. */
async function januaryKeys(pg: Client, dir: 'ASC' | 'DESC'): Promise<string[]> {
  const { rows } = await pg.query(
    `SELECT id FROM order_claims WHERE "companyId" = 'CTL' AND "invoiceDate" BETWEEN $1::date AND $2::date ORDER BY "invoiceDate" ${dir}, id ${dir}`,
    [FROM, TO],
  );
  return rows.map((r) => r.id as string);
}

/**
 * Tag g's brand: ten of them, but for half of the latest invoice dates one brand and for half of the latest tags another, which
 * have no tag before: a page of one of these would be walked to through all the others' tags on an index without the brand.
 */
const BRAND_OF = (prefix: string) => `CASE WHEN g > 28000 AND g % 2 = 0 THEN '${prefix}new' WHEN g % 400 >= 300 AND g % 2 = 0 THEN '${prefix}late' ELSE '${prefix}' || (g % 10) END`;

async function prepare(pg: Client) {
  const { rows } = await pg.query(`SELECT current_database() AS db, to_regclass('public.sales_orders') AS t`);
  if (rows[0].t !== null) throw new Error('This database already has order-sales tables: give the test a throwaway database.');
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'migrations', '20261105000000_init', 'migration.sql'), 'utf8'));
  // The views name the real database in their CONNECT grant: this one stands in for it
  await pg.query(readFileSync(join(process.cwd(), 'prisma', 'sql', 'contract-views.sql'), 'utf8').split('choice_order_db').join(rows[0].db));

  for (const table of GROWING) await pg.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
  await pg.query(`
    INSERT INTO sales_orders (id, "companyId", "orderNo", "customerId", "customerName", "billingAgentId", "priceLevel", "placeOfSupply",
                              subtotal, "cgstAmount", "sgstAmount", "igstAmount", "grandTotal", "updatedAt", status,
                              "invoiceNo", "invoiceDate", "invoicedAt", "releasedAt")
    SELECT 'o-' || g, CASE WHEN g % 5 = 0 THEN 'FS' ELSE 'CTL' END, 'ORD-' || g, 'c-' || (g % 900), 'Customer ' || (g % 900), 'usr-bil',
           'INSTITUTIONAL', '32', 100, 2.5, 2.5, 0, 105, now(), 'DELIVERED',
           'INV-' || g, DATE '2025-10-01' + (g % 400), (DATE '2025-10-01' + (g % 400))::timestamptz + interval '6 hours',
           (DATE '2025-10-01' + (g % 400))::timestamptz + interval '6 hours'
    FROM generate_series(1, ${ORDERS}) g`);
  await pg.query(`
    INSERT INTO order_items (id, "orderId", "itemId", sku, "itemName", uom, "godownId", "requestedQty", "unitPrice", "gstRate",
                             "taxableAmount", "cgstAmount", "sgstAmount", "igstAmount", "lineTotal")
    SELECT 'oi-' || g || '-' || k, 'o-' || g, 'item-' || ((g + k) % 700), 'SKU' || ((g + k) % 700), 'Item ' || ((g + k) % 700), 'Nos', 'gdn-1',
           1, 50, 5, 50, 1.25, 1.25, 0, 52.5
    FROM generate_series(1, ${ORDERS}) g CROSS JOIN generate_series(1, 2) k`);
  // Whole-sale tags, then line tags, tagged 17 minutes apart from 1 Oct 2025 (so before any tag the test adds now)
  await pg.query(`
    INSERT INTO order_claims (id, "orderId", "orderItemId", "companyId", "invoiceDate", "brandId", brand, "supplierId", "supplierName",
                              "expectedAmount", note, "taggedBy", "taggedAt")
    SELECT 'order:' || o.id, o.id, NULL, o."companyId", o."invoiceDate", ${BRAND_OF('brand-')}, ${BRAND_OF('Brand ')}, 'sup-' || (g % 20), 'Supplier ' || (g % 20),
           100 + g % 500, NULL, 'usr-bil', TIMESTAMPTZ '2025-10-01 00:00:00+00' + g * interval '17 minutes'
    FROM generate_series(1, ${WHOLE_SALE_TAGS}) g JOIN sales_orders o ON o.id = 'o-' || g`);
  await pg.query(`
    INSERT INTO order_claims (id, "orderId", "orderItemId", "companyId", "invoiceDate", "brandId", brand, "supplierId", "supplierName",
                              "expectedAmount", note, "taggedBy", "taggedAt")
    SELECT i.id, o.id, i.id, o."companyId", o."invoiceDate", ${BRAND_OF('brand-')}, ${BRAND_OF('Brand ')}, 'sup-' || (g % 20), 'Supplier ' || (g % 20),
           100 + g % 500, 'Scheme', 'usr-bil', TIMESTAMPTZ '2025-10-01 00:00:00+00' + g * interval '17 minutes'
    FROM generate_series(${WHOLE_SALE_TAGS + 1}, ${WHOLE_SALE_TAGS + LINE_TAGS}) g
    JOIN sales_orders o ON o.id = 'o-' || g
    JOIN order_items i ON i.id = 'oi-' || g || '-1'`);
  await pg.query('ANALYZE sales_orders, order_items, order_claims');
}

// --- The claim prefill's reads in inventory's and procurement's databases (A10) -----------------------------------------------
// GET /orders/:id/claim-suggestion and GET /orders/:id/lines/:lineId/claim-suggestion read, as those services' reader roles:
// the sold lots from v_sale_line_cost by order (batch_id only, never a cost column), the lots' origins from v_batch_origin by
// batch_id = ANY, the brands from v_analytics_items by item_id = ANY, and the receiving notes from v_grn_line_suppliers by
// grn_line_id = ANY. Each is an indexed lookup bounded by the order's size. These checks need throwaway copies of the two
// databases and the two services' prisma folders (mounted read-only); without them they are listed as skipped:
//   CLAIMS_TEST_INVENTORY_DATABASE_URL, CLAIMS_TEST_INVENTORY_DIR (a choice-inventory-godown-service checkout)
//   CLAIMS_TEST_PROCUREMENT_DATABASE_URL, CLAIMS_TEST_PROCUREMENT_DIR (a choice-procurement-payables-service checkout)

const skipped: string[] = [];

/** A throwaway database of another service, with that service's one init and contract views applied. */
async function otherServiceDb(url: string, dir: string, realDb: string): Promise<Client> {
  const target = new URL(url);
  const database = target.pathname.replace(/^\//, '');
  if (!THROWAWAY.test(database) || (target.port || '5432') === '5432') throw new Error(`Refused: "${database}" does not look like a throwaway database.`);
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const migrations = join(dir, 'prisma', 'migrations');
  const init = readdirSync(migrations).filter((d) => d !== 'migration_lock.toml');
  assert.strictEqual(init.length, 1, `${dir}: one migration folder`);
  await pg.query(readFileSync(join(migrations, init[0], 'migration.sql'), 'utf8'));
  await pg.query(readFileSync(join(dir, 'prisma', 'sql', 'contract-views.sql'), 'utf8').split(realDb).join(database));
  return pg;
}

/** The plan of a query as a reader role, and the relations it reads by Seq Scan. */
async function planAs(pg: Client, role: string, sql: string, params: unknown[]) {
  await pg.query(`SET ROLE ${role}`);
  try {
    const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
    const plan = nodes(rows[0]['QUERY PLAN'][0].Plan);
    return { plan, seq: plan.filter((n) => n['Node Type'] === 'Seq Scan').map((n) => n['Relation Name'] as string), used: plan.map((n) => n['Index Name']).filter(Boolean) as string[] };
  } finally {
    await pg.query('RESET ROLE');
  }
}

async function prefillChecks() {
  const invUrl = process.env.CLAIMS_TEST_INVENTORY_DATABASE_URL;
  const invDir = process.env.CLAIMS_TEST_INVENTORY_DIR;
  if (!invUrl || !invDir) skipped.push('the prefill reads in inventory (set CLAIMS_TEST_INVENTORY_DATABASE_URL and CLAIMS_TEST_INVENTORY_DIR)');
  else {
    await check('Prefill reads in inventory, as choice_inventory_reader on 20,000 items, 9,000 brands, categories and groups, 20,000 lots, 20,000 pick cards and 60,000 pick lines, never vacuumed and vacuumed: the sold lots by order (picking_tasks orderId, then the lines\' taskId), the origins by batch_id = ANY, the brands by item_id = ANY; no Seq Scan on a growing table', async () => {
      const pg = await otherServiceDb(invUrl, invDir, 'choice_inventory_db');
      try {
        await pg.query(`INSERT INTO godowns (id, code, name, address, pincode, "companyId") VALUES ('gd-1', 'MAIN', 'Main', 'a', '682001', 'CTL'), ('gd-2', 'WM', 'Warehouse', 'a', '682001', 'CTL')`);
        await pg.query(`INSERT INTO units (id, code, "nameKey", name, uqc, decimals) SELECT 'unit-' || g, 'U' || g, 'u' || g, 'Unit ' || g, 'NOS', g % 4 FROM generate_series(1, 40) g`);
        await pg.query(`INSERT INTO item_taxa (id, kind, name, "nameKey")
                        SELECT lower(k) || '-' || g, k::"TaxonKind", initcap(k) || ' ' || g, lower(k) || ' ' || g FROM generate_series(1, 3000) g CROSS JOIN unnest(ARRAY['BRAND', 'CATEGORY', 'GROUP']) k`);
        await pg.query(`INSERT INTO item_taxa (id, kind, name, "nameKey", active, "mergedIntoId") VALUES ('brand-dup', 'BRAND', 'Brand Seven', 'brand seven', false, 'brand-7'), ('brand-off', 'BRAND', 'Brand off', 'brand off', false, NULL)`);
        await pg.query(`INSERT INTO stock_items (id, sku, name, "unitId", "hsnCode", "gstRate", mrp, "brandId", "categoryId", "groupId")
                        SELECT 'item-' || g, 'SKU' || g, 'Item ' || g, 'unit-' || (1 + g % 40), '0401', 5, 100, CASE WHEN g % 50 = 0 THEN NULL ELSE 'brand-' || (1 + g % 3000) END, 'category-' || (1 + g % 3000), 'group-' || (1 + g % 3000)
                        FROM generate_series(1, 20000) g`);
        await pg.query(`INSERT INTO stock_item_companies (id, "itemId", "companyId", "lastPurchaseRate") SELECT 'sc-' || g, 'item-' || g, 'CTL', 40 FROM generate_series(1, 20000) g`);
        await pg.query(`INSERT INTO price_levels (id, "companyId", code, name, "nameKey") VALUES ('lvl-ctl-institutional', 'CTL', 'INSTITUTIONAL', 'Institutional', 'institutional') ON CONFLICT DO NOTHING`);
        await pg.query(`INSERT INTO item_prices (id, "companyId", "itemId", "priceLevelId", "unitPrice", "effectiveFrom") SELECT 'p-' || g, 'CTL', 'item-' || g, 'lvl-ctl-institutional', 55, DATE '2026-01-01' FROM generate_series(1, 20000) g`);
        await pg.query(`CREATE OR REPLACE FUNCTION business_time_zone() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT 'Asia/Kolkata'::text $f$`);
        await pg.query(`INSERT INTO item_batches (id, "itemId", "godownId", "batchNumber", "expiryDate", "costRate", "costFrom")
                        SELECT 'b-' || g, 'item-' || g, CASE WHEN g % 2 = 0 THEN 'gd-1' ELSE 'gd-2' END, 'B' || g, DATE '2027-06-01', 40, 'RECEIPT'
                        FROM generate_series(1, 20000) g`);
        await pg.query(`INSERT INTO batch_origins ("batchId", origin, "grnLineId") SELECT 'b-' || g, 'RECEIPT', 'gl-' || g FROM generate_series(1, 20000) g`);
        await pg.query(`INSERT INTO picking_tasks (id, "orderId", "orderNo", "customerName", "wantedBy", "createdBy")
                        SELECT 't-' || g, 'o-' || g, 'ORD-' || g, 'Customer', DATE '2026-11-20', 'usr-bil' FROM generate_series(1, 20000) g`);
        await pg.query(`INSERT INTO picking_task_lines (id, "taskId", "orderItemId", "itemId", "godownId", "batchId", "requestedQty", "reservedQty", "verifiedQty", "costRate", "soldAt")
                        SELECT 'pl-' || g || '-' || k, 't-' || g, 'oi-' || g || '-' || k, 'item-' || (1 + (g * 3 + k) % 20000), 'gd-1', 'b-' || (1 + (g * 3 + k) % 20000),
                               1, 0, 1, 40, TIMESTAMPTZ '2026-11-20 06:00:00+00' + g * interval '1 second'
                        FROM generate_series(1, 20000) g CROSS JOIN generate_series(1, 3) k`);
        // Not the units: a list of a few dozen that does not grow, read whole when that is cheaper
        const growing = ['picking_tasks', 'picking_task_lines', 'item_batches', 'batch_origins', 'stock_items', 'item_taxa', 'stock_item_companies', 'item_prices'];
        const ids = Array.from({ length: 30 }, (_, i) => `b-${1 + i * 613}`);
        // Each read exactly as inventory-reader.service.ts sends it, and the indexes it must use
        const reads: Array<[string, string, unknown[], string[]]> = [
          ['sold lots of an order', 'SELECT DISTINCT batch_id FROM v_sale_line_cost WHERE company_id = $1 AND order_id = $2', ['CTL', 'o-12345'], ['picking_tasks_orderId_key', 'picking_task_lines_taskId_idx']],
          ['origins', 'SELECT batch_id, grn_line_id, origin FROM v_batch_origin WHERE batch_id = ANY($1::text[])', [ids], ['batch_origins_pkey']],
          ['brands of items', 'SELECT item_id, brand_id, brand FROM v_analytics_items WHERE item_id = ANY($1::text[])', [['item-1', 'item-2', 'item-50']], ['stock_items_pkey', 'item_taxa_pkey']],
          ['a brand', "SELECT t.name, t.active, t.merged_into_id, s.name AS merged_into_name FROM v_item_taxa t LEFT JOIN v_item_taxa s ON s.taxon_id = t.merged_into_id WHERE t.taxon_id = $1 AND t.kind = 'BRAND'", ['brand-dup'], ['item_taxa_pkey']],
          ['catalog', 'SELECT item_id, sku, name, primary_uom, hsn_code, gst_rate, dormant, mrp, uom_precision FROM v_catalog_items WHERE item_id = ANY($1::text[])', [['item-1', 'item-2']], ['stock_items_pkey']],
          ['cost', 'SELECT item_id, last_purchase_rate FROM v_item_cost WHERE company_id = $1 AND item_id = ANY($2::text[])', ['CTL', ['item-1', 'item-2']], []],
        ];
        const tables = growing.join(', ');
        for (const table of growing) await pg.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        const states: Array<[string, string]> = [['analysed, never vacuumed', `ANALYZE ${tables}`], ['every item and brand updated since', 'UPDATE stock_items SET name = name; UPDATE item_taxa SET name = name; UPDATE units SET name = name'], ['vacuumed and analysed', `VACUUM ANALYZE ${tables}`]];
        for (const [state, reach] of states) {
          await pg.query(reach);
          for (const [label, sql, params, indexes] of reads) {
            const read = await planAs(pg, 'choice_inventory_reader', sql, params);
            assert.deepStrictEqual(read.seq.filter((r) => growing.includes(r)), [], `${state}, ${label}: ${JSON.stringify(read.seq)}`);
            for (const index of indexes) assert.ok(read.used.includes(index), `${state}, ${label}: ${index}, used ${JSON.stringify(read.used)}`);
          }
        }
        // The answers, as the service reads them: the unit's code and decimals under the names they always had, the brand with its id
        const answer = async (label: string) => {
          const [, sql, params] = reads.find(([l]) => l === label)!;
          await pg.query('SET ROLE choice_inventory_reader');
          try {
            return (await pg.query(sql, params as any[])).rows;
          } finally {
            await pg.query('RESET ROLE');
          }
        };
        assert.deepStrictEqual((await answer('catalog')).sort((a, b) => a.item_id.localeCompare(b.item_id)).map((r) => [r.item_id, r.sku, r.primary_uom, r.uom_precision, typeof r.uom_precision, r.hsn_code, r.gst_rate, r.dormant, r.mrp]), [
          ['item-1', 'SKU1', 'U2', 2, 'number', '0401', '5.00', false, '100.00'],
          ['item-2', 'SKU2', 'U3', 3, 'number', '0401', '5.00', false, '100.00'],
        ]);
        assert.deepStrictEqual((await answer('brands of items')).sort((a, b) => a.item_id.localeCompare(b.item_id)).map((r) => [r.item_id, r.brand_id, r.brand]), [['item-1', 'brand-2', 'Brand 2'], ['item-2', 'brand-3', 'Brand 3'], ['item-50', null, null]]);
        assert.deepStrictEqual(await answer('a brand'), [{ name: 'Brand Seven', active: false, merged_into_id: 'brand-7', merged_into_name: 'Brand 7' }]);
        // The answer itself: an order's three lines give its three lots
        await pg.query('SET ROLE choice_inventory_reader');
        const { rows } = await pg.query('SELECT DISTINCT batch_id FROM v_sale_line_cost WHERE company_id = $1 AND order_id = $2 ORDER BY batch_id', ['CTL', 'o-12345']);
        await pg.query('RESET ROLE');
        assert.strictEqual(rows.length, 3);
      } finally {
        await pg.end();
      }
    });
  }

  const procUrl = process.env.CLAIMS_TEST_PROCUREMENT_DATABASE_URL;
  const procDir = process.env.CLAIMS_TEST_PROCUREMENT_DIR;
  if (!procUrl || !procDir) skipped.push('the prefill read in procurement (set CLAIMS_TEST_PROCUREMENT_DATABASE_URL and CLAIMS_TEST_PROCUREMENT_DIR)');
  else {
    await check('Prefill read in procurement, as choice_procurement_reader on 5,000 suppliers, 20,000 receiving notes and 60,000 lines: v_grn_line_suppliers by grn_line_id = ANY reads every table by primary key, and a tag\'s supplier and whether it is active by its key; no Seq Scan, never vacuumed and vacuumed', async () => {
      const pg = await otherServiceDb(procUrl, procDir, 'choice_procurement_db');
      try {
        await pg.query(`INSERT INTO suppliers (id, "companyId", code, name, "nameKey", gstin, "stateCode", address, city, phone, email)
                        SELECT 'sup-' || g, 'CTL', 'S' || g, 'Supplier ' || g, 'supplier ' || g, 'GST' || g, '32', 'a', 'c', '1', 'x@example.invalid' FROM generate_series(1, 5000) g`);
        await pg.query(`INSERT INTO purchase_orders (id, "companyId", "poNo", "supplierId", "godownId", "expectedDate", subtotal, "cgstAmount", "sgstAmount", "igstAmount", "grandTotal", "createdBy")
                        SELECT 'po-' || g, 'CTL', 'PO-' || g, 'sup-' || (1 + g % 200), 'gd-1', DATE '2026-11-01', 0, 0, 0, 0, 0, 'usr-pur' FROM generate_series(1, 2000) g`);
        await pg.query(`INSERT INTO po_lines (id, "poId", "itemId", sku, "itemName", uom, qty, rate, "gstRate", "taxableAmount", "cgstAmount", "sgstAmount", "igstAmount", "lineTotal")
                        SELECT 'pol-' || g, 'po-' || (1 + g % 2000), 'item-' || (g % 700), 'SKU', 'Item', 'Nos', 10, 1, 5, 10, 0, 0, 0, 10 FROM generate_series(1, 6000) g`);
        await pg.query(`INSERT INTO goods_receipts (id, "companyId", "grnNo", "poId", "supplierId", "godownId", "supplierDocNo", "supplierDocDate", "createdBy")
                        SELECT 'grn-' || g, 'CTL', 'GRN-' || g, o.id, o."supplierId", 'gd-1', 'DC-' || g, DATE '2026-11-01', 'usr-pur'
                        FROM generate_series(1, 20000) g JOIN purchase_orders o ON o.id = 'po-' || (1 + g % 2000)`);
        await pg.query(`INSERT INTO grn_lines (id, "grnId", "poLineId", "itemId", "itemName", "deliveredQty")
                        SELECT 'gl-' || g, 'grn-' || (1 + (g - 1) % 20000), 'pol-' || (1 + g % 6000), 'item-1', 'Item', 5 FROM generate_series(1, 60000) g`);
        const ids = Array.from({ length: 30 }, (_, i) => `gl-${1 + i * 1999}`);
        const tables = 'suppliers, purchase_orders, po_lines, goods_receipts, grn_lines';
        for (const table of tables.split(', ')) await pg.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        const states: Array<[string, string]> = [['analysed, never vacuumed', `ANALYZE ${tables}`], ['every supplier updated since', 'UPDATE suppliers SET name = name'], ['vacuumed and analysed', `VACUUM ANALYZE ${tables}`]];
        for (const [state, reach] of states) {
          await pg.query(reach);
          const read = await planAs(
            pg,
            'choice_procurement_reader',
            'SELECT grn_line_id, grn_id, grn_no, supplier_id, supplier_name, received_on FROM v_grn_line_suppliers WHERE grn_line_id = ANY($1::text[]) AND company_id = $2',
            [ids, 'CTL'],
          );
          assert.deepStrictEqual(read.seq, [], `${state}: no Seq Scan: ${JSON.stringify(read.seq)}`);
          for (const pk of ['grn_lines_pkey', 'goods_receipts_pkey', 'suppliers_pkey']) assert.ok(read.used.includes(pk), `${state}, ${pk}: ${JSON.stringify(read.used)}`);
          const supplier = await planAs(pg, 'choice_procurement_reader', 'SELECT name, active FROM v_supplier_directory WHERE supplier_id = $1 AND company_id = $2', ['sup-7', 'CTL']);
          assert.deepStrictEqual([supplier.seq, supplier.used], [[], ['suppliers_pkey']], `${state}: a tag's supplier by key`);
        }
        await pg.query(`UPDATE suppliers SET active = false WHERE id = 'sup-7'`);
        await pg.query('SET ROLE choice_procurement_reader');
        const { rows: off } = await pg.query('SELECT name, active FROM v_supplier_directory WHERE supplier_id = $1 AND company_id = $2', ['sup-7', 'CTL']);
        await pg.query('RESET ROLE');
        assert.deepStrictEqual(off, [{ name: 'Supplier 7', active: false }], 'a deactivated supplier stays in the directory');
      } finally {
        await pg.end();
      }
    });
  }
}

async function main() {
  if (!url) {
    console.error('Set CLAIMS_TEST_DATABASE_URL to a throwaway PostgreSQL database (see the comment at the top of this file).');
    process.exitCode = 1;
    return;
  }
  const target = new URL(url);
  const database = target.pathname.replace(/^\//, '');
  if ((!THROWAWAY.test(database) || (target.port || '5432') === '5432') && process.env.CLAIMS_TEST_I_MEAN_IT !== database) {
    console.error(`Refused: "${database}" on port ${target.port || '5432'} does not look like a throwaway database. Name it with scratch, throwaway, tmp, temp or test, off port 5432, or set CLAIMS_TEST_I_MEAN_IT to its name.`);
    process.exitCode = 1;
    return;
  }
  const pg = new Client({ connectionString: url });
  await pg.connect();
  try {
    await check(`The init and the views apply, and ${ORDERS.toLocaleString('en-IN')} orders, ${(ORDERS * 2).toLocaleString('en-IN')} lines and ${(WHOLE_SALE_TAGS + LINE_TAGS).toLocaleString('en-IN')} tags load`, async () => {
      await prepare(pg);
      const { rows } = await pg.query('SELECT count(*)::int AS n, count(*) FILTER (WHERE "orderItemId" IS NULL)::int AS whole FROM order_claims');
      assert.deepStrictEqual(rows[0], { n: WHOLE_SALE_TAGS + LINE_TAGS, whole: WHOLE_SALE_TAGS });
    });

    const STATES: [string, () => Promise<unknown>][] = [
      ['analysed, never vacuumed', async () => undefined],
      ['every tag updated since', () => pg.query('UPDATE order_claims SET note = note')],
      ['updated, then analysed', () => pg.query('ANALYZE sales_orders, order_items, order_claims')],
      ['vacuumed and analysed', () => pg.query('VACUUM ANALYZE sales_orders, order_items, order_claims')],
    ];
    for (const [state, reach] of STATES) {
      const inState = (name: string, run: () => Promise<void>) => check(`${state}: ${name}`, run);
      await inState('the tables are in that state', async () => {
        await reach();
        const { rows } = await pg.query(`SELECT s.vacuum_count + s.autovacuum_count AS vacuums, c.relallvisible AS visible FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid WHERE s.relname = 'order_claims'`);
        if (state === 'vacuumed and analysed') assert.ok(Number(rows[0].vacuums) === 1 && rows[0].visible > 0);
        else assert.deepStrictEqual([Number(rows[0].vacuums), rows[0].visible], [0, 0]);
      });

      await inState('The report page, keyset (invoice_date, claim_key) ascending and descending, first page and after a cursor, reads order_claims ("companyId", "invoiceDate", id) with no sort, each order and line by primary key', async () => {
        for (const dir of ['ASC', 'DESC'] as const) {
          assertIndexed(await planAsReader(pg, pageSql(dir, false), ['CTL', FROM, TO]), 'order_claims_companyId_invoiceDate_id_idx');
          const plan = await planAsReader(pg, pageSql(dir, true), ['CTL', FROM, TO, '2026-01-15', 'oi-12000-1']);
          assertIndexed(plan, 'order_claims_companyId_invoiceDate_id_idx');
          if (dir === 'DESC') assert.ok(plan.some((n) => n['Scan Direction'] === 'Backward'), 'newest first reads the index backward');
          for (const table of ['sales_orders', 'order_items']) {
            assert.ok(plan.some((n) => n['Relation Name'] === table && /Index/.test(n['Node Type'])), `${table} by primary key`);
          }
        }
      });

      await inState('The report page filtered by supplier reads ("companyId", "supplierId", "invoiceDate", id); by brand, ("companyId", "brandId", "invoiceDate", id); both directions, the cursor inside the index condition', async () => {
        // On a small filtered set PostgreSQL may take the matching rows by bitmap and sort them (at most the filter's rows after the
        // cursor); either way it reads only those rows: the filter and the row comparison are the index condition
        const cases: Array<['supplier' | 'brand', unknown[], string, RegExp]> = [
          ['supplier', ['CTL', '2025-10-01', '2026-10-31', 'sup-7', '2026-01-01', ''], 'order_claims_companyId_supplierId_invoiceDate_id_idx', /"supplierId" = /],
          ['brand', ['CTL', '2026-01-01', '2026-03-31', 'brand-7', '2026-02-01', ''], 'order_claims_companyId_brandId_invoiceDate_id_idx', /"brandId" = /],
        ];
        for (const dir of ['ASC', 'DESC'] as const) {
          for (const [filter, params, index, column] of cases) {
            const plan = await planAsReader(pg, pageSql(dir, true, filter), params);
            assertIndexed(plan, index, { sortAllowed: true });
            const cond = plan.find((n) => n['Index Name'] === index)['Index Cond'] as string;
            assert.ok(column.test(cond) && /ROW\("invoiceDate", id\) [<>] ROW\(/.test(cond), `${filter} ${dir}: ${cond}`);
          }
        }
      });

      await inState('The totals (COUNT, SUM) under each filter read order_claims alone through the matching index, and agree with the table', async () => {
        const cases: Array<[string, '' | 'supplier' | 'brand', unknown[], string]> = [
          ['company and dates', '', ['CTL', FROM, TO], 'order_claims_companyId_invoiceDate_id_idx'],
          ['and supplier', 'supplier', ['CTL', '2025-10-01', '2026-10-31', 'sup-7'], 'order_claims_companyId_supplierId_invoiceDate_id_idx'],
          ['and brand', 'brand', ['CTL', '2026-01-01', '2026-03-31', 'brand-7'], 'order_claims_companyId_brandId_invoiceDate_id_idx'],
        ];
        for (const [label, filter, params, index] of cases) {
          const plan = await planAsReader(pg, totalsSql(filter), params);
          assertIndexed(plan, index, { sortAllowed: true });
          // Both LEFT JOINs are on unique keys and nothing of them is read, so PostgreSQL drops them
          assert.ok(!plan.some((n) => ['sales_orders', 'order_items'].includes(n['Relation Name'])), `${label}: the totals read order_claims alone`);
          const [got] = (await asReader(pg, () => pg.query(totalsSql(filter), params))).rows;
          const column = filter === 'supplier' ? ` AND "supplierId" = $4` : filter === 'brand' ? ` AND "brandId" = $4` : '';
          const [want] = (await pg.query(`SELECT COUNT(*)::int AS tags, COALESCE(SUM("expectedAmount"), 0)::text AS expected FROM order_claims WHERE "companyId" = $1 AND "invoiceDate" BETWEEN $2::date AND $3::date${column}`, params)).rows;
          assert.deepStrictEqual(got, want, label);
          assert.ok(got.tags > 0, `${label}: some tags`);
        }
      });

      await inState('"Tagged between" pages, keyset (tagged_at, claim_key) ascending and descending, first page and after a cursor, read order_claims ("companyId", "taggedAt", id) with the row comparison in the Index Cond and no sort', async () => {
        const window = ['CTL', '2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'];
        for (const dir of ['ASC', 'DESC'] as const) {
          assertIndexed(await planAsReader(pg, taggedPageSql(dir, false), window), 'order_claims_companyId_taggedAt_id_idx');
          const plan = await planAsReader(pg, taggedPageSql(dir, true), [...window, '2026-03-15T12:00:00.000Z', 'oi-20000-1']);
          assertIndexed(plan, 'order_claims_companyId_taggedAt_id_idx');
          const cond = plan.find((n) => n['Index Name'] === 'order_claims_companyId_taggedAt_id_idx')['Index Cond'] as string;
          assert.ok(/ROW\("taggedAt", id\) [<>] ROW\(/.test(cond) && /"companyId" = /.test(cond), `${dir}: ${cond}`);
          if (dir === 'DESC') assert.ok(plan.some((n) => n['Scan Direction'] === 'Backward'), 'newest first reads the index backward');
        }
      });

      await inState('"Tagged between" pages filtered by supplier read ("companyId", "supplierId", "taggedAt", id); by brand, ("companyId", "brandId", "taggedAt", id); both directions after a cursor, the window and the row comparison in the Index Cond, no sort', async () => {
        // A year of tags with the cursor in the middle: each filter has hundreds of tags on either side of it
        const cases: Array<['supplier' | 'brand', string, string, RegExp]> = [
          ['supplier', 'sup-7', 'order_claims_companyId_supplierId_taggedAt_id_idx', /"supplierId" = /],
          ['brand', 'brand-7', 'order_claims_companyId_brandId_taggedAt_id_idx', /"brandId" = /],
        ];
        for (const dir of ['ASC', 'DESC'] as const) {
          for (const [filter, value, index, column] of cases) {
            const params = ['CTL', '2025-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', value, '2026-04-01T00:00:00.000Z', 'oi-20000-1'];
            const plan = await planAsReader(pg, taggedPageSql(dir, true, filter), params);
            assertIndexed(plan, index);
            const cond = plan.find((n) => n['Index Name'] === index)['Index Cond'] as string;
            assert.ok(
              column.test(cond) && /"taggedAt" >= /.test(cond) && /"taggedAt" < /.test(cond) && /ROW\("taggedAt", id\) [<>] ROW\(/.test(cond),
              `${filter} ${dir}: ${cond}`,
            );
            if (dir === 'DESC') assert.ok(plan.some((n) => n['Scan Direction'] === 'Backward'), `${filter}: newest first reads the index backward`);
          }
        }
      });

      await inState('"Tagged between" totals read order_claims alone through their tag-time index: ("companyId", "taggedAt", id), with a supplier ("companyId", "supplierId", "taggedAt", id), with a brand ("companyId", "brandId", "taggedAt", id), the window in the Index Cond; they agree with the table', async () => {
        const window = ['CTL', '2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'];
        const cases: Array<[string, '' | 'supplier' | 'brand', unknown[]]> = [
          ['company and moments', '', window],
          ['and supplier', 'supplier', [...window, 'sup-7']],
          ['and brand', 'brand', [...window, 'brand-7']],
        ];
        const tagTimeIndex = { '': 'order_claims_companyId_taggedAt_id_idx', supplier: 'order_claims_companyId_supplierId_taggedAt_id_idx', brand: 'order_claims_companyId_brandId_taggedAt_id_idx' };
        for (const [label, filter, params] of cases) {
          const plan = await planAsReader(pg, taggedTotalsSql(filter), params);
          const index = tagTimeIndex[filter];
          assertIndexed(plan, index, { sortAllowed: true });
          // The tag-time range is in the index condition: the totals read exactly the rows of the window
          const cond = plan.find((n) => n['Index Name'] === index)['Index Cond'] as string;
          assert.ok(/"taggedAt" >= /.test(cond) && /"taggedAt" < /.test(cond) && (filter !== 'supplier' || /"supplierId" = /.test(cond)) && (filter !== 'brand' || /"brandId" = /.test(cond)), `${label}: ${cond}`);
          assert.ok(!plan.some((n) => ['sales_orders', 'order_items'].includes(n['Relation Name'])), `${label}: the totals read order_claims alone`);
          const [got] = (await asReader(pg, () => pg.query(taggedTotalsSql(filter), params))).rows;
          const column = filter === 'supplier' ? ` AND "supplierId" = $4` : filter === 'brand' ? ` AND "brandId" = $4` : '';
          const [want] = (await pg.query(`SELECT COUNT(*)::int AS tags, COALESCE(SUM("expectedAmount"), 0)::text AS expected FROM order_claims WHERE "companyId" = $1 AND "taggedAt" >= $2::timestamptz AND "taggedAt" < $3::timestamptz${column}`, params)).rows;
          assert.deepStrictEqual(got, want, label);
          assert.ok(got.tags > 0, `${label}: some tags`);
        }
      });

      await inState("A page by a brand and those merged into it, by invoice date and by tag time, both directions, first page and after a cursor: at most a page per id on (companyId, brandId, the date, id), the whole key in the Index Cond and nothing filtered, for a brand with no tag before the latest too; its totals are indexed", async () => {
        const SETS = [['brand-7'], ['brand-new'], ['brand-late'], ['brand-7', 'brand-new', 'brand-late', 'brand-none']];
        const windows: Record<Keyset, [string, string, string]> = {
          invoice_date: ['2025-10-01', '2026-11-30', '2026-03-15'],
          tagged_at: ['2025-10-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z', '2026-03-15T00:00:00.000Z'],
        };
        for (const by of ['invoice_date', 'tagged_at'] as const) {
          const index = `order_claims_companyId_brandId_${by === 'invoice_date' ? 'invoiceDate' : 'taggedAt'}_id_idx`;
          const column = by === 'invoice_date' ? 'invoiceDate' : 'taggedAt';
          const [from, to, cursor] = windows[by];
          for (const dir of ['ASC', 'DESC'] as const) for (const ids of SETS) for (const withCursor of [false, true]) {
            const label = `${by} ${dir} ${ids.join('+')}${withCursor ? ' after a cursor' : ''}`;
            const plan = await asReader(pg, async () => {
              const { rows } = await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${brandPageSql(by, dir, withCursor)}`, withCursor ? ['CTL', from, to, ids, cursor, 'oi-20000-1'] : ['CTL', from, to, ids]);
              return nodes(rows[0]['QUERY PLAN'][0].Plan);
            });
            assertIndexed(plan, index, { sortAllowed: true }); // the pages of the ids are merged by a sort of a page each at most
            const tags = plan.filter((n) => n['Relation Name'] === 'order_claims' || /^order_claims/.test(n['Index Name'] ?? ''));
            assert.deepStrictEqual(tags.map((n) => n['Index Name']), [index], label);
            assert.ok(!tags[0].Filter && /ROW\("companyId", "brandId", /.test(tags[0]['Index Cond']) && tags[0]['Index Cond'].includes(`"${column}"`), `${label}: ${tags[0]['Index Cond']}`);
            if (withCursor) assert.ok(tags[0]['Index Cond'].includes(`ROW("companyId", "brandId", "${column}", id)`), `${label}: the cursor is in the index condition`);
            assert.ok(tags[0]['Actual Loops'] === ids.length && tags[0]['Actual Rows'] <= 100, `${label}: ${tags[0]['Actual Rows']} rows, ${tags[0]['Actual Loops']} loops`);
          }
          for (const ids of SETS) {
            const params = ['CTL', by === 'invoice_date' ? '2026-08-01' : '2026-08-01T00:00:00.000Z', to, ids];
            const plan = await planAsReader(pg, brandTotalsSql(by), params);
            assertIndexed(plan, index, { sortAllowed: true });
            assert.ok(!plan.some((n) => ['sales_orders', 'order_items'].includes(n['Relation Name'])), `${by} ${ids}: the totals read order_claims alone`);
            const [got] = (await asReader(pg, () => pg.query(brandTotalsSql(by), params))).rows;
            const [want] = (await pg.query(`SELECT COUNT(*)::int AS tags, COALESCE(SUM("expectedAmount"), 0)::text AS expected FROM order_claims WHERE "companyId" = $1 AND "${column}" >= $2 AND "${column}" ${by === 'tagged_at' ? '<' : '<='} $3 AND "brandId" = ANY($4::text[])`, params)).rows;
            assert.deepStrictEqual(got, want);
          }
        }
      });
    }

    await check('A supplier and a brand together, by invoice date and by tag time, both ways, first and after a cursor, for a pair with many tags, with few and with none: their own index, nothing filtered; without it one filter discards', async () => {
      const sqlOf = (by: Keyset, dir: 'ASC' | 'DESC', cursor: boolean) => `SELECT claim_key, invoice_date, tagged_at, customer_name FROM v_order_claims
        WHERE company_id = $1 AND supplier_id = $2 AND brand_id = $3 AND ${by} >= $4 AND ${by} < $5 ${cursor ? `AND (${by}, claim_key) ${dir === 'DESC' ? '<' : '>'} ($6, $7)` : ''} ORDER BY ${by} ${dir}, claim_key ${dir} LIMIT 100`;
      const measured = async (by: Keyset, dir: 'ASC' | 'DESC', cursor: boolean, pair: [string, string]) => {
        const day = (d: string) => (by === 'invoice_date' ? d : `${d}T00:00:00.000Z`);
        return asReader(pg, async () => {
          const { rows } = await pg.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sqlOf(by, dir, cursor)}`, ['CTL', ...pair, day('2025-10-01'), day('2026-11-30'), ...(cursor ? [day('2026-03-15'), 'oi-20000-1'] : [])]);
          return nodes(rows[0]['QUERY PLAN'][0].Plan).filter((n) => n['Relation Name'] === 'order_claims').map((n) => ({ index: n['Index Name'] as string, read: Math.round(n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) }))[0];
        });
      };
      for (const by of ['invoice_date', 'tagged_at'] as const) for (const dir of ['ASC', 'DESC'] as const) for (const cursor of [false, true]) for (const pair of [['sup-7', 'brand-7'], ['sup-8', 'brand-late'], ['sup-8', 'brand-7']] as [string, string][]) {
        const { index, read } = await measured(by, dir, cursor, pair);
        assert.ok(read <= 101, `${by} ${dir} ${cursor} ${pair}: ${read} by ${index}`);
      }
      await pg.query('BEGIN');
      await pg.query('DROP INDEX "order_claims_companyId_supplierId_brandId_invoiceDate_id_idx"; DROP INDEX "order_claims_companyId_supplierId_brandId_taggedAt_id_idx"');
      const worst: string[] = [];
      for (const pair of [['sup-7', 'brand-7'], ['sup-8', 'brand-late'], ['sup-8', 'brand-7']] as [string, string][]) worst.push(`${pair.join(' + ')}: ${(await measured('invoice_date', 'DESC', false, pair)).read}`);
      await pg.query('ROLLBACK');
      console.log(`      without the two indexes, a first page reads ${worst.join('; ')}`);
    });

    await check('The pages by a brand and those merged into it, walked to the end by invoice date and by tag time, in both directions, are exactly its tags in order', async () => {
      const ids = ['brand-7', 'brand-new', 'brand-late'];
      for (const by of ['invoice_date', 'tagged_at'] as const) for (const dir of ['ASC', 'DESC'] as const) {
        const [from, to] = by === 'invoice_date' ? ['2025-12-01', '2026-11-30'] : ['2025-12-01T00:00:00.000Z', '2026-11-30T00:00:00.000Z'];
        const column = by === 'invoice_date' ? 'invoiceDate' : 'taggedAt';
        const seen: string[] = [];
        for (let last: any = null; ; ) {
          const params = ['CTL', from, to, ids, ...(last ? [by === 'invoice_date' ? last.date : last.at, last.tag_key] : [])];
          const { rows } = await asReader(pg, () => pg.query(brandPageSql(by, dir, last !== null), params));
          if (rows.length === 0) break;
          assert.ok(rows.every((r) => ids.includes(r.brand_id)));
          seen.push(...rows.map((r) => r.tag_key as string));
          last = rows[rows.length - 1];
        }
        const { rows: whole } = await pg.query(
          `SELECT id FROM order_claims WHERE "companyId" = 'CTL' AND "${column}" >= $1 AND "${column}" ${by === 'tagged_at' ? '<' : '<='} $2 AND "brandId" = ANY($3::text[]) ORDER BY "${column}" ${dir}, id ${dir}`,
          [from, to, ids],
        );
        assert.ok(whole.length > 2000, `${whole.length} tags`);
        assert.deepStrictEqual(seen, whole.map((r) => r.id), `${by} ${dir}`);
      }
    });

    await check(`"Tagged between" walks by tag time, oldest first and newest first: tags arriving now and one untag between pages, no repeat and no skip; each page within ${PAGE_BUDGET_MS} ms`, async () => {
      // From 1 Sep 2026 (the last tags of the seed) to a day from now, so the tags made during the walk fall inside
      const { rows: bounds } = await pg.query(`SELECT to_char((now() + interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS to`);
      const from = '2026-09-01T00:00:00.000Z';
      const to = bounds[0].to as string;

      // Oldest first: a tag made now is ahead of the cursor, so the walk reaches it; the untagged one never shows
      const startAsc = await taggedKeys(pg, from, to, 'ASC');
      assert.ok(startAsc.length > 1000, `${startAsc.length} tags in the window`);
      const removedAsc = startAsc[startAsc.length - 1];
      let arrived: string[] = [];
      const asc = await walkTagged(pg, 'ASC', from, to, async (page) => {
        if (page === 0) {
          arrived = await addWholeSaleTags(pg, ordersOnDay(153, 30_001, 40_000));
          await pg.query('DELETE FROM order_claims WHERE id = $1', [removedAsc]);
        }
        if (page === 4) arrived.push(...(await addWholeSaleTags(pg, ordersOnDay(154, 30_001, 40_000))));
      });
      assert.ok(arrived.length >= 40, `${arrived.length} tags made during the walk`);
      assert.strictEqual(new Set(asc.seen).size, asc.seen.length, 'oldest first: no tag read twice');
      assert.deepStrictEqual([...asc.seen].sort(), [...startAsc.filter((k) => k !== removedAsc), ...arrived].sort(), 'oldest first: every tag, the new ones included, the untagged one gone');
      assert.deepStrictEqual(asc.seen, (await taggedKeys(pg, from, to, 'ASC')).filter((k) => asc.seen.includes(k)), 'oldest first: in keyset order');
      assert.ok(Math.max(...asc.times) <= PAGE_BUDGET_MS, `oldest first: pages took ${JSON.stringify(asc.times)} ms`);

      // Newest first: a tag made now is behind the cursor (the walk started from the newest), so it waits for the next walk
      const startDesc = await taggedKeys(pg, from, to, 'DESC');
      const removedDesc = startDesc[startDesc.length - 1];
      let late: string[] = [];
      const desc = await walkTagged(pg, 'DESC', from, to, async (page) => {
        if (page === 0) {
          late = await addWholeSaleTags(pg, ordersOnDay(156, 30_001, 40_000));
          await pg.query('DELETE FROM order_claims WHERE id = $1', [removedDesc]);
        }
      });
      assert.ok(late.length >= 20);
      assert.strictEqual(new Set(desc.seen).size, desc.seen.length, 'newest first: no tag read twice');
      assert.deepStrictEqual([...desc.seen].sort(), startDesc.filter((k) => k !== removedDesc).sort(), 'newest first: every tag that stood, the untagged one gone');
      assert.ok(late.every((k) => !desc.seen.includes(k)), 'tags made behind the cursor wait for the next walk');
      assert.ok(Math.max(...desc.times) <= PAGE_BUDGET_MS, `newest first: pages took ${JSON.stringify(desc.times)} ms`);
    });

    await check("The order view's tags (WHERE \"orderId\" = $1, as the service reads them) use order_claims (\"orderId\")", async () => {
      const { rows } = await pg.query(`EXPLAIN (FORMAT JSON) SELECT * FROM order_claims WHERE "orderId" = 'o-12345'`);
      const plan = nodes(rows[0]['QUERY PLAN'][0].Plan);
      assert.ok(!plan.some((n) => n['Node Type'] === 'Seq Scan'), 'no Seq Scan');
      assert.ok(plan.some((n) => n['Index Name'] === 'order_claims_orderId_idx'), JSON.stringify(plan.map((n) => n['Index Name'])));
    });

    await check(`Oldest first: the walk neither repeats nor skips a tag while tags are added and removed between pages; a tag behind the cursor waits for the next walk; each page within ${PAGE_BUDGET_MS} ms`, async () => {
      const start = await januaryKeys(pg, 'ASC');
      assert.ok(start.length > 1500, `${start.length} January tags`);
      const removed = start[start.length - 1]; // the last tag of the walk, still ahead after the first page
      let ahead: string[] = [];
      let behind: string[] = [];
      const { seen, times } = await walk(pg, 'ASC', async (page) => {
        if (page === 0) {
          // 30 Jan, ahead of the cursor; 1 Jan, behind it (the first page took all of 1 Jan); and one untag ahead
          ahead = await addWholeSaleTags(pg, ordersOnDay(121, 30_001, 35_000));
          behind = await addWholeSaleTags(pg, [10_092]);
          await pg.query('DELETE FROM order_claims WHERE id = $1', [removed]);
        }
        if (page === 5) ahead.push(...(await addWholeSaleTags(pg, ordersOnDay(121, 35_001, 40_000))));
      });
      assert.ok(ahead.length >= 20 && behind.length === 1);
      assert.strictEqual(new Set(seen).size, seen.length, 'no tag read twice');
      const expected = [...start.filter((k) => k !== removed), ...ahead];
      assert.deepStrictEqual([...seen].sort(), [...expected].sort(), 'every tag that stood or arrived ahead of the cursor, the untagged one gone');
      assert.ok(!seen.includes(behind[0]) && !seen.includes(removed));
      assert.deepStrictEqual(seen, await januaryKeys(pg, 'ASC').then((all) => all.filter((k) => seen.includes(k))), 'in keyset order');
      assert.ok(Math.max(...times) <= PAGE_BUDGET_MS, `pages took ${JSON.stringify(times)} ms`);
    });

    await check(`Newest first: the same walk descending, tags added ahead (1 Jan) and behind (30 Jan), one removed ahead; each page within ${PAGE_BUDGET_MS} ms`, async () => {
      const start = await januaryKeys(pg, 'DESC');
      const removed = start[start.length - 1];
      let ahead: string[] = [];
      let behind: string[] = [];
      const { seen, times } = await walk(pg, 'DESC', async (page) => {
        if (page === 0) {
          ahead = await addWholeSaleTags(pg, ordersOnDay(92, 30_001, 40_000));
          behind = await addWholeSaleTags(pg, [10_121]);
          await pg.query('DELETE FROM order_claims WHERE id = $1', [removed]);
        }
      });
      assert.ok(ahead.length >= 20 && behind.length === 1);
      assert.strictEqual(new Set(seen).size, seen.length, 'no tag read twice');
      assert.deepStrictEqual([...seen].sort(), [...start.filter((k) => k !== removed), ...ahead].sort());
      assert.ok(!seen.includes(behind[0]) && !seen.includes(removed));
      assert.deepStrictEqual(seen, await januaryKeys(pg, 'DESC').then((all) => all.filter((k) => seen.includes(k))), 'in keyset order');
      assert.ok(Math.max(...times) <= PAGE_BUDGET_MS, `pages took ${JSON.stringify(times)} ms`);
    });
  } finally {
    await pg.end();
  }
  await prefillChecks();

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  for (const what of skipped) console.log(`SKIP  ${what}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed on PostgreSQL${skipped.length ? `, ${skipped.length} skipped` : ''}`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();

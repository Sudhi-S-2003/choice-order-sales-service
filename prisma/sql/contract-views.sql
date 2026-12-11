-- =============================================================================
-- order-sales-service: cross-service READ CONTRACT (AGENT.md §3.5)
--
-- Other services may read choice_order_db ONLY through the v_* views below,
-- connecting as the read-only role `choice_order_reader`. Tables stay private.
--
-- Apply after `prisma migrate deploy` (idempotent), then write the business zone:
--   npm run db:views   (this file, then scripts/set-business-zone.js)
--
-- Dates and times (P9, choice-doc plans/DATES-AND-TIME.md): every instant column (*_at, at) is timestamptz; every business
-- date (*_date, date) is a DATE. A business date a document has is stored and read as such; "today" and any other instant's
-- business date come from business_time_zone(), the deployment's BUSINESS_TIME_ZONE, never from a zone written here.
--
-- Status and channel (0.2.0 step 5-15, Q16): a view filters on the stored enum (o.status IN (...)), never on a ::text cast of it,
-- which no index or partial index can use. The text columns (status, channel) stay for readers; each view a reader filters by
-- status or channel also has the raw *_key column, as v_dispatch_orders does.
-- =============================================================================

-- The business zone (P9, plans/DATES-AND-TIME.md section 12.2). A stub that refuses until scripts/set-business-zone.js replaces
-- it with one returning BUSINESS_TIME_ZONE; created only when missing, so applying this file again keeps the zone written. A
-- function and not a database setting: ALTER DATABASE ... SET of a custom setting needs a superuser, which the migration role
-- is not. The reader role is granted EXECUTE below, after it is created.
DO $$
BEGIN
  IF to_regprocedure('business_time_zone()') IS NULL THEN
    CREATE FUNCTION business_time_zone() RETURNS text LANGUAGE plpgsql STABLE AS $stub$
    BEGIN
      RAISE EXCEPTION 'The business time zone is not set in this database: run scripts/set-business-zone.js';
    END
    $stub$;
  END IF;
END
$$;

-- New columns are appended: CREATE OR REPLACE VIEW cannot reorder existing ones.
--
-- Invoiced (0.2.0 piece 13): an order is invoiced when "invoicedAt" is set; its number comes with it or later (step 4-2). Every view here
-- tests that state, never "invoiceNo" IS NOT NULL: from step 4 the number is Tally's and arrives later. The partial indexes behind the
-- views (the init's hand-kept part) carry the same condition. One exception, by design (step 4-2): the sister-company inbox
-- (v_sister_invoices and its lines) also waits for the seller's number, as its index does. v_gst_sales_invoices and v_gst_sales_lines, unread since 0.2.0 F18
-- (compliance builds GSTR-1 and 3B from its own documents), were dropped in piece 13.

-- Orders as logistics-dispatch-service sees them (staging pool, counter pickups, trip snapshots)
CREATE OR REPLACE VIEW v_dispatch_orders AS
SELECT
  o.id                     AS order_id,
  o."orderNo"              AS order_no,
  o."invoiceNo"            AS invoice_no,
  o."customerId"           AS customer_id,
  o."customerName"         AS customer_name,
  o."customerGstin"        AS customer_gstin,
  o."placeOfSupply"        AS place_of_supply,
  o."isInterState"         AS is_inter_state,
  o.status::text           AS status,
  o.priority::text         AS priority,
  o."deliveryRequired"     AS delivery_required,
  o."deliveryTripId"       AS delivery_trip_id,
  o."paymentMode"          AS payment_mode,
  o."grandTotal"           AS grand_total,
  o."amountReceived"       AS amount_received,
  o."wantedBy"             AS wanted_by,
  o.einvoice               AS einvoice,
  o."ewayBill"             AS eway_bill,
  o."createdAt"            AS created_at,
  (SELECT COUNT(*) FROM order_items i WHERE i."orderId" = o.id)::int AS line_count,
  o."companyId"            AS company_id,
  o.channel::text          AS channel,
  o."seriesPrefix"         AS series_prefix,
  o.subtotal               AS subtotal,
  o."cgstAmount"           AS cgst_amount,
  o."sgstAmount"           AS sgst_amount,
  o."igstAmount"           AS igst_amount,
  o."extraCharges"         AS extra_charges,
  o."roundOff"             AS round_off,
  o."invoicedAt"           AS invoiced_at,
  o."discountAmount"       AS discount_amount,
  o."discountReason"::text AS discount_reason,
  o."billingAgentId"       AS billing_agent_id,
  o."billingOwnerId"       AS billing_owner_id,
  o."tripStopPriority"     AS trip_stop_priority,
  o."deliveredAt"          AS delivered_at,
  -- Set when the order was brought in from Tally: compliance-einvoice-service adopts its number without an IRN only then
  o."tallyMasterId"        AS tally_master_id,
  -- The raw enums, for a filter or an order: a text cast above cannot use an index (AGENT.md 3.5). Urgent sorts first
  o.status                 AS status_key,
  o.priority               AS priority_key,
  o.channel                AS channel_key,
  -- The Ship to (0.2.0 D2-52, appended): where the goods go when not the customer's address, null without one. compliance puts it
  -- on the e-Invoice (ShipDtls), the e-Way Bill's "to" and the print, and third_party_delivery keeps place_of_supply on the
  -- customer's state (IGST Act section 10(1)(b))
  o."shipToName"           AS ship_to_name,
  o."shipToAddress"        AS ship_to_address,
  o."shipToCity"           AS ship_to_city,
  o."shipToPincode"        AS ship_to_pincode,
  o."shipToStateCode"      AS ship_to_state_code,
  o."shipToGstin"          AS ship_to_gstin,
  o."thirdPartyDelivery"   AS third_party_delivery
FROM sales_orders o;

-- Order lines for the security gate load checklist and for compliance-einvoice-service (IRP payload)
CREATE OR REPLACE VIEW v_dispatch_order_lines AS
SELECT
  i.id              AS line_id,
  i."orderId"       AS order_id,
  i.sku             AS sku,
  i."itemName"      AS item_name,
  i.uom             AS uom,
  i."godownId"      AS godown_id,
  i."requestedQty"  AS requested_qty,
  i."verifiedQty"   AS verified_qty,
  i."itemId"        AS item_id,
  i."hsnCode"       AS hsn_code,
  i."unitPrice"     AS unit_price,
  i."gstRate"       AS gst_rate,
  i."taxableAmount" AS taxable_amount,
  i."cgstAmount"    AS cgst_amount,
  i."sgstAmount"    AS sgst_amount,
  i."igstAmount"    AS igst_amount,
  i."lineTotal"     AS line_total
FROM order_items i;

-- Invoices to the sister company (consumed by procurement-payables-service: Incoming on the buyer's desk).
-- invoice_id is the seller's order id; invoice_date is the Indian business date of the invoice.
-- With its number only (0.2.0 step 4-2): an invoice whose number Tally has not given yet waits here until document_minted stamps
-- it, so the buyer never records a supplier bill without the seller's number
CREATE OR REPLACE VIEW v_sister_invoices AS
SELECT
  o.id                     AS invoice_id,
  o."invoiceNo"            AS invoice_no,
  o."companyId"            AS from_company_id,
  o."sisterCompany"        AS to_company_id,
  o."invoiceDate"          AS invoice_date,
  o.subtotal               AS subtotal,
  o."cgstAmount"           AS cgst_amount,
  o."sgstAmount"           AS sgst_amount,
  o."igstAmount"           AS igst_amount,
  o."grandTotal"           AS grand_total,
  o.status::text           AS status,
  o."isInterState"         AS is_inter_state,
  o.einvoice ->> 'irn'     AS irn,
  o."ewayBill" ->> 'ewbNo' AS ewb_no,
  o."ewayBill" ->> 'vehicleNo' AS vehicle_no
FROM sales_orders o
WHERE o."sisterCompany" IS NOT NULL
  AND o."invoicedAt" IS NOT NULL
  AND o."invoiceNo" IS NOT NULL
  -- Released goods only: a number minted during a release that failed must not reach the buyer's desk
  AND (o.status IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

-- Lines of those invoices; qty is what the godown verified, else what was requested. rate has up to 4 decimals; the amounts (appended)
-- are the invoice's own, so the buyer's book takes them to the paisa
CREATE OR REPLACE VIEW v_sister_invoice_lines AS
SELECT
  i."orderId"       AS invoice_id,
  i.id              AS line_id,
  i."itemId"        AS item_id,
  i.sku             AS sku,
  i."itemName"      AS item_name,
  i.uom             AS uom,
  i."hsnCode"       AS hsn_code,
  COALESCE(i."verifiedQty", i."requestedQty") AS qty,
  i."unitPrice"     AS rate,
  i."gstRate"       AS gst_rate,
  i."taxableAmount" AS taxable_amount,
  i."cgstAmount"    AS cgst_amount,
  i."sgstAmount"    AS sgst_amount,
  i."igstAmount"    AS igst_amount,
  i."lineTotal"     AS line_total
FROM order_items i
JOIN sales_orders o ON o.id = i."orderId"
WHERE o."sisterCompany" IS NOT NULL
  AND o."invoicedAt" IS NOT NULL
  AND o."invoiceNo" IS NOT NULL
  AND (o.status IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

-- A customer's invoices for the running ledger (consumed by customer-receivables-service). Released or completed orders
-- only, as above. invoiced_at is timestamptz.
CREATE OR REPLACE VIEW v_customer_invoices AS
SELECT
  o."companyId"            AS company_id,
  o."customerId"           AS customer_id,
  o.id                     AS order_id,
  o."orderNo"              AS order_no,
  o."invoiceNo"            AS invoice_no,
  o."invoicedAt"           AS invoiced_at,
  o."grandTotal"           AS grand_total,
  o."amountReceived"       AS amount_received,
  o."creditAmount"         AS credit_amount,
  o."deliveryRequired"     AS delivery_required,
  o.status::text           AS status
FROM sales_orders o
WHERE o."invoicedAt" IS NOT NULL
  AND o.status <> 'CANCELLED'
  AND (o.status IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'choice_order_reader') THEN
    -- No password: it cannot sign in until `npm run db:reader-password` sets one from the secrets manager
    CREATE ROLE choice_order_reader LOGIN PASSWORD NULL;
  END IF;
END
$$;

-- Its own limits, whoever connects and by which path. Consumers reach PostgreSQL through PgBouncer in transaction
-- mode, which passes no startup setting, so a reader cannot set statement_timeout when it connects. A consumer that
-- needs longer sets its own limit inside a short transaction (set_config(..., true)); none can stay idle in one for long
-- Set only when they are not already in place: ALTER ROLE needs the ADMIN option on the role, which the owner gets
-- when it creates the role and CloudNativePG's role reconcile later revokes (operations/TROUBLESHOOTING.md, "permission
-- denied to alter role"). Once set they stay, so a later release needs no right to alter the role.
DO $$
BEGIN
  IF (SELECT rolconfig FROM pg_roles WHERE rolname = 'choice_order_reader')
       @> ARRAY['statement_timeout=2s', 'idle_in_transaction_session_timeout=60s'] THEN
    RETURN;
  END IF;
  IF NOT pg_has_role(current_user, 'choice_order_reader', 'MEMBER WITH ADMIN OPTION') THEN
    RAISE EXCEPTION 'choice_order_reader needs its limits set, and % holds no ADMIN option on it', current_user
      USING HINT = format('As the superuser: GRANT choice_order_reader TO %I WITH ADMIN OPTION, INHERIT FALSE, SET FALSE; then sync again.', current_user);
  END IF;
  ALTER ROLE choice_order_reader SET statement_timeout = '2s';
  ALTER ROLE choice_order_reader SET idle_in_transaction_session_timeout = '60s';
END
$$;

GRANT CONNECT ON DATABASE choice_order_db TO choice_order_reader;
GRANT USAGE ON SCHEMA public TO choice_order_reader;
GRANT EXECUTE ON FUNCTION business_time_zone() TO choice_order_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_order_reader;
GRANT SELECT ON v_dispatch_orders, v_dispatch_order_lines, v_sister_invoices, v_sister_invoice_lines, v_customer_invoices TO choice_order_reader;

-- =============================================================================
-- analytics-reporting-service: dashboard, reports and activity. Same reader role. No cost anywhere in this service.
-- invoiced_at, delivered_at, created_at and at are timestamptz; invoice_date is the invoice's stored business date (SalesOrder.invoiceDate).
-- =============================================================================

-- Every order. `invoiced` is the demo's isInvoiced as GST preparation applies it, on the invoiced state ("invoicedAt", 0.2.0
-- piece 13), never the number: an invoice minted during a release that failed is not a supply. Filter on invoiced_at, not
-- invoice_date: only the former can use an index.
CREATE OR REPLACE VIEW v_analytics_orders AS
SELECT
  o.id                       AS order_id,
  o."companyId"              AS company_id,
  o."orderNo"                AS order_no,
  o."invoiceNo"              AS invoice_no,
  o."invoicedAt"             AS invoiced_at,
  o."invoiceDate"            AS invoice_date,
  (o."invoicedAt" IS NOT NULL AND o.status <> 'CANCELLED'
    AND (o.status IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL)) AS invoiced,
  o."customerId"             AS customer_id,
  o."customerName"           AS customer_name,
  o."customerGstin"          AS customer_gstin,
  o."placeOfSupply"          AS place_of_supply,
  o."isInterState"           AS is_inter_state,
  o."deliveryRequired"       AS delivery_required,
  o.channel::text            AS channel,
  o.status::text             AS status,
  o."paymentMode"            AS payment_mode,
  o.subtotal                 AS subtotal,
  o."cgstAmount"             AS cgst_amount,
  o."sgstAmount"             AS sgst_amount,
  o."igstAmount"             AS igst_amount,
  o."extraCharges"           AS extra_charges,
  o."discountAmount"         AS discount_amount,
  o."roundOff"               AS round_off,
  o."grandTotal"             AS grand_total,
  o."creditAmount"           AS credit_amount,
  o."creditApprovedAmount"   AS credit_approved_amount,
  o."billingAgentId"         AS billing_agent_id,
  o."deliveredByDriverId"    AS delivered_by_driver_id,
  o."deliveredAt"            AS delivered_at,
  o."wantedBy"               AS wanted_by,
  o."deliveryTripId"         AS delivery_trip_id,
  o."sisterCompany"          AS sister_company,
  o."createdAt"              AS created_at,
  -- Passed under the supervisor's allowance (release 0.1.0, S2, appended at the end): not an override (D-C6). The allowance
  -- and the credit it covers up to, null and 0 otherwise
  o."creditAllowanceId"      AS credit_allowance_id,
  o."creditAllowanceAmount"  AS credit_allowance_amount,
  -- Appended for the stage times (24 Nov 2026), timestamptz: the first SUBMITTED entry and the last VERIFIED entry of the trail, and the
  -- first release's own instant (a counter sale's completion; delivery_required tells a trip's release from it). Null until then
  o."submittedAt"            AS submitted_at,
  o."verifiedAt"             AS verified_at,
  o."releasedAt"             AS released_at,
  -- Appended 5 Dec 2026 (0.2.0 step 2a-1, Q6): when the invoice last changed where it counts (made ready, edited, cancelled: the
  -- init's trigger, as v_tally_sales.changed_at). Analytics' sale facts re-read an order by it, on ("companyId", "tallyChangedAt", id)
  o."tallyChangedAt"         AS changed_at,
  -- Appended 10 Dec 2026 (0.2.0 step 5-15, Q16): the channel and status as stored (the enums), as v_dispatch_orders has them. A
  -- filter on channel or status (text, a cast) cannot use an index; on these it can: channel_key on ("companyId", channel,
  -- "invoicedAt"). Compare them to a plain parameter or literal (channel_key = $1, = ANY($1)), never to a ::text one
  o.channel                  AS channel_key,
  o.status                   AS status_key
FROM sales_orders o;

-- Lines with what the reports filter on. requested_qty is what the line bills: the demo's HSN summary and margin use it.
CREATE OR REPLACE VIEW v_analytics_order_lines AS
SELECT
  i.id              AS line_id,
  o."companyId"     AS company_id,
  i."orderId"       AS order_id,
  o."invoiceNo"     AS invoice_no,
  o."invoicedAt"    AS invoiced_at,
  (o."invoicedAt" IS NOT NULL AND o.status <> 'CANCELLED'
    AND (o.status IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL)) AS invoiced,
  o."customerId"    AS customer_id,
  o."customerName"  AS customer_name,
  o.channel::text   AS channel,
  i."godownId"      AS godown_id,
  i."itemId"        AS item_id,
  i.sku             AS sku,
  i."itemName"      AS item_name,
  i.uom             AS uom,
  i."hsnCode"       AS hsn_code,
  i."requestedQty"  AS requested_qty,
  i."verifiedQty"   AS verified_qty,
  i."unitPrice"     AS unit_price,
  i."gstRate"       AS gst_rate,
  i."taxableAmount" AS taxable,
  i."cgstAmount"    AS cgst,
  i."sgstAmount"    AS sgst,
  i."igstAmount"    AS igst,
  i."lineTotal"     AS line_total,
  -- Appended 10 Dec 2026 (0.2.0 step 5-15, Q16): the order's channel as stored, for a filter that can use the order's index
  o.channel         AS channel_key
FROM order_items i
JOIN sales_orders o ON o.id = i."orderId";

-- The order trail: every status move and note, who made it and in which role. It never names a cost.
CREATE OR REPLACE VIEW v_analytics_order_trail AS
SELECT
  l.id               AS entry_id,
  o."companyId"      AS company_id,
  l."orderId"        AS order_id,
  o."orderNo"        AS order_no,
  o."invoiceNo"      AS invoice_no,
  o."customerId"     AS customer_id,
  o."customerName"   AS customer_name,
  o."deliveryTripId" AS trip_id,
  l."fromStatus"::text AS from_status,
  l."toStatus"::text   AS to_status,
  l."actorId"        AS actor_id,
  l."actorRole"      AS actor_role,
  l.note             AS note,
  l."timestamp"      AS at,
  o."receiptId"      AS receipt_id,
  o."receiptNo"      AS receipt_no,
  NOT EXISTS (SELECT 1 FROM order_audit_logs p WHERE p."orderId" = l."orderId" AND p."timestamp" < l."timestamp") AS first_entry,
  -- Appended 10 Dec 2026 (0.2.0 step 5-15, Q16): the statuses as stored (the enum), for a filter with no cast on the column
  l."fromStatus"     AS from_status_key,
  l."toStatus"       AS to_status_key
FROM order_audit_logs l
JOIN sales_orders o ON o.id = l."orderId";

-- Credit overrides decided, valued as the demo values them. decided_at is timestamptz.
CREATE OR REPLACE VIEW v_analytics_credit_overrides AS
SELECT
  c.id             AS override_id,
  c."companyId"    AS company_id,
  c."orderId"      AS order_id,
  c.status::text   AS status,
  c."decidedAt"    AS decided_at,
  COALESCE(o."creditApprovedAmount", o."grandTotal") AS value,
  -- Appended 10 Dec 2026 (0.2.0 step 5-15, Q16): the status as stored, so status_key = 'APPROVED' reads ("companyId", status, "decidedAt")
  c.status         AS status_key
FROM credit_overrides c
JOIN sales_orders o ON o.id = c."orderId";

-- The supervisor's credit allowance (release 0.1.0, S2): every use (USE) and same-day give-back (RETURN), so bills passed under
-- an allowance are counted apart from the credit overrides (D-C6), which never include them: a pass decides no override.
-- granting marks the use of the bill approved when the allowance was given, an approval v_analytics_credit_overrides already
-- counts. business_date is the Indian business date of the use; at (timestamptz) is its latest change. No cost.
CREATE OR REPLACE VIEW v_analytics_credit_allowance_uses AS
SELECT
  u.id               AS use_id,
  a."companyId"      AS company_id,
  u."allowanceId"    AS allowance_id,
  a.kind::text       AS allowance_kind,
  a."customerId"     AS customer_id,
  a."customerName"   AS customer_name,
  u."orderId"        AS order_id,
  o."orderNo"        AS order_no,
  u."businessDate"   AS business_date,
  u.kind::text       AS kind,
  u.amount           AS amount,
  u."actorId"        AS actor_id,
  u.at               AS at,
  (u."orderId" = a."sourceOrderId" AND u."businessDate" = a."startDate") AS granting
FROM credit_allowance_uses u
JOIN credit_allowances a ON a.id = u."allowanceId"
JOIN sales_orders o ON o.id = u."orderId";

GRANT SELECT ON v_analytics_orders, v_analytics_order_lines, v_analytics_order_trail, v_analytics_credit_overrides, v_analytics_credit_allowance_uses TO choice_order_reader;

-- Entries with no order: changes to the price rules (SETTINGS_CHANGED), in the activity views' common shape. Old and new
-- values of the rules only, never a cost. at is timestamptz.
CREATE OR REPLACE VIEW v_activity_order AS
SELECT
  'order-settings:' || a.id AS entry_key,
  a."companyId"    AS company_id,
  a."timestamp"    AS at,
  a.action         AS action,
  a."actorId"      AS actor_id,
  a."actorRole"    AS actor_role,
  NULL::text       AS order_id,
  a.detail         AS detail,
  NULL::numeric    AS cost_value,
  jsonb_strip_nulls(jsonb_build_object('entity', 'PricingSettings', 'entityId', a."companyId", 'details', a.details)) AS refs,
  a.id             AS entry_id
FROM settings_audit_logs a;

GRANT SELECT ON v_activity_order TO choice_order_reader;

-- Each invoice's lines, with what a credit note needs (consumed by customer-receivables-service). creditable: the customer has the
-- invoice, so delivered or a counter sale. An order with no invoice, or a cancelled one, has no row. qty is what was invoiced: the
-- verified quantity if the godown changed it. invoiced_at is timestamptz. No cost.
CREATE OR REPLACE VIEW v_creditable_invoice_lines AS
SELECT
  o."companyId"        AS company_id,
  o.id                 AS order_id,
  o."orderNo"          AS order_no,
  o."invoiceNo"        AS invoice_no,
  o."invoicedAt"       AS invoiced_at,
  o."customerId"       AS customer_id,
  o."customerName"     AS customer_name,
  o.status::text       AS status,
  o.status IN ('DELIVERED', 'COMPLETED_COUNTER') AS creditable,
  o."placeOfSupply"    AS place_of_supply,
  o."isInterState"     AS is_inter_state,
  o.subtotal           AS subtotal,
  o."discountAmount"   AS discount_amount,
  o."grandTotal"       AS grand_total,
  o."creditAmount"     AS credit_amount,
  i.id                 AS line_id,
  i."itemId"           AS item_id,
  i.sku                AS sku,
  i."itemName"         AS item_name,
  i.uom                AS uom,
  i."hsnCode"          AS hsn_code,
  i."godownId"         AS godown_id,
  i."batchId"          AS batch_id,
  COALESCE(i."verifiedQty", i."requestedQty") AS qty,
  i."unitPrice"        AS unit_price,
  i."gstRate"          AS gst_rate,
  i."taxableAmount"    AS taxable_amount,
  i."cgstAmount"       AS cgst_amount,
  i."sgstAmount"       AS sgst_amount,
  i."igstAmount"       AS igst_amount,
  i."lineTotal"        AS line_total
FROM order_items i
JOIN sales_orders o ON o.id = i."orderId"
WHERE o."invoicedAt" IS NOT NULL
  AND o.status <> 'CANCELLED';

-- One row per invoice of v_creditable_invoice_lines, for the credit-note invoice picker: it pages and counts invoices without a
-- DISTINCT over lines. Same rule and columns as the lines view's header part. invoiced_at is timestamptz. No cost.
CREATE OR REPLACE VIEW v_creditable_invoices AS
SELECT
  o."companyId"        AS company_id,
  o.id                 AS order_id,
  o."orderNo"          AS order_no,
  o."invoiceNo"        AS invoice_no,
  o."invoicedAt"       AS invoiced_at,
  o."customerId"       AS customer_id,
  o."customerName"     AS customer_name,
  o.status::text       AS status,
  o.status IN ('DELIVERED', 'COMPLETED_COUNTER') AS creditable,
  o."placeOfSupply"    AS place_of_supply,
  o."isInterState"     AS is_inter_state,
  o.subtotal           AS subtotal,
  o."discountAmount"   AS discount_amount,
  o."grandTotal"       AS grand_total,
  o."creditAmount"     AS credit_amount,
  -- REMOVED or CANCELLED: its voucher was deleted or cancelled in Tally, so its number may be another invoice's now; else null
  o."tallyGone"        AS tally_gone
FROM sales_orders o
WHERE o."invoicedAt" IS NOT NULL
  AND o.status <> 'CANCELLED';

GRANT SELECT ON v_creditable_invoice_lines, v_creditable_invoices TO choice_order_reader;

-- =============================================================================
-- tally-sync-service: sales vouchers (docs/architecture/tally-sync-contracts.md, section 1). Same reader role.
-- at is timestamptz; invoice_date is the invoice's stored business date (SalesOrder.invoiceDate). The sales key comes from compliance-einvoice-service
-- (v_tally_invoice_documents), never from the order's JSON. No cost.
-- =============================================================================

-- Sales invoice header: one row per invoiced order ("invoicedAt", the invoiced state of 0.2.0 piece 13, never
-- the number). ready: released or completed, as the other sales views: an invoice minted during a release that failed is not a supply. Scanned by company_id and at (index [companyId, invoicedAt]).
CREATE OR REPLACE VIEW v_tally_sales AS
SELECT
  o."companyId"            AS company_id,
  o.id                     AS doc_id,
  o."orderNo"              AS order_no,
  o."invoiceNo"            AS doc_no,
  o."invoicedAt"           AS at,
  o."invoiceDate"          AS invoice_date,
  (o."invoicedAt" IS NOT NULL
    AND (o.status IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL)) AS ready,
  (o.status = 'CANCELLED' OR o."cancelledAt" IS NOT NULL) AS cancelled,
  o."revokedAt"            AS revoked_at,
  o.status::text           AS status,
  o."releasedAt"           AS released_at,
  o.channel::text          AS channel,
  o."seriesPrefix"         AS series_prefix,
  o."priceLevel"::text     AS price_level,
  o."customerId"           AS customer_id,
  o."customerName"         AS customer_name,
  o."customerGstin"        AS customer_gstin,
  o."sisterCompany"        AS sister_company,
  o."placeOfSupply"        AS place_of_supply,
  o."isInterState"         AS is_inter_state,
  o."deliveryRequired"     AS delivery_required,
  o."creditAmount"         AS credit_amount,
  o.subtotal               AS subtotal,
  o."cgstAmount"           AS cgst_amount,
  o."sgstAmount"           AS sgst_amount,
  o."igstAmount"           AS igst_amount,
  o."extraCharges"         AS extra_charges,
  o."discountAmount"       AS discount_amount,
  o."roundOff"             AS round_off,
  o."grandTotal"           AS grand_total,
  -- The Tally voucher a brought-in sale came from (POST /orders/tally-bring-in): the scan links it as already SYNCED. Null otherwise
  o."tallyMasterId"        AS tally_master_id,
  -- Who brought it in (appended after tally_master_id): shown on the linked job's history. Null otherwise
  o."tallyBroughtInBy"     AS tally_brought_in_by,
  -- The stored due date of the part on account (release 0.1.0, S2, appended at the end): tally-sync sends due_date minus
  -- invoice_date as BILLCREDITPERIOD and BASICDUEDATEOFPYMT. Null when nothing is on account
  o."dueDate"              AS due_date,
  -- The Ship to (0.2.0 D2-52, appended after due_date), null without one. place_of_supply above is already decided from it
  -- (the Ship to's state, or the customer's with third party delivery): the voucher's PLACEOFSUPPLY follows place_of_supply
  o."shipToName"           AS ship_to_name,
  o."shipToAddress"        AS ship_to_address,
  o."shipToCity"           AS ship_to_city,
  o."shipToPincode"        AS ship_to_pincode,
  o."shipToStateCode"      AS ship_to_state_code,
  o."shipToGstin"          AS ship_to_gstin,
  o."thirdPartyDelivery"   AS third_party_delivery,
  -- When the owner last created, made ready, edited or cancelled it (0.2.0 piece 12, set by the table's trigger): tally-sync's scan reads on it
  o."tallyChangedAt" AS changed_at,
  -- The core columns of every Tally voucher view (0.2.0 piece 13, appended last, choice-doc plans/0.2.0/TALLY-NUMBERS-AND-IDS.md section 5).
  -- erp_ref is the ERP reference choice-erp:<company>:<KIND>:<id> (D2-38), Tally's REMOTEID from step 3 (tally-sync still sends the
  -- bare document id until then), voucher_kind the tally-sync job kind, version one more on each change Tally must hear (the trigger),
  -- invoiced_at the invoiced state, tally_number the number Tally holds (still the number minted at save, empty until numbered from step 4)
  'choice-erp:' || o."companyId" || ':SALES:' || o.id::text AS erp_ref,
  'SALES'::text            AS voucher_kind,
  o."tallyVersion"         AS version,
  o."invoicedAt"           AS invoiced_at,
  o."invoiceNo"            AS tally_number
FROM sales_orders o
WHERE o."invoicedAt" IS NOT NULL;

-- Invoice lines. requested_qty is what the line bills (demo salesVoucher); verified_qty is for the console only.
-- Read by doc_id after the header scan (index [orderId]).
CREATE OR REPLACE VIEW v_tally_sales_lines AS
SELECT
  o."companyId"     AS company_id,
  i."orderId"       AS doc_id,
  i.id              AS line_id,
  i."itemId"        AS item_id,
  i.sku             AS sku,
  i."itemName"      AS item_name,
  i.uom             AS uom,
  i."hsnCode"       AS hsn_code,
  i."godownId"      AS godown_id,
  i."requestedQty"  AS requested_qty,
  i."verifiedQty"   AS verified_qty,
  i."unitPrice"     AS unit_price,
  i."gstRate"       AS gst_rate,
  i."taxableAmount" AS taxable_amount,
  i."cgstAmount"    AS cgst_amount,
  i."sgstAmount"    AS sgst_amount,
  i."igstAmount"    AS igst_amount,
  i."lineTotal"     AS line_total
FROM order_items i
JOIN sales_orders o ON o.id = i."orderId";

-- Freight and discount ledger names per company. A company with no pricing_settings row reads the defaults of
-- src/modules/orders/price-check.ts, as the service does.
CREATE OR REPLACE VIEW v_tally_sales_ledgers AS
SELECT
  c.company_id                                                                              AS company_id,
  COALESCE(p."discountLedger", CASE WHEN c.company_id = 'FS' THEN 'DISCOUNT ALLOWED' ELSE 'Trade Discount' END)        AS discount_ledger,
  COALESCE(p."freightLedger", CASE WHEN c.company_id = 'FS' THEN 'PACKING AND FORWARDING' ELSE 'CARRIAGE OUTWARDS' END) AS freight_ledger
FROM (VALUES ('CTL'), ('FS')) AS c(company_id)
LEFT JOIN pricing_settings p ON p."companyId" = c.company_id;

GRANT SELECT ON v_tally_sales, v_tally_sales_lines, v_tally_sales_ledgers TO choice_order_reader;

-- =============================================================================
-- Claim tags (release 0.1.0 A10, S3-BUILD-CONTRACT.md 7.1 and 7.6). Same reader role. No cost.
-- =============================================================================

-- One row per claim tag, for analytics' Possible claims, which reads it live: a whole-sale tag has a null order_item_id (and
-- item); a line tag names its line. invoice_date is the invoice's business date (a DATE, copied onto the tag when it is tagged);
-- tagged_at is the last tag or re-tag (timestamptz). claim_key (appended) is the tag's stable unique key, the line's id or
-- "order:<order id>" for a whole-sale tag: the tiebreaker of the report's keyset. An untag deletes the tag, so it leaves the
-- report at once. The report's reads stay on indexes of order_claims as the data grows:
--   the page:    WHERE company_id = $1 AND invoice_date >= $2 AND invoice_date <= $3 [AND (invoice_date, claim_key) > or < ($4, $5)]
--                ORDER BY invoice_date, claim_key (ASC or DESC) LIMIT n                     ("companyId", "invoiceDate", id)
--                ... AND supplier_id = $6                            ("companyId", "supplierId", "invoiceDate", id)
--                by brand, below                                     ("companyId", "brandId", "invoiceDate", id)
--   tagged between: WHERE company_id = $1 AND tagged_at >= $2 AND tagged_at < $3 [AND (tagged_at, claim_key) > or < ($4, $5)]
--                ORDER BY tagged_at, claim_key (ASC or DESC) LIMIT n                     ("companyId", "taggedAt", id)
--                ... AND supplier_id = $6                            ("companyId", "supplierId", "taggedAt", id)
--                by brand, below                                     ("companyId", "brandId", "taggedAt", id)
--   supplier and brand: company_id = $1 AND supplier_id = $2 AND brand_id = b.id, one read per brand id, the same ranges and order
--                ("companyId", "supplierId", "brandId", "invoiceDate" or "taggedAt", id)
--   the totals:  SELECT COUNT(*), SUM(expected_amount) ... with the same filters, on the same indexes (by brand: brand_id = ANY($6))
-- By brand (P6, M6): brand is the name when tagged, shown and never filtered by; brand_id, appended, is inventory's id. A brand is its
-- own id and those merged into it (v_item_taxa: merged_into_id = $1), given as one array $6, each id once. The page is read once per id,
-- bounded and ordered by the whole index key, and the first n of them all kept:
--     SELECT p.* FROM unnest($6::text[]) AS b(id) CROSS JOIN LATERAL (
--       SELECT ... FROM v_order_claims
--        WHERE (company_id, brand_id, invoice_date) >= ($1, b.id, $2) AND (company_id, brand_id, invoice_date) <= ($1, b.id, $3)
--              [AND (company_id, brand_id, invoice_date, claim_key) > ($1, b.id, $4, $5)]
--        ORDER BY company_id, brand_id, invoice_date, claim_key LIMIT n) p
--      ORDER BY p.invoice_date, p.claim_key LIMIT n
--   (newest first: < and every column DESC; tagged between: tagged_at for invoice_date, its upper bound <). brand_id = ANY($6) with
--   ORDER BY invoice_date, claim_key would be served by the company's own index, and walked through the other brands' tags.
-- A page reads each row's order and line by primary key. Both joins are LEFT JOINs on unique keys (the order always exists:
-- "orderId" is a NOT NULL foreign key), so PostgreSQL drops them from the totals, which then read order_claims alone.
CREATE OR REPLACE VIEW v_order_claims AS
SELECT
  c."orderId"        AS order_id,
  c."orderItemId"    AS order_item_id,
  c."companyId"      AS company_id,
  o."invoiceNo"      AS invoice_no,
  c."invoiceDate"    AS invoice_date,
  o."customerId"     AS customer_id,
  o."customerName"   AS customer_name,
  i."itemId"         AS item_id,
  i."itemName"       AS item_name,
  c.brand            AS brand,
  c."supplierId"     AS supplier_id,
  c."supplierName"   AS supplier_name,
  c."expectedAmount" AS expected_amount,
  c.note             AS note,
  c."taggedBy"       AS tagged_by,
  c."taggedAt"       AS tagged_at,
  c.id               AS claim_key,
  c."brandId"        AS brand_id
FROM order_claims c
LEFT JOIN sales_orders o ON o.id = c."orderId"
LEFT JOIN order_items i ON i.id = c."orderItemId";

GRANT SELECT ON v_order_claims TO choice_order_reader;

-- =============================================================================
-- order-sales-service: cross-service READ CONTRACT (AGENT.md §3.5)
--
-- Other services may read choice_order_db ONLY through the v_* views below,
-- connecting as the read-only role `choice_order_reader`. Tables stay private.
--
-- Apply after `prisma migrate deploy` (idempotent):
--   psql "$ORDERS_DATABASE_URL" -f prisma/sql/contract-views.sql
-- =============================================================================

-- New columns are appended: CREATE OR REPLACE VIEW cannot reorder existing ones.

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
  o."deliveredAt"          AS delivered_at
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
CREATE OR REPLACE VIEW v_sister_invoices AS
SELECT
  o.id                     AS invoice_id,
  o."invoiceNo"            AS invoice_no,
  o."companyId"            AS from_company_id,
  o."sisterCompany"        AS to_company_id,
  (o."invoicedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS invoice_date,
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
  AND o."invoiceNo" IS NOT NULL
  -- Released goods only: a number minted during a release that failed must not reach the buyer's desk
  AND (o.status::text IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

-- Lines of those invoices; qty is what the godown verified, else what was requested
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
  i."gstRate"       AS gst_rate
FROM order_items i
JOIN sales_orders o ON o.id = i."orderId"
WHERE o."sisterCompany" IS NOT NULL
  AND o."invoiceNo" IS NOT NULL
  AND (o.status::text IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

-- Sales invoices for GST preparation in compliance-einvoice-service. Released or completed orders only: a number
-- minted during a release that failed is not a supply. invoice_date is the Indian business date of the invoice.
CREATE OR REPLACE VIEW v_gst_sales_invoices AS
SELECT
  o."companyId"            AS company_id,
  o.id                     AS order_id,
  o."invoiceNo"            AS invoice_no,
  (o."invoicedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS invoice_date,
  o."customerName"         AS buyer_name,
  o."customerGstin"        AS buyer_gstin,
  o."placeOfSupply"        AS state_code,
  o."isInterState"         AS is_inter_state,
  o.channel::text          AS channel,
  o.subtotal               AS taxable,
  o."cgstAmount"           AS cgst,
  o."sgstAmount"           AS sgst,
  o."igstAmount"           AS igst,
  o."extraCharges"         AS extra_charges,
  o."roundOff"             AS round_off,
  o."grandTotal"           AS grand_total,
  o.status::text           AS status,
  o."discountAmount"       AS discount_amount,
  o."discountReason"::text AS discount_reason
FROM sales_orders o
WHERE o."invoiceNo" IS NOT NULL
  AND o."invoicedAt" IS NOT NULL
  AND (o.status::text IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

-- Lines of those invoices (HSN summary). qty is what the godown verified, else what was requested.
CREATE OR REPLACE VIEW v_gst_sales_lines AS
SELECT
  o."companyId"            AS company_id,
  o.id                     AS order_id,
  o."invoiceNo"            AS invoice_no,
  (o."invoicedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS invoice_date,
  o."customerGstin"        AS buyer_gstin,
  o."placeOfSupply"        AS state_code,
  o.channel::text          AS channel,
  i.id                     AS line_id,
  i."hsnCode"              AS hsn_code,
  i.uom                    AS uom,
  COALESCE(i."verifiedQty", i."requestedQty") AS qty,
  i."gstRate"              AS gst_rate,
  i."taxableAmount"        AS taxable,
  i."cgstAmount"           AS cgst,
  i."sgstAmount"           AS sgst,
  i."igstAmount"           AS igst,
  i."lineTotal"            AS line_total
FROM order_items i
JOIN sales_orders o ON o.id = i."orderId"
WHERE o."invoiceNo" IS NOT NULL
  AND o."invoicedAt" IS NOT NULL
  AND (o.status::text IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

-- A customer's invoices for the running ledger (consumed by customer-receivables-service). Released or completed orders
-- only, as above. invoiced_at is timestamp(3) holding UTC.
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
WHERE o."invoiceNo" IS NOT NULL
  AND o."invoicedAt" IS NOT NULL
  AND o.status::text <> 'CANCELLED'
  AND (o.status::text IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'choice_order_reader') THEN
    -- No password: it cannot sign in until `npm run db:reader-password` sets one from the secrets manager
    CREATE ROLE choice_order_reader LOGIN PASSWORD NULL;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE choice_order_db TO choice_order_reader;
GRANT USAGE ON SCHEMA public TO choice_order_reader;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM choice_order_reader;
GRANT SELECT ON v_dispatch_orders, v_dispatch_order_lines, v_sister_invoices, v_sister_invoice_lines, v_gst_sales_invoices, v_gst_sales_lines, v_customer_invoices TO choice_order_reader;

-- =============================================================================
-- analytics-reporting-service: dashboard, reports and activity. Same reader role. No cost anywhere in this service.
-- invoiced_at, delivered_at, created_at and at are timestamp(3) holding UTC; invoice_date is the Indian business date.
-- =============================================================================

-- Every order. `invoiced` is the demo's isInvoiced as GST preparation applies it: a number minted during a release that
-- failed is not a supply. Filter on invoiced_at, not invoice_date: only the former can use an index.
CREATE OR REPLACE VIEW v_analytics_orders AS
SELECT
  o.id                       AS order_id,
  o."companyId"              AS company_id,
  o."orderNo"                AS order_no,
  o."invoiceNo"              AS invoice_no,
  o."invoicedAt"             AS invoiced_at,
  (o."invoicedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date AS invoice_date,
  (o."invoiceNo" IS NOT NULL AND o."invoicedAt" IS NOT NULL AND o.status::text <> 'CANCELLED'
    AND (o.status::text IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL)) AS invoiced,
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
  o."createdAt"              AS created_at
FROM sales_orders o;

-- Lines with what the reports filter on. requested_qty is what the line bills: the demo's HSN summary and margin use it.
CREATE OR REPLACE VIEW v_analytics_order_lines AS
SELECT
  i.id              AS line_id,
  o."companyId"     AS company_id,
  i."orderId"       AS order_id,
  o."invoiceNo"     AS invoice_no,
  o."invoicedAt"    AS invoiced_at,
  (o."invoiceNo" IS NOT NULL AND o."invoicedAt" IS NOT NULL AND o.status::text <> 'CANCELLED'
    AND (o.status::text IN ('ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER') OR o."releasedAt" IS NOT NULL)) AS invoiced,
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
  i."lineTotal"     AS line_total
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
  NOT EXISTS (SELECT 1 FROM order_audit_logs p WHERE p."orderId" = l."orderId" AND p."timestamp" < l."timestamp") AS first_entry
FROM order_audit_logs l
JOIN sales_orders o ON o.id = l."orderId";

-- Credit overrides decided, valued as the demo values them. decided_at is timestamp(3) holding UTC.
CREATE OR REPLACE VIEW v_analytics_credit_overrides AS
SELECT
  c.id             AS override_id,
  c."companyId"    AS company_id,
  c."orderId"      AS order_id,
  c.status::text   AS status,
  c."decidedAt"    AS decided_at,
  COALESCE(o."creditApprovedAmount", o."grandTotal") AS value
FROM credit_overrides c
JOIN sales_orders o ON o.id = c."orderId";

GRANT SELECT ON v_analytics_orders, v_analytics_order_lines, v_analytics_order_trail, v_analytics_credit_overrides TO choice_order_reader;

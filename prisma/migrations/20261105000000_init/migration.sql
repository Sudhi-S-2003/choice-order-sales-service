-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('DRAFT', 'CREDIT_HOLD', 'PRICE_HOLD', 'PENDING_INVENTORY', 'DISCREPANCY_FLAGGED', 'RECHECK', 'VERIFIED', 'LOADING', 'LOAD_CHECKED', 'COMPLETED_COUNTER', 'ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OrderPriority" AS ENUM ('URGENT', 'STANDARD');

-- CreateEnum
CREATE TYPE "CreditStatus" AS ENUM ('APPROVED', 'WARNED', 'BLOCKED', 'OVERRIDDEN');

-- CreateEnum
CREATE TYPE "DiscrepancyReason" AS ENUM ('DAMAGED', 'SHORTAGE', 'WRONG_BRAND_BATCH', 'EXPIRED');

-- CreateEnum
CREATE TYPE "SalesChannel" AS ENUM ('INSTITUTIONAL', 'RETAIL', 'LULU');

-- CreateEnum
CREATE TYPE "OverrideStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "PriceSource" AS ENUM ('CUSTOMER', 'LEVEL', 'NONE');

-- CreateEnum
CREATE TYPE "RateReason" AS ENUM ('CUSTOMER_AGREED', 'COMPETITOR', 'BULK', 'CLEARANCE', 'DAMAGED_PACK', 'LIST_OUTDATED', 'SCHEME', 'NO_LIST_PRICE', 'OTHER');

-- CreateEnum
CREATE TYPE "DiscountReason" AS ENUM ('PROMPT_PAYMENT', 'CUSTOMER_AGREED', 'SHORT_OR_DAMAGED', 'ROUNDING', 'SCHEME', 'OTHER');

-- CreateEnum
CREATE TYPE "PriceLevel" AS ENUM ('INSTITUTIONAL', 'CASH_AND_CARRY', 'RETAIL', 'LULU', 'MRP');

-- CreateTable
CREATE TABLE "sales_orders" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL DEFAULT 'CTL',
    "orderNo" TEXT NOT NULL,
    "invoiceNo" TEXT,
    "channel" "SalesChannel" NOT NULL DEFAULT 'INSTITUTIONAL',
    "channelReason" TEXT,
    "seriesPrefix" TEXT NOT NULL DEFAULT 'CW',
    "sisterCompany" TEXT,
    "customerId" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerGstin" TEXT,
    "billingAgentId" TEXT NOT NULL,
    "billingOwnerId" TEXT,
    "inventoryCheckerId" TEXT,
    "priceLevel" "PriceLevel" NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'DRAFT',
    "priority" "OrderPriority" NOT NULL DEFAULT 'STANDARD',
    "wantedBy" DATE,
    "deliveryRequired" BOOLEAN NOT NULL DEFAULT true,
    "deliveryTripId" TEXT,
    "tripNumber" TEXT,
    "vehicleReg" TEXT,
    "tripStopPriority" INTEGER,
    "placeOfSupply" TEXT NOT NULL,
    "isInterState" BOOLEAN NOT NULL DEFAULT false,
    "subtotal" DECIMAL(12,2) NOT NULL,
    "cgstAmount" DECIMAL(12,2) NOT NULL,
    "sgstAmount" DECIMAL(12,2) NOT NULL,
    "igstAmount" DECIMAL(12,2) NOT NULL,
    "extraCharges" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "discountAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "discountReason" "DiscountReason",
    "discountNote" TEXT,
    "roundOff" DECIMAL(6,2) NOT NULL DEFAULT 0,
    "grandTotal" DECIMAL(12,2) NOT NULL,
    "priceHoldReasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "priceApproval" JSONB,
    "paymentMode" TEXT,
    "paymentReference" TEXT,
    "amountReceived" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "creditAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "creditStatus" "CreditStatus",
    "creditReasons" JSONB,
    "creditRequestNote" TEXT,
    "creditOverrideApproved" BOOLEAN NOT NULL DEFAULT false,
    "creditOverrideBy" TEXT,
    "creditOverrideNote" TEXT,
    "creditApprovedAmount" DECIMAL(12,2),
    "receiptId" TEXT,
    "receiptNo" TEXT,
    "paymentComponents" JSONB,
    "cashTendered" DECIMAL(12,2),
    "changeReturned" DECIMAL(12,2),
    "completedAt" TIMESTAMP(3),
    "completedBy" TEXT,
    "releasedAt" TIMESTAMP(3),
    "invoicedAt" TIMESTAMP(3),
    "dueDate" DATE,
    "podPhotoUrl" TEXT,
    "podReceiverName" TEXT,
    "podNotes" TEXT,
    "podGeo" TEXT,
    "deliveredByDriverId" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "discrepancyNote" TEXT,
    "discrepancyFlaggedAt" TIMESTAMP(3),
    "discrepancyReasons" "DiscrepancyReason"[] DEFAULT ARRAY[]::"DiscrepancyReason"[],
    "recheckReason" TEXT,
    "recheckRequestedBy" TEXT,
    "recheckRequestedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "einvoice" JSONB,
    "ewayBill" JSONB,
    "sourceDocumentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sales_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_items" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "itemName" TEXT NOT NULL,
    "uom" TEXT NOT NULL,
    "hsnCode" TEXT,
    "batchId" TEXT,
    "godownId" TEXT NOT NULL,
    "requestedQty" DECIMAL(12,3) NOT NULL,
    "verifiedQty" DECIMAL(12,3),
    "unitPrice" DECIMAL(10,2) NOT NULL,
    "listPrice" DECIMAL(10,2),
    "priceSource" "PriceSource" NOT NULL DEFAULT 'NONE',
    "rateReason" "RateReason",
    "rateNote" TEXT,
    "gstRate" DECIMAL(5,2) NOT NULL,
    "taxableAmount" DECIMAL(12,2) NOT NULL,
    "cgstAmount" DECIMAL(12,2) NOT NULL,
    "sgstAmount" DECIMAL(12,2) NOT NULL,
    "igstAmount" DECIMAL(12,2) NOT NULL,
    "lineTotal" DECIMAL(12,2) NOT NULL,
    "isDiscrepancy" BOOLEAN NOT NULL DEFAULT false,
    "discrepancyReason" "DiscrepancyReason",
    "discrepancyNotes" TEXT,
    "reservedQty" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "loaded" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "order_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_audit_logs" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "fromStatus" "OrderStatus" NOT NULL,
    "toStatus" "OrderStatus" NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "note" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "order_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "credit_overrides" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL DEFAULT 'CTL',
    "orderId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "orderAmount" DECIMAL(12,2) NOT NULL,
    "reasons" JSONB NOT NULL,
    "requestNote" TEXT,
    "requestedBy" TEXT NOT NULL,
    "status" "OverrideStatus" NOT NULL DEFAULT 'PENDING',
    "decidedBy" TEXT,
    "decisionNote" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "credit_overrides_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pricing_settings" (
    "companyId" TEXT NOT NULL,
    "rateCutHoldPct" DECIMAL(5,2) NOT NULL DEFAULT 5,
    "minMarginPct" DECIMAL(5,2) NOT NULL DEFAULT 3,
    "discountLimitAmount" DECIMAL(12,2) NOT NULL DEFAULT 500,
    "discountLimitPct" DECIMAL(5,2) NOT NULL DEFAULT 2,
    "discountLedger" TEXT NOT NULL,
    "freightLedger" TEXT NOT NULL,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pricing_settings_pkey" PRIMARY KEY ("companyId")
);

-- CreateTable
CREATE TABLE "document_sequences" (
    "key" TEXT NOT NULL,
    "lastValue" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_sequences_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "topic" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "headers" JSONB,
    "traceId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sales_orders_invoiceNo_key" ON "sales_orders"("invoiceNo");

-- CreateIndex
CREATE INDEX "sales_orders_companyId_createdAt_idx" ON "sales_orders"("companyId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_status_createdAt_idx" ON "sales_orders"("companyId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_status_deliveredAt_idx" ON "sales_orders"("companyId", "status", "deliveredAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_deliveryRequired_status_createdAt_idx" ON "sales_orders"("companyId", "deliveryRequired", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_customerId_createdAt_idx" ON "sales_orders"("companyId", "customerId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_priority_createdAt_idx" ON "sales_orders"("companyId", "priority", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_channel_createdAt_idx" ON "sales_orders"("companyId", "channel", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_paymentMode_createdAt_idx" ON "sales_orders"("companyId", "paymentMode", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_invoicedAt_idx" ON "sales_orders"("companyId", "invoicedAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_channel_invoicedAt_idx" ON "sales_orders"("companyId", "channel", "invoicedAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_deliveredAt_idx" ON "sales_orders"("companyId", "deliveredAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_completedAt_idx" ON "sales_orders"("companyId", "completedAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_companyId_deliveryTripId_idx" ON "sales_orders"("companyId", "deliveryTripId");

-- CreateIndex
CREATE INDEX "sales_orders_sisterCompany_invoicedAt_idx" ON "sales_orders"("sisterCompany", "invoicedAt" DESC);

-- CreateIndex
CREATE INDEX "sales_orders_order_no_trgm" ON "sales_orders" USING GIN ("orderNo" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "sales_orders_invoice_no_trgm" ON "sales_orders" USING GIN ("invoiceNo" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "sales_orders_customer_name_trgm" ON "sales_orders" USING GIN ("customerName" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "sales_orders_receipt_no_trgm" ON "sales_orders" USING GIN ("receiptNo" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "sales_orders_companyId_orderNo_key" ON "sales_orders"("companyId", "orderNo");

-- CreateIndex
CREATE UNIQUE INDEX "sales_orders_companyId_sourceDocumentId_key" ON "sales_orders"("companyId", "sourceDocumentId");

-- CreateIndex
CREATE INDEX "order_items_orderId_idx" ON "order_items"("orderId");

-- CreateIndex
CREATE INDEX "order_audit_logs_orderId_timestamp_idx" ON "order_audit_logs"("orderId", "timestamp");

-- CreateIndex
CREATE INDEX "order_audit_logs_timestamp_idx" ON "order_audit_logs"("timestamp" DESC);

-- CreateIndex
CREATE INDEX "credit_overrides_companyId_status_createdAt_idx" ON "credit_overrides"("companyId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "credit_overrides_companyId_status_decidedAt_idx" ON "credit_overrides"("companyId", "status", "decidedAt");

-- CreateIndex
CREATE INDEX "credit_overrides_companyId_customerId_createdAt_idx" ON "credit_overrides"("companyId", "customerId", "createdAt");

-- CreateIndex
CREATE INDEX "credit_overrides_orderId_idx" ON "credit_overrides"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_seq_key" ON "outbox_events"("seq");

-- CreateIndex
CREATE INDEX "outbox_events_publishedAt_nextAttemptAt_idx" ON "outbox_events"("publishedAt", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "outbox_events_topic_key_seq_idx" ON "outbox_events"("topic", "key", "seq");

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "sales_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_audit_logs" ADD CONSTRAINT "order_audit_logs_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "sales_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "credit_overrides" ADD CONSTRAINT "credit_overrides_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "sales_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;


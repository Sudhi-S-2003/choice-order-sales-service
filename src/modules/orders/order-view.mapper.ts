import { OrderAuditLog, OrderClaim, OrderItem, OrderStatus, Prisma, RecordOrigin, SalesOrder } from '@prisma/client';
import { EDITABLE_STATUSES } from '../../common/constants/business.constants';
import { priceNumber } from '../../common/utils/customer-price.util';
import { toNumber } from '../../common/utils/money.util';
import { freightAmounts } from '../../common/utils/gst-calc.util';
import { businessDateOf, fromDbDate } from '../../common/utils/date.util';
import { placeOfSupplyLabel } from '../../common/utils/gst-states.util';
import { PriceApproval, shortShelfApproved } from './price-check';

export type OrderWithItems = SalesOrder & { items: OrderItem[] };

/** What clears a line's godown flag, and with it what the godown picked on a wrong batch (A7). */
export const CLEAR_DISCREPANCY = {
  isDiscrepancy: false,
  discrepancyReason: null,
  discrepancyNotes: null,
  pickedBatchId: null,
  pickedBatchNumber: null,
  pickedLot: null,
} satisfies Prisma.OrderItemUncheckedUpdateInput;

const qty = (v: Prisma.Decimal | null) => (v === null ? null : Number(v.toFixed(3)));

// Past these a trip has been released: the truck is no longer loading this order
const OFF_THE_BAY: OrderStatus[] = ['ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER', 'CANCELLED'];

/**
 * Billing can still edit, revoke or ask for a recheck: nothing is invoiced yet. An invoiced order is never editable. Invoiced is the
 * state (invoicedAt, 0.2.0 piece 13), never the number.
 */
export const isEditable = (o: Pick<SalesOrder, 'status' | 'invoicedAt'>) => EDITABLE_STATUSES.includes(o.status) && !o.invoicedAt;

/** An order returned to the depot, already invoiced, on a truck being loaded again. */
export const isReloading = (o: Pick<SalesOrder, 'status' | 'invoicedAt' | 'releasedAt'>) =>
  !!o.invoicedAt && !!o.releasedAt && (o.status === OrderStatus.LOADING || o.status === OrderStatus.LOAD_CHECKED);

/**
 * An order invoiced on a truck being loaded that was never released (0.2.0 step 5-11b, D2-60): a release numbered it and did not
 * finish. Its invoice stands; billing may still take it off the truck, and it goes back to the depot keeping the invoice.
 */
export const isInvoicedUnreleased = (o: Pick<SalesOrder, 'status' | 'invoicedAt' | 'releasedAt'>) =>
  !!o.invoicedAt && !o.releasedAt && (o.status === OrderStatus.LOADING || o.status === OrderStatus.LOAD_CHECKED);

/** What the driver still has to collect: zero for credit sales and once paid. */
export function collectable(o: Pick<SalesOrder, 'deliveryRequired' | 'paymentMode' | 'grandTotal' | 'amountReceived'>): number {
  if (!o.deliveryRequired || o.paymentMode === 'CREDIT') return 0;
  const due = o.grandTotal.minus(o.amountReceived);
  return due.gt(0) ? toNumber(due) : 0;
}

/**
 * Delivered on a later business day (IST) than the wanted-by date. No wanted-by date is never late, as the dashboard's on-time
 * figure counts it. Stored with the delivery as "deliveredLate" (0.2.0 step 5-15, Q17), which GET /orders?late= reads on
 * ("companyId", "deliveredLate", "deliveredAt" DESC, id DESC).
 */
export function deliveredLateOf(deliveredAt: Date, wantedBy: Date | null): boolean {
  const wanted = fromDbDate(wantedBy);
  return wanted !== null && businessDateOf(deliveredAt) > wanted;
}

/** Whether the order was delivered late (deliveredLateOf): the stored value; null until delivered. */
export function isDeliveredLate(o: Pick<SalesOrder, 'deliveredAt' | 'wantedBy' | 'deliveredLate'>): boolean | null {
  if (!o.deliveredAt) return null;
  return o.deliveredLate ?? deliveredLateOf(o.deliveredAt, o.wantedBy);
}

/** A staff member named as the audit trail names them: null when there is no id or the staff directory has no name for it. */
export function staffRef(id: string | null, names: Map<string, string>) {
  const fullName = id ? names.get(id) : undefined;
  return id && fullName ? { id, fullName } : null;
}

export function toItemView(i: OrderItem) {
  return {
    id: i.id,
    itemId: i.itemId,
    sku: i.sku,
    itemName: i.itemName,
    uom: i.uom,
    hsnCode: i.hsnCode,
    godownId: i.godownId,
    batchId: i.batchId,
    requestedQty: qty(i.requestedQty),
    verifiedQty: qty(i.verifiedQty),
    unitPrice: priceNumber(i.unitPrice),
    listPrice: i.listPrice === null ? null : priceNumber(i.listPrice),
    priceSource: i.priceSource,
    priceLabel: i.priceLabel,
    rateReason: i.rateReason,
    rateNote: i.rateNote,
    gstRate: toNumber(i.gstRate),
    taxableAmount: toNumber(i.taxableAmount),
    cgstAmount: toNumber(i.cgstAmount),
    sgstAmount: toNumber(i.sgstAmount),
    igstAmount: toNumber(i.igstAmount),
    lineTotal: toNumber(i.lineTotal),
    reservedQty: qty(i.reservedQty),
    isDiscrepancy: i.isDiscrepancy,
    discrepancyReason: i.discrepancyReason,
    discrepancyNotes: i.discrepancyNotes,
    // A WRONG_BATCH discrepancy: what the godown picked, offered as "Use batch X" (A7)
    pickedBatch: i.pickedBatchId ? { batchId: i.pickedBatchId, batchNumber: i.pickedBatchNumber, lot: i.pickedLot, label: pickedLabel(i) } : null,
    // The batch chosen for the line and the reason a short one was sold anyway (A7)
    chosenBatchId: i.chosenBatchId,
    shelfNote: i.shelfNote,
    loaded: i.loaded,
  };
}

/** "B-125", or "B-125 (lot 2)" for a later lot, as batch-cost.ts names a batch. */
const pickedLabel = (i: Pick<OrderItem, 'pickedBatchNumber' | 'pickedLot'>) =>
  i.pickedBatchNumber ? ((i.pickedLot ?? 1) > 1 ? `${i.pickedBatchNumber} (lot ${i.pickedLot})` : i.pickedBatchNumber) : null;

/** Freight's GST split as the order's own engine works it out (gst-calc.util freightAmounts): 0 when there is no freight. */
export function freightGstView(extraCharges: Prisma.Decimal, isInterState: boolean) {
  const f = freightAmounts(extraCharges, isInterState);
  return { freightCgst: toNumber(f.cgstAmount), freightSgst: toNumber(f.sgstAmount), freightIgst: toNumber(f.igstAmount) };
}

function derivedFields(o: SalesOrder) {
  return {
    editable: isEditable(o),
    onLoadingTruck: !!o.deliveryTripId && !OFF_THE_BAY.includes(o.status),
    collectable: collectable(o),
    deliveredLate: isDeliveredLate(o),
  };
}

export function toOrderSummary(o: SalesOrder & { _count?: { items: number } }) {
  return {
    id: o.id,
    companyId: o.companyId,
    orderNo: o.orderNo,
    invoiceNo: o.invoiceNo,
    invoicedAt: o.invoicedAt?.toISOString() ?? null,
    // The invoice's business date (P9), stored with invoicedAt: what the invoice, the sales register and Tally show
    invoiceDate: fromDbDate(o.invoiceDate),
    channel: o.channel,
    channelReason: o.channelReason,
    seriesPrefix: o.seriesPrefix,
    sisterCompany: o.sisterCompany,
    customerId: o.customerId,
    customerName: o.customerName,
    customerType: o.customerType,
    status: o.status,
    priority: o.priority,
    paymentMode: o.paymentMode,
    deliveryRequired: o.deliveryRequired,
    wantedBy: fromDbDate(o.wantedBy),
    discountAmount: toNumber(o.discountAmount),
    grandTotal: toNumber(o.grandTotal),
    amountReceived: toNumber(o.amountReceived),
    creditAmount: toNumber(o.creditAmount),
    priceHoldReasons: o.priceHoldReasons,
    creditStatus: o.creditStatus,
    creditReasons: o.creditReasons ?? [],
    creditRequestNote: o.creditRequestNote,
    // Passed under the supervisor's allowance (not an override): the allowance, and the credit it covers up to
    creditAllowanceId: o.creditAllowanceId,
    creditAllowanceAmount: toNumber(o.creditAllowanceAmount),
    discrepancyNote: o.discrepancyNote,
    discrepancyReasons: o.discrepancyReasons,
    recheckReason: o.recheckReason,
    deliveryTripId: o.deliveryTripId,
    tripNumber: o.tripNumber,
    vehicleReg: o.vehicleReg,
    // The godown person who last verified or flagged the pick, the driver of the trip the order is on, and the driver who
    // delivered it (GET /orders adds their names)
    inventoryCheckerId: o.inventoryCheckerId,
    tripDriverId: o.tripDriverId,
    deliveredByDriverId: o.deliveredByDriverId,
    deliveredAt: o.deliveredAt?.toISOString() ?? null,
    itemCount: o._count?.items,
    billingAgentId: o.billingAgentId,
    // Who is responsible at the billing stages: the handover moves this, never the clerk who raised it
    billingOwnerId: o.billingOwnerId ?? o.billingAgentId,
    // D2-40: CHOICE_ERP made in the app, TALLY typed in Tally and brought in (the "From Tally" badge)
    origin: o.origin,
    ...derivedFields(o),
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

/**
 * The claim key, which is the tag's identity (order_claims.id, v_order_claims.claim_key): the line's id for a line tag,
 * "order:<orderId>" for a whole-sale tag. One tag per line and one per sale, by the key itself.
 */
export const claimKey = (orderId: string, orderItemId: string | null) => orderItemId ?? `order:${orderId}`;

/** A claim tag as the order view carries it (S3-BUILD-CONTRACT.md 7.3). No cost. */
export function toClaimView(c: OrderClaim) {
  return {
    brandId: c.brandId,
    brand: c.brand,
    supplierId: c.supplierId,
    supplierName: c.supplierName,
    expectedAmount: toNumber(c.expectedAmount),
    note: c.note,
    by: c.taggedBy,
    at: c.taggedAt.toISOString(),
  };
}

export type ClaimView = ReturnType<typeof toClaimView>;

/**
 * An invoiced sale: invoiced (invoicedAt, the state; 0.2.0 piece 13) on a business date, released on a trip or completed at the
 * counter (releasedAt), and not cancelled. An invoice minted early (POST /orders/:id/mint-invoice) is not a sale until it is released.
 */
export function isInvoicedSale(o: Pick<SalesOrder, 'invoicedAt' | 'invoiceDate' | 'releasedAt' | 'status'>): boolean {
  return !!o.invoicedAt && !!o.invoiceDate && !!o.releasedAt && o.status !== OrderStatus.CANCELLED;
}

/** The order as GET /orders/:id gives it. claims: the order's claim tags (A10), a whole-sale tag on the order, a line's on the line. */
export function toOrderView(o: OrderWithItems, claims: OrderClaim[] = []) {
  const claimOf = (orderItemId: string | null) => {
    const c = claims.find((x) => x.orderItemId === orderItemId);
    return c ? toClaimView(c) : null;
  };
  return {
    id: o.id,
    companyId: o.companyId,
    orderNo: o.orderNo,
    invoiceNo: o.invoiceNo,
    channel: o.channel,
    channelReason: o.channelReason,
    seriesPrefix: o.seriesPrefix,
    sisterCompany: o.sisterCompany,
    customerId: o.customerId,
    customerName: o.customerName,
    customerType: o.customerType,
    customerGstin: o.customerGstin,
    billingAgentId: o.billingAgentId,
    // Who is responsible at the billing stages: the handover moves this, never the clerk who raised it
    billingOwnerId: o.billingOwnerId ?? o.billingAgentId,
    inventoryCheckerId: o.inventoryCheckerId,
    priceLevel: o.priceLevel,
    status: o.status,
    priority: o.priority,
    wantedBy: fromDbDate(o.wantedBy),
    deliveryRequired: o.deliveryRequired,
    deliveryTripId: o.deliveryTripId,
    tripNumber: o.tripNumber,
    vehicleReg: o.vehicleReg,
    tripStopPriority: o.tripStopPriority,
    tripDriverId: o.tripDriverId,
    placeOfSupply: o.placeOfSupply,
    placeOfSupplyLabel: placeOfSupplyLabel(o.placeOfSupply),
    isInterState: o.isInterState,
    // Where the goods go when not the customer's address (0.2.0 D2-52), null without one; third party delivery keeps the place of
    // supply on the customer's state
    shipTo: o.shipToName
      ? {
          name: o.shipToName,
          address: o.shipToAddress,
          city: o.shipToCity,
          pincode: o.shipToPincode,
          stateCode: o.shipToStateCode,
          stateLabel: o.shipToStateCode ? placeOfSupplyLabel(o.shipToStateCode) : null,
          gstin: o.shipToGstin,
        }
      : null,
    thirdPartyDelivery: o.thirdPartyDelivery,
    subtotal: toNumber(o.subtotal),
    cgstAmount: toNumber(o.cgstAmount),
    sgstAmount: toNumber(o.sgstAmount),
    igstAmount: toNumber(o.igstAmount),
    extraCharges: toNumber(o.extraCharges),
    // Freight's GST at 18%, SAC 9965 (0.2.0 D2-52): inside grandTotal, never in the goods' cgst, sgst and igst above
    ...freightGstView(o.extraCharges, o.isInterState),
    discountAmount: toNumber(o.discountAmount),
    discountReason: o.discountReason,
    discountNote: o.discountNote,
    roundOff: toNumber(o.roundOff),
    grandTotal: toNumber(o.grandTotal),
    priceHoldReasons: o.priceHoldReasons,
    priceApproval: o.priceApproval,
    // The customer's minimum shelf life the order was submitted with (A7); 0: none
    minShelfLifeDays: o.minShelfLifeDays,
    paymentMode: o.paymentMode,
    paymentReference: o.paymentReference,
    amountReceived: toNumber(o.amountReceived),
    creditAmount: toNumber(o.creditAmount),
    creditStatus: o.creditStatus,
    creditReasons: o.creditReasons ?? [],
    creditRequestNote: o.creditRequestNote,
    creditOverrideApproved: o.creditOverrideApproved,
    creditOverrideBy: o.creditOverrideBy,
    creditOverrideNote: o.creditOverrideNote,
    creditApprovedAmount: o.creditApprovedAmount === null ? null : toNumber(o.creditApprovedAmount),
    // Passed under the supervisor's allowance (not an override): the allowance, and the credit it covers up to
    creditAllowanceId: o.creditAllowanceId,
    creditAllowanceAmount: toNumber(o.creditAllowanceAmount),
    receiptNo: o.receiptNo,
    invoicedAt: o.invoicedAt?.toISOString() ?? null,
    // The invoice's business date (P9), stored with invoicedAt: what the invoice, the sales register and Tally show
    invoiceDate: fromDbDate(o.invoiceDate),
    dueDate: fromDbDate(o.dueDate),
    discrepancyNote: o.discrepancyNote,
    discrepancyFlaggedAt: o.discrepancyFlaggedAt?.toISOString() ?? null,
    discrepancyReasons: o.discrepancyReasons,
    recheckReason: o.recheckReason,
    recheckRequestedBy: o.recheckRequestedBy,
    recheckRequestedAt: o.recheckRequestedAt?.toISOString() ?? null,
    deliveredAt: o.deliveredAt?.toISOString() ?? null,
    podReceiverName: o.podReceiverName,
    podPhotoUrl: o.podPhotoUrl,
    podNotes: o.podNotes,
    podGeo: o.podGeo,
    deliveredByDriverId: o.deliveredByDriverId,
    cancelReason: o.cancelReason,
    cancelledAt: o.cancelledAt?.toISOString() ?? null,
    einvoice: o.einvoice,
    ewayBill: o.ewayBill,
    // D2-40: CHOICE_ERP made in the app, TALLY typed in Tally and brought in (the "From Tally" badge)
    origin: o.origin,
    // The demo's tallyOrigin: set only on a sale brought in from Tally (origin TALLY), with its voucher, when and who
    tallyOrigin:
      o.origin !== RecordOrigin.TALLY
        ? null
        : { masterId: o.tallyMasterId, voucherNo: o.tallyVoucherNo, broughtInAt: o.tallyBroughtInAt?.toISOString() ?? null, broughtInBy: o.tallyBroughtInBy },
    // The claim tag on the whole sale (A10), else null; each line carries its own
    claim: claimOf(null),
    ...derivedFields(o),
    items: o.items.map((i) => ({ ...toItemView(i), claim: claimOf(i.id) })),
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

/**
 * Payload line list for lifecycle events consumed by inventory-godown-service. chosenBatchId (A7): the batch chosen for the
 * line, or null for earliest expiry.
 */
export function eventItems(items: OrderItem[]) {
  return items.map((i) => ({
    orderItemId: i.id,
    itemId: i.itemId,
    godownId: i.godownId,
    qty: qty(i.requestedQty),
    chosenBatchId: i.chosenBatchId,
  }));
}

/**
 * What inventory-godown-service needs to reserve stock and write the picking card: placed, price_hold and credit_hold
 * all carry it. Never a cost. A7: the customer's minimum shelf life (read at submit), and per line the chosen batch and whether
 * the supervisor approved it although it is short (priceApproval.shortShelf), so allocation may take it.
 */
export function reservationFields(o: OrderWithItems) {
  const approval = o.priceApproval as Pick<PriceApproval, 'shortShelf'> | null;
  return {
    orderId: o.id,
    orderNo: o.orderNo,
    customerId: o.customerId,
    customerName: o.customerName,
    priority: o.priority,
    deliveryRequired: o.deliveryRequired,
    wantedBy: o.wantedBy ? fromDbDate(o.wantedBy) : null,
    billingAgentId: o.billingAgentId,
    // Who is responsible at the billing stages: the handover moves this, never the clerk who raised it
    billingOwnerId: o.billingOwnerId ?? o.billingAgentId,
    minShelfLifeDays: o.minShelfLifeDays,
    items: eventItems(o.items).map((line) => ({ ...line, shortShelfApproved: shortShelfApproved(approval, line.orderItemId, line.chosenBatchId) })),
  };
}

const NOTE_ACTION = /^([A-Z][A-Z_]+): (.*)$/s;

/** A note may open with its action ("PRICE_APPROVED: ..."); otherwise the action is the status the order moved to. */
export function auditAction(log: Pick<OrderAuditLog, 'note' | 'fromStatus' | 'toStatus'>) {
  const note = log.note ?? '';
  const named = NOTE_ACTION.exec(note);
  return {
    action: named ? named[1] : log.fromStatus === log.toStatus ? 'ORDER_UPDATED' : log.toStatus,
    detail: named ? named[2] : note,
  };
}

/**
 * An audit entry for the desk's recent activity, in the demo's shape.
 */
export function toRecentActivity(
  log: OrderAuditLog & { order: { orderNo: string } },
  actorName: string | null,
) {
  return {
    id: log.id,
    at: log.timestamp.toISOString(),
    userId: log.actorId,
    user: actorName ? { id: log.actorId, fullName: actorName } : null,
    orderId: log.orderId,
    orderNo: log.order.orderNo,
    ...auditAction(log),
    fromStatus: log.fromStatus,
    toStatus: log.toStatus,
  };
}

import { OrderAuditLog, OrderItem, OrderStatus, Prisma, SalesOrder } from '@prisma/client';
import { EDITABLE_STATUSES } from '../../common/constants/business.constants';
import { toNumber } from '../../common/utils/money.util';
import { businessDate, formatDbDate } from '../../common/utils/date.util';
import { placeOfSupplyLabel } from '../../common/utils/gst-states.util';

export type OrderWithItems = SalesOrder & { items: OrderItem[] };

const qty = (v: Prisma.Decimal | null) => (v === null ? null : Number(v.toFixed(3)));

// Past these a trip has been released: the truck is no longer loading this order
const OFF_THE_BAY: OrderStatus[] = ['ASSIGNED_TO_VEHICLE', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RETURNED_TO_DEPOT', 'COMPLETED_COUNTER', 'CANCELLED'];

/** Billing can still edit, revoke or ask for a recheck: nothing is invoiced yet. An invoiced order is never editable. */
export const isEditable = (o: Pick<SalesOrder, 'status' | 'invoiceNo'>) => EDITABLE_STATUSES.includes(o.status) && !o.invoiceNo;

/** An order returned to the depot, already invoiced, on a truck being loaded again. */
export const isReloading = (o: Pick<SalesOrder, 'status' | 'invoiceNo' | 'releasedAt'>) =>
  !!o.invoiceNo && !!o.releasedAt && (o.status === OrderStatus.LOADING || o.status === OrderStatus.LOAD_CHECKED);

/** What the driver still has to collect: zero for credit sales and once paid. */
export function collectable(o: Pick<SalesOrder, 'deliveryRequired' | 'paymentMode' | 'grandTotal' | 'amountReceived'>): number {
  if (!o.deliveryRequired || o.paymentMode === 'CREDIT') return 0;
  const due = o.grandTotal.minus(o.amountReceived);
  return due.gt(0) ? toNumber(due) : 0;
}

/**
 * Delivered on a later business day (IST) than the wanted-by date; null until delivered. No wanted-by date is never late,
 * as the dashboard's on-time figure counts it. GET /orders?late= applies the same rule in the database (order-list-filters.ts).
 */
export function isDeliveredLate(o: Pick<SalesOrder, 'deliveredAt' | 'wantedBy'>): boolean | null {
  if (!o.deliveredAt) return null;
  const wantedBy = formatDbDate(o.wantedBy);
  return wantedBy !== null && businessDate(o.deliveredAt) > wantedBy;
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
    unitPrice: toNumber(i.unitPrice),
    listPrice: i.listPrice === null ? null : toNumber(i.listPrice),
    priceSource: i.priceSource,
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
    loaded: i.loaded,
  };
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
    channel: o.channel,
    channelReason: o.channelReason,
    seriesPrefix: o.seriesPrefix,
    sisterCompany: o.sisterCompany,
    customerId: o.customerId,
    customerName: o.customerName,
    status: o.status,
    priority: o.priority,
    paymentMode: o.paymentMode,
    deliveryRequired: o.deliveryRequired,
    wantedBy: formatDbDate(o.wantedBy),
    discountAmount: toNumber(o.discountAmount),
    grandTotal: toNumber(o.grandTotal),
    amountReceived: toNumber(o.amountReceived),
    creditAmount: toNumber(o.creditAmount),
    priceHoldReasons: o.priceHoldReasons,
    creditStatus: o.creditStatus,
    creditReasons: o.creditReasons ?? [],
    creditRequestNote: o.creditRequestNote,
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
    ...derivedFields(o),
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

export function toOrderView(o: OrderWithItems) {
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
    customerGstin: o.customerGstin,
    billingAgentId: o.billingAgentId,
    // Who is responsible at the billing stages: the handover moves this, never the clerk who raised it
    billingOwnerId: o.billingOwnerId ?? o.billingAgentId,
    inventoryCheckerId: o.inventoryCheckerId,
    priceLevel: o.priceLevel,
    status: o.status,
    priority: o.priority,
    wantedBy: formatDbDate(o.wantedBy),
    deliveryRequired: o.deliveryRequired,
    deliveryTripId: o.deliveryTripId,
    tripNumber: o.tripNumber,
    vehicleReg: o.vehicleReg,
    tripStopPriority: o.tripStopPriority,
    tripDriverId: o.tripDriverId,
    placeOfSupply: o.placeOfSupply,
    placeOfSupplyLabel: placeOfSupplyLabel(o.placeOfSupply),
    isInterState: o.isInterState,
    subtotal: toNumber(o.subtotal),
    cgstAmount: toNumber(o.cgstAmount),
    sgstAmount: toNumber(o.sgstAmount),
    igstAmount: toNumber(o.igstAmount),
    extraCharges: toNumber(o.extraCharges),
    discountAmount: toNumber(o.discountAmount),
    discountReason: o.discountReason,
    discountNote: o.discountNote,
    roundOff: toNumber(o.roundOff),
    grandTotal: toNumber(o.grandTotal),
    priceHoldReasons: o.priceHoldReasons,
    priceApproval: o.priceApproval,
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
    receiptNo: o.receiptNo,
    invoicedAt: o.invoicedAt?.toISOString() ?? null,
    dueDate: formatDbDate(o.dueDate),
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
    deliveredByDriverId: o.deliveredByDriverId,
    cancelReason: o.cancelReason,
    cancelledAt: o.cancelledAt?.toISOString() ?? null,
    einvoice: o.einvoice,
    ewayBill: o.ewayBill,
    // The demo's tallyOrigin: set only on a sale brought in from Tally
    tallyOrigin:
      o.tallyMasterId == null
        ? null
        : { masterId: o.tallyMasterId, voucherNo: o.tallyVoucherNo, broughtInAt: o.tallyBroughtInAt?.toISOString() ?? null, broughtInBy: o.tallyBroughtInBy },
    ...derivedFields(o),
    items: o.items.map(toItemView),
    createdAt: o.createdAt.toISOString(),
    updatedAt: o.updatedAt.toISOString(),
  };
}

/**
 * Payload line list for lifecycle events consumed by inventory-godown-service.
 */
export function eventItems(items: OrderItem[]) {
  return items.map((i) => ({
    orderItemId: i.id,
    itemId: i.itemId,
    godownId: i.godownId,
    qty: qty(i.requestedQty),
  }));
}

/**
 * What inventory-godown-service needs to reserve stock and write the picking card: placed, price_hold and credit_hold
 * all carry it. Never a cost.
 */
export function reservationFields(o: OrderWithItems) {
  return {
    orderId: o.id,
    orderNo: o.orderNo,
    customerId: o.customerId,
    customerName: o.customerName,
    priority: o.priority,
    deliveryRequired: o.deliveryRequired,
    wantedBy: o.wantedBy ? formatDbDate(o.wantedBy) : null,
    billingAgentId: o.billingAgentId,
    // Who is responsible at the billing stages: the handover moves this, never the clerk who raised it
    billingOwnerId: o.billingOwnerId ?? o.billingAgentId,
    items: eventItems(o.items),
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

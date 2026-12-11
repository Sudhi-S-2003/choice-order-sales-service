import { Injectable, ConflictException } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import {
  DOCUMENT_SERIES,
  ERROR_CODES,
  KAFKA_EVENTS,
  KAFKA_TOPICS,
  ORDER_TRANSITIONS,
} from '../../common/constants/business.constants';
import { businessToday } from '../../common/utils/date.util';
import { invoiceRateLines, PriceApproval } from './price-check';

type Tx = Prisma.TransactionClient;

/** An audit note that opens with its action, in the demo's words: the recent activity and the order trail read it back. */
export const act = (action: string, detail: string) => `${action}: ${detail}`;

export interface Actor {
  id: string;
  role: string;
}

/**
 * Order Lifecycle Manager: guarded state transitions, append-only audit trail,
 * document numbering and lifecycle event publishing.
 */
@Injectable()
export class OrderLifecycleService {
  constructor(private readonly outbox: OutboxService) {}

  canTransition(from: OrderStatus, to: OrderStatus): boolean {
    return ORDER_TRANSITIONS[from].includes(to);
  }

  assertTransition(orderNo: string, from: OrderStatus, to: OrderStatus) {
    if (!this.canTransition(from, to)) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `Order ${orderNo} cannot move from ${from} to ${to}`,
        details: { orderNo, from, to },
      });
    }
  }

  /**
   * Moves an order from `from` to `to` with optimistic concurrency (the row must still be in `from`)
   * and writes the audit entry. When from === to only the data and audit note are written.
   */
  async transition(
    tx: Tx,
    order: { id: string; orderNo: string; status: OrderStatus },
    to: OrderStatus,
    actor: Actor,
    note?: string | null,
    data: Prisma.SalesOrderUpdateManyMutationInput = {},
  ) {
    if (order.status !== to) {
      this.assertTransition(order.orderNo, order.status, to);
    }

    const res = await tx.salesOrder.updateMany({
      where: { id: order.id, status: order.status },
      data: { ...data, status: to },
    });
    if (res.count !== 1) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `Order ${order.orderNo} was modified concurrently; reload and retry`,
      });
    }

    // No note: a change the demo does not log (an edit that leaves the order where it was)
    if (note) await this.audit(tx, order.id, order.status, to, actor, note);
  }

  /**
   * Takes the order's row lock at the start of a transaction, while it is still in `order.status`. A path that uses the supervisor's
   * allowance locks the order first, then the allowance, then the allowance's day, the same order as every other path (a cancel
   * moves the order, then gives back to the day), so two of them never wait on each other.
   */
  async lock(tx: Tx, order: { id: string; orderNo: string; status: OrderStatus }) {
    const res = await tx.salesOrder.updateMany({ where: { id: order.id, status: order.status }, data: { updatedAt: new Date() } });
    if (res.count !== 1) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_INVALID_STATE,
        message: `Order ${order.orderNo} was modified concurrently; reload and retry`,
      });
    }
  }

  /**
   * One trail entry, and with a SUBMITTED or VERIFIED one the order's own stamp of it (analytics' stage times): the first submission is
   * kept, and the last verification, since a recheck makes the earlier one void.
   */
  async audit(tx: Tx, orderId: string, from: OrderStatus, to: OrderStatus, actor: Actor, note?: string | null) {
    const entry = await tx.orderAuditLog.create({
      data: {
        orderId,
        fromStatus: from,
        toStatus: to,
        actorId: actor.id,
        actorRole: actor.role,
        note: note ?? null,
      },
    });
    if (note?.startsWith(act('SUBMITTED', ''))) await tx.salesOrder.updateMany({ where: { id: orderId, submittedAt: null }, data: { submittedAt: entry.timestamp } });
    if (note?.startsWith(act('VERIFIED', ''))) await tx.salesOrder.updateMany({ where: { id: orderId }, data: { verifiedAt: entry.timestamp } });
    return entry;
  }

  /**
   * ORD-2026-0001 (calendar-year series; each company's book keeps its own counter).
   */
  async nextOrderNo(tx: Tx, companyId: string): Promise<string> {
    // The calendar year of today's business date
    const year = businessToday().slice(0, 4);
    const value = await this.nextValue(tx, `${DOCUMENT_SERIES.ORDER}:${companyId}:${year}`);
    return `${DOCUMENT_SERIES.ORDER}-${year}-${String(value).padStart(4, '0')}`;
  }

  private async nextValue(tx: Tx, key: string): Promise<number> {
    const seq = await tx.documentSequence.upsert({
      where: { key },
      create: { key, lastValue: 1 },
      update: { lastValue: { increment: 1 } },
    });
    return seq.lastValue;
  }

  /**
   * choice.order.invoice_rate_overridden (release 0.1.0 A9), in the invoicing transaction (the first trip release, or the counter
   * completion), never at submit: the lines billed off their price-list or customer rate, for inventory's rate-change log. Nothing
   * when every line is at its rate. Keyed rate:<orderId>; the order is invoiced once, so it is sent once. No cost.
   */
  async publishInvoiceRates(
    tx: Tx,
    order: { id: string; orderNo: string; companyId: string; customerId: string; customerName: string; priceApproval: Prisma.JsonValue | null; items: Parameters<typeof invoiceRateLines>[0] },
    // The number is null while Tally has not given it (0.2.0 step 4-2): inventory's rate log names the order then
    invoice: { invoiceNo: string | null; invoiceDate: string },
    by: string,
  ): Promise<boolean> {
    const lines = invoiceRateLines(order.items, order.priceApproval as PriceApproval | null);
    if (lines.length === 0) return false;
    await this.publish(tx, KAFKA_EVENTS.ORDER_INVOICE_RATE_OVERRIDDEN, `rate:${order.id}`, {
      companyId: order.companyId,
      orderId: order.id,
      orderNo: order.orderNo,
      invoiceNo: invoice.invoiceNo,
      invoiceDate: invoice.invoiceDate,
      customerId: order.customerId,
      customerName: order.customerName,
      lines,
      by,
    });
    return true;
  }

  async publish(tx: Tx, eventType: string, key: string, payload: Record<string, unknown>) {
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.ORDER_LIFECYCLE,
      key,
      headers: { eventType },
      value: { eventType, ...payload, timestamp: new Date().toISOString() },
    });
  }
}

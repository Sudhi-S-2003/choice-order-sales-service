import { Injectable, ConflictException } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { OutboxService } from '../../infrastructure/messaging/outbox.service';
import {
  DOCUMENT_SERIES,
  ERROR_CODES,
  KAFKA_TOPICS,
  ORDER_TRANSITIONS,
} from '../../common/constants/business.constants';
import { calendarYear } from '../../common/utils/date.util';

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

  audit(tx: Tx, orderId: string, from: OrderStatus, to: OrderStatus, actor: Actor, note?: string | null) {
    return tx.orderAuditLog.create({
      data: {
        orderId,
        fromStatus: from,
        toStatus: to,
        actorId: actor.id,
        actorRole: actor.role,
        note: note ?? null,
      },
    });
  }

  /**
   * ORD-2026-0001 (calendar-year series; each company's book keeps its own counter).
   */
  async nextOrderNo(tx: Tx, companyId: string): Promise<string> {
    const year = calendarYear();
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

  async publish(tx: Tx, eventType: string, key: string, payload: Record<string, unknown>) {
    await this.outbox.add(tx, {
      topic: KAFKA_TOPICS.ORDER_LIFECYCLE,
      key,
      headers: { eventType },
      value: { eventType, ...payload, timestamp: new Date().toISOString() },
    });
  }
}

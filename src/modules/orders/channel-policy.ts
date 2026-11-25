import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { SalesChannel } from '@prisma/client';
import { levelInEffect } from '../../common/utils/customer-price.util';
import { CustomerCreditSnapshot } from '../../infrastructure/readers/customer-reader.service';
import { CHANNEL_LABEL, ERROR_CODES } from '../../common/constants/business.constants';

/**
 * Sales channel rules (blueprint services/channels.ts). The channel picks the invoice series and the
 * order's default price level; billing may bill one order on another channel, with a reason.
 */

export interface OrderChannel {
  channel: SalesChannel;
  reason: string | null;
}

// Each company's book has its own customers: another book's customer does not exist here
export function assertCustomerInBook(customer: CustomerCreditSnapshot, companyId: string) {
  if (customer.companyId !== companyId) {
    throw new NotFoundException({
      error: ERROR_CODES.CUSTOMER_NOT_FOUND,
      message: `Customer ${customer.customerId} does not exist in ${companyId}`,
    });
  }
}

/**
 * A deactivated customer (M3, release 0.1.0) takes no new order, no customer change on an order, no counter sale, no order preview
 * and no credit allowance given or changed: 409 CUSTOMER_INACTIVE. Orders already placed for them go on as before (an allowance
 * may still be revoked), so this is checked only where a customer is chosen. `before` says what they are refused in the message.
 */
export function assertCustomerActive(customer: Pick<CustomerCreditSnapshot, 'customerId' | 'name' | 'active'>, before = 'billing them') {
  if (!customer.active) {
    throw new ConflictException({
      error: ERROR_CODES.CUSTOMER_INACTIVE,
      message: `${customer.name} is deactivated: reactivate the customer before ${before}.`,
      details: { customerId: customer.customerId },
    });
  }
}

/**
 * A channel other than the customer's needs a reason of at least 3 characters. The reason is stored
 * only when the order leaves the customer's channel.
 */
export function resolveOrderChannel(
  customer: CustomerCreditSnapshot,
  channel: SalesChannel | undefined,
  reason: string | undefined,
): OrderChannel {
  const fallback = customer.channel as SalesChannel;
  const chosen = channel ?? fallback;
  if (chosen === fallback) return { channel: chosen, reason: null };

  const why = reason?.trim() ?? '';
  if (why.length < 3) {
    throw new BadRequestException({
      error: ERROR_CODES.CHANNEL_REASON,
      message: `Give a reason for billing ${customer.name} as ${CHANNEL_LABEL[chosen]} (their channel is ${CHANNEL_LABEL[fallback]}).`,
      details: { customerId: customer.customerId, channel: chosen, customerChannel: fallback },
    });
  }
  return { channel: chosen, reason: why };
}

/**
 * The price level of an order when none is typed on it (P6e): the customer's own level on every channel, else the channel's
 * (INSTITUTIONAL its own list, RETAIL -> CASH_AND_CARRY, LULU -> the LULU list).
 */
export function channelPriceLevel(customer: Pick<CustomerCreditSnapshot, 'priceLevelCode'>, channel: SalesChannel): string {
  return levelInEffect(customer.priceLevelCode, channel);
}

export function channelAuditNote(customer: CustomerCreditSnapshot, order: OrderChannel, seriesPrefix: string, orderNo: string): string {
  return `ORDER_CHANNEL_SET: ${orderNo}: billed as ${CHANNEL_LABEL[order.channel]} (series ${seriesPrefix}) instead of ${CHANNEL_LABEL[customer.channel as SalesChannel]}: ${order.reason}`;
}

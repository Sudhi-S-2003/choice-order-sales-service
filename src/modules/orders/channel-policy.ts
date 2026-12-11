import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { SalesChannel } from '@prisma/client';
import { levelInEffect } from '../../common/utils/customer-price.util';
import { CustomerCreditSnapshot } from '../../infrastructure/readers/customer-reader.service';
import { CHANNEL_LABEL, ERROR_CODES } from '../../common/constants/business.constants';
import { isGstStateCode } from '../../common/utils/gst-states.util';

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

/** Where the goods go and on whose instruction: the order's Ship to state and its third-party tick (0.2.0 D2-52, D8). */
export interface DeliveryPlace {
  shipToStateCode?: string | null;
  thirdPartyDelivery?: boolean | null;
}

/** A Ship to as billing enters it (ShipToDto), or as the order stores it. */
export interface ShipToInput {
  name: string;
  address: string;
  city: string;
  pincode: string;
  stateCode: string;
  gstin?: string | null;
}

const shipToInvalid = (message: string, details: Record<string, unknown> = {}) =>
  new BadRequestException({ error: ERROR_CODES.SHIP_TO_INVALID, message, details });

/**
 * The place of supply of goods (IGST Act section 10, 0.2.0 D2-48 and D2-52 D8), decided here and nowhere else:
 * - a Ship to with no third-party tick: the Ship to's state, where the movement of the goods ends (section 10(1)(a));
 * - a Ship to with "third party delivery" ticked: goods delivered to another person on the customer's instruction, so the
 *   customer's ledger state (section 10(1)(b));
 * - no Ship to: the customer's ledger state.
 * Never the company's own state in its place: a missing value must not decide intra-state or inter-state. Customer.stateCode is
 * NOT NULL in customer-receivables, so the customer's side only guards against an empty value: 409 CUSTOMER_STATE_MISSING. A
 * third-party tick without a Ship to, or a Ship to state that is no GST state, is 400 SHIP_TO_INVALID. isInterState follows from
 * the answer against the company's state, at every call site.
 */
export function placeOfSupplyOf(customer: Pick<CustomerCreditSnapshot, 'customerId' | 'name' | 'stateCode'>, delivery: DeliveryPlace = {}): string {
  const shipTo = delivery.shipToStateCode?.trim() || null;
  if (delivery.thirdPartyDelivery && !shipTo) {
    throw shipToInvalid('Third party delivery needs a Ship to: enter where the goods go, or clear the tick.');
  }
  if (shipTo && !delivery.thirdPartyDelivery) {
    if (!isGstStateCode(shipTo)) throw shipToInvalid(`${shipTo} is not a GST state code: choose the Ship to's state.`, { stateCode: shipTo });
    return shipTo;
  }
  const stateCode = customer.stateCode?.trim();
  if (!stateCode) {
    throw new ConflictException({
      error: ERROR_CODES.CUSTOMER_STATE_MISSING,
      message: `${customer.name} has no state on the customer master, so the place of supply is not known. Set the customer's state first.`,
      details: { customerId: customer.customerId },
    });
  }
  return stateCode;
}

/** The order columns of a Ship to: all null without one. */
export interface ShipToData {
  shipToName: string | null;
  shipToAddress: string | null;
  shipToCity: string | null;
  shipToPincode: string | null;
  shipToStateCode: string | null;
  shipToGstin: string | null;
  thirdPartyDelivery: boolean;
}

export const NO_SHIP_TO: ShipToData = {
  shipToName: null,
  shipToAddress: null,
  shipToCity: null,
  shipToPincode: null,
  shipToStateCode: null,
  shipToGstin: null,
  thirdPartyDelivery: false,
};

/**
 * A Ship to as the order stores it, checked: a consignee's GSTIN must be of the Ship to's state (its first two digits), and the
 * third-party tick needs a Ship to (400 SHIP_TO_INVALID). The DTO has already checked each field's shape.
 */
export function shipToData(shipTo: ShipToInput | null | undefined, thirdPartyDelivery: boolean | null | undefined): ShipToData {
  if (!shipTo) {
    if (thirdPartyDelivery) throw shipToInvalid('Third party delivery needs a Ship to: enter where the goods go, or clear the tick.');
    return NO_SHIP_TO;
  }
  const gstin = shipTo.gstin?.trim().toUpperCase() || null;
  const stateCode = shipTo.stateCode.trim();
  if (!isGstStateCode(stateCode)) throw shipToInvalid(`${stateCode} is not a GST state code: choose the Ship to's state.`, { stateCode });
  if (gstin && gstin.slice(0, 2) !== stateCode) {
    throw shipToInvalid(`The Ship to's GSTIN ${gstin} is of state ${gstin.slice(0, 2)}, not ${stateCode}: check the GSTIN or the state.`, { gstin, stateCode });
  }
  return {
    shipToName: shipTo.name.trim(),
    shipToAddress: shipTo.address.trim(),
    shipToCity: shipTo.city.trim(),
    shipToPincode: shipTo.pincode.trim(),
    shipToStateCode: stateCode,
    shipToGstin: gstin,
    thirdPartyDelivery: !!thirdPartyDelivery,
  };
}

/** The place of supply's inputs from the stored or new Ship to columns. */
export const deliveryOf = (d: Pick<ShipToData, 'shipToStateCode' | 'thirdPartyDelivery'>): DeliveryPlace => ({
  shipToStateCode: d.shipToStateCode,
  thirdPartyDelivery: d.thirdPartyDelivery,
});

/** One line for the audit trail: the Ship to as it now stands. */
export function shipToNote(d: ShipToData): string {
  if (!d.shipToName) return 'Ship to cleared (the customer\'s address)';
  return `Ship to ${d.shipToName}, ${d.shipToCity} ${d.shipToPincode} (state ${d.shipToStateCode})${d.thirdPartyDelivery ? ', third party delivery' : ''}`;
}

/** Whether two Ship tos differ in anything stored. */
export const shipToChanged = (a: ShipToData, b: ShipToData): boolean =>
  (Object.keys(NO_SHIP_TO) as (keyof ShipToData)[]).some((k) => a[k] !== b[k]);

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

/** The Ship to an order stores now. */
export const storedShipTo = (o: ShipToData): ShipToData => ({
  shipToName: o.shipToName,
  shipToAddress: o.shipToAddress,
  shipToCity: o.shipToCity,
  shipToPincode: o.shipToPincode,
  shipToStateCode: o.shipToStateCode,
  shipToGstin: o.shipToGstin,
  thirdPartyDelivery: o.thirdPartyDelivery,
});

/** The stored Ship to as an input again (an edit that changes only the third-party tick), or null without one. */
export function shipToInputOf(d: ShipToData): ShipToInput | null {
  if (!d.shipToName || !d.shipToAddress || !d.shipToCity || !d.shipToPincode || !d.shipToStateCode) return null;
  return { name: d.shipToName, address: d.shipToAddress, city: d.shipToCity, pincode: d.shipToPincode, stateCode: d.shipToStateCode, gstin: d.shipToGstin };
}

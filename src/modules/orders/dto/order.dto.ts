import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsBoolean,
  IsDefined,
  IsEnum,
  IsIn,
  IsNumber,
  IsInt,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  Matches,
  Max,
  Min,
  MaxLength,
  ValidateBy,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { CreditStatus, DiscountReason, DiscrepancyReason, OrderPriority, OrderStatus, OverrideStatus, RateReason, SalesChannel } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, CsvIn, Cursor, FilterId, SAFE_ID, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { CUSTOMER_TYPES, PAYMENT_MODES } from '../../../common/constants/business.constants';
import { isGstStateCode } from '../../../common/utils/gst-states.util';
import { isValidGstin } from '../../../common/utils/gstin.util';

/** The code of a price level (inventory's price_levels); whether the book has it is the service's 404 (P6e). */
const LEVEL_CODE = /^[A-Z][A-Z0-9_]{1,29}$/;

export const MAX_ORDER_LINES = 200;
export const TENDER_MODES = ['CASH', 'UPI', 'CARD', 'BANK', 'CHEQUE'];
// What an order's payment mode can read once settled
export const SETTLED_PAYMENT_MODES = [...TENDER_MODES, 'CREDIT', 'SPLIT'];
// What sales_orders.discountAmount can hold
export const MAX_DISCOUNT = 9_999_999_999.99;
/** The most a line's rate may be: inventory's and receivables' prices stop there too. */
export const MAX_RATE = 99_999_999.99;

export class OrderLineDto {
  // Existing order line this row edits (untouched lines keep their pick and load checks)
  @IsOptional()
  @IsString()
  lineId?: string;

  @IsString()
  @IsNotEmpty()
  itemId: string;

  @IsString()
  @IsNotEmpty()
  godownId: string; // CTL: gdn-chk (Main, Chackai) | gdn-wm (World Market); FS: gdn-ptt (Main, Pettah)

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999999)
  quantity: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(MAX_RATE)
  unitPrice: number;

  // Needed at submit when the rate differs from the price that applies
  @IsOptional()
  @IsEnum(RateReason)
  rateReason?: RateReason | null;

  // At least 3 characters when rateReason is OTHER
  @IsOptional()
  @IsString()
  @MaxLength(500)
  rateNote?: string | null;

  // The batch chosen for the line (release 0.1.0 A7), from the godown's batch list: taken first, then topped up from the
  // next-earliest. Absent or null: earliest expiry first
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'chosenBatchId contains invalid characters' })
  chosenBatchId?: string | null;

  // Why a chosen batch with fewer days left than the customer's minimum is sold anyway: at least 3 characters at submit. The
  // order then waits for the supervisor's approval
  @IsOptional()
  @IsString()
  @MaxLength(500)
  shelfNote?: string | null;
}

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * A Ship to (0.2.0 D2-52, D8): where the goods go, when it is not the customer's ledger address. With "third party delivery"
 * (thirdPartyDelivery on the order) the place of supply stays the customer's state (IGST Act section 10(1)(b)); without it the
 * Ship to's state is the place of supply. The service checks the GSTIN's state against stateCode (400 SHIP_TO_INVALID).
 */
export class ShipToDto {
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name: string;

  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  address: string;

  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  city: string;

  @Transform(trimmed)
  @Matches(/^[1-9][0-9]{5}$/, { message: 'pincode is the 6-digit Indian pincode' })
  pincode: string;

  @Transform(trimmed)
  @ValidateBy({
    name: 'isGstStateCode',
    validator: {
      validate: (value) => typeof value === 'string' && isGstStateCode(value),
      defaultMessage: () => 'stateCode must be a GST state code (two digits, for example 32)',
    },
  })
  stateCode: string;

  // The consignee's GSTIN, when it has one
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() || null : value))
  @ValidateBy({
    name: 'isGstin',
    validator: {
      validate: (value) => value === null || value === undefined || (typeof value === 'string' && isValidGstin(value)),
      defaultMessage: () => 'gstin must be a valid 15-character GSTIN, with the right check digit',
    },
  })
  gstin?: string | null;
}

export class CreateOrderDto {
  // Re-saving an existing DRAFT routes through the adjust workflow
  @IsOptional()
  @IsString()
  orderId?: string;

  @IsString()
  @IsNotEmpty()
  customerId: string;

  // Absent: the customer's own price level, else its channel's (RETAIL -> CASH_AND_CARRY, LULU -> LULU)
  @IsOptional()
  @Matches(LEVEL_CODE, { message: "priceLevel is a price level's code" })
  priceLevel?: string;

  // Absent: the customer's channel. Another channel needs channelReason (>= 3 chars)
  @IsOptional()
  @IsEnum(SalesChannel)
  channel?: SalesChannel;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  channelReason?: string;

  @IsBoolean()
  deliveryRequired: boolean;

  @IsIn(PAYMENT_MODES)
  paymentMode: string;

  @IsOptional()
  @IsEnum(OrderPriority)
  priority: OrderPriority = OrderPriority.STANDARD;

  @BusinessDate()
  wantedBy?: string;

  // Billing's reason, shown to the supervisor if the order lands on credit hold
  @IsOptional()
  @IsString()
  creditRequestNote?: string;

  @IsBoolean()
  submitToInventory: boolean;

  // One invoice discount after tax. Above zero it needs discountReason at submit
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_DISCOUNT)
  discountAmount?: number;

  @IsOptional()
  @IsEnum(DiscountReason)
  discountReason?: DiscountReason | null;

  // At least 3 characters when discountReason is OTHER
  @IsOptional()
  @IsString()
  @MaxLength(500)
  discountNote?: string | null;

  // Ship to (0.2.0 D2-52): absent or null, the customer's ledger address. The whole form: a draft saved again without it has none
  @IsOptional()
  @ValidateNested()
  @Type(() => ShipToDto)
  shipTo?: ShipToDto | null;

  // Goods sent to another person on the customer's instruction: the place of supply stays the customer's state. Needs a Ship to
  @IsOptional()
  @IsBoolean()
  thirdPartyDelivery?: boolean;

  // The document this order comes from: a repeat returns the order already created
  @FilterId()
  sourceDocumentId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => OrderLineDto)
  items: OrderLineDto[];
}

export class AdjustOrderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => OrderLineDto)
  adjustedItems: OrderLineDto[];

  // Drafts only; a submitted order is always re-routed to the godown
  @IsBoolean()
  resubmitToInventory: boolean;

  @IsOptional()
  @Matches(LEVEL_CODE, { message: "priceLevel is a price level's code" })
  priceLevel?: string;

  @IsOptional()
  @IsString()
  creditRequestNote?: string;

  // Ship to (0.2.0 D2-52), before invoicing: absent, it stays as it is; null clears it; an object replaces it. A change of state may
  // change the place of supply, and the order is priced again on it (CGST and SGST, or IGST)
  @IsOptional()
  @ValidateNested()
  @Type(() => ShipToDto)
  shipTo?: ShipToDto | null;

  // Absent: as it is (false when the Ship to is cleared). Needs a Ship to
  @IsOptional()
  @IsBoolean()
  thirdPartyDelivery?: boolean;

  // Absent: the discount, its reason and its note stay as they are
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_DISCOUNT)
  discountAmount?: number;

  @IsOptional()
  @IsEnum(DiscountReason)
  discountReason?: DiscountReason | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  discountNote?: string | null;
}

// POST /orders/:id/lines/:lineId/use-picked-batch (A7, D-B6): the line takes the batch the godown picked. A batch with fewer days
// left than the customer's minimum needs the reason, and goes to the supervisor's price approval
export class UsePickedBatchDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  shelfNote?: string;
}

/**
 * A claim tag on an invoiced sale, or one of its lines (release 0.1.0 A10): POST /orders/:id/claim and
 * POST /orders/:id/lines/:lineId/claim. A second POST replaces the tag. The brand is one of the item master's active brands (its
 * id), the supplier any active one of procurement's directory; their names are read from there.
 */
export class ClaimTagDto {
  @IsOptional()
  @IsString()
  @Matches(SAFE_ID)
  @MaxLength(64)
  brandId?: string;

  @IsOptional()
  @IsString()
  @Matches(SAFE_ID)
  @MaxLength(64)
  supplierId?: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  expectedAmount: number;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class TenderComponentDto {
  @IsIn(TENDER_MODES)
  mode: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(9999999999)
  amount: number;

  @IsOptional()
  @IsString()
  reference?: string;
}

export class CounterPaymentDto {
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => TenderComponentDto)
  components: TenderComponentDto[];

  // Invoice Total = Cash + UPI + Card + Bank + Cheque + Credit
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  creditAmount: number = 0;

  // Notes handed over by the customer; anything above the CASH component is change
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  cashTendered?: number;
}

export class CounterOrderDto {
  // The saved draft this sale is made from: it becomes the sale and keeps its order number and links. Needs order:update too
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'orderId contains invalid characters' })
  orderId?: string;

  @IsString()
  @IsNotEmpty()
  customerId: string;

  // Absent: the customer's own price level, else its channel's (RETAIL -> CASH_AND_CARRY, LULU -> LULU)
  @IsOptional()
  @Matches(LEVEL_CODE, { message: "priceLevel is a price level's code" })
  priceLevel?: string;

  // Absent: the customer's channel. Another channel needs channelReason (>= 3 chars)
  @IsOptional()
  @IsEnum(SalesChannel)
  channel?: SalesChannel;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  channelReason?: string;

  @IsOptional()
  @IsBoolean()
  deliveryRequired?: boolean;

  @IsIn(PAYMENT_MODES)
  paymentMode: string;

  @IsOptional()
  @IsEnum(OrderPriority)
  priority: OrderPriority = OrderPriority.STANDARD;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_DISCOUNT)
  discountAmount?: number;

  @IsOptional()
  @IsEnum(DiscountReason)
  discountReason?: DiscountReason | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  discountNote?: string | null;

  // Ship to (0.2.0 D2-52): absent or null, the customer's ledger address. The whole form: a draft saved again without it has none
  @IsOptional()
  @ValidateNested()
  @Type(() => ShipToDto)
  shipTo?: ShipToDto | null;

  // Goods sent to another person on the customer's instruction: the place of supply stays the customer's state. Needs a Ship to
  @IsOptional()
  @IsBoolean()
  thirdPartyDelivery?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => OrderLineDto)
  items: OrderLineDto[];
}

export class CounterSaleDto {
  @IsDefined()
  @ValidateNested()
  @Type(() => CounterOrderDto)
  order: CounterOrderDto;

  @IsDefined()
  @ValidateNested()
  @Type(() => CounterPaymentDto)
  payment: CounterPaymentDto;
}

// ---------------------------------------------------------------------------------------------------------------------------
// POST /orders/tally-bring-in (docs/architecture/tally-bring-in-contract.md). tally-sync-service resolves Tally's names to ids
// first; this route applies the app's rules and answers 409 BRING_IN_REFUSED, in the demo's words, for what they refuse.
// ---------------------------------------------------------------------------------------------------------------------------

export const TALLY_SOURCE_REQUEST_ID = /^[A-Za-z0-9._:-]+$/;

export class TallyOriginDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483647)
  masterId: number;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  voucherNo: string | null = null;

  // The voucher's date: today uses the current time, an earlier day 12:00 IST on that day
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'voucherDate must be YYYY-MM-DD' })
  voucherDate: string;
}

export class TallyBringInLineDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  itemId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  godownId: string;

  // Tally's quantity; its sign is ignored, as the demo does. 0 is refused in plain words (BRING_IN_REFUSED), not as a 400
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(-9999999)
  @Max(9999999)
  qty: number;

  // Tally's rate. More than 4 decimals is not a rate the app can hold: refused in plain words, not as a 400
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(9999999999)
  rate: number;

  // Optional: Tally's value of the line. When sent, quantity × rate must give it
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(-9999999999)
  @Max(9999999999)
  value?: number;
}

export class TallyBringInDto {
  // true: every rule is checked and nothing is written
  @IsBoolean()
  dryRun: boolean;

  // "tally-bring-in:<differenceId>:<step>", unique per company: a repeat returns the first result
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  @Matches(TALLY_SOURCE_REQUEST_ID, { message: 'sourceRequestId contains invalid characters' })
  sourceRequestId: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => TallyOriginDto)
  tallyOrigin: TallyOriginDto;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  customerId: string;

  // From the voucher type
  @IsEnum(SalesChannel)
  channel: SalesChannel;

  // Tally's invoice number, kept as the document's number
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  invoiceNo: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => TallyBringInLineDto)
  lines: TallyBringInLineDto[];

  // The party's amount in Tally: the ERP's arithmetic must give the same total
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  tallyTotal: number;
}

export class CreditDecisionDto {
  // Mandatory; a blank note is rejected with 422 OVERRIDE_NOTE_REQUIRED
  @IsOptional()
  @IsString()
  note?: string;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The supervisor's credit allowance (release 0.1.0, S2; choice-doc plans/0.1.0/S2-BUILD-CONTRACT.md section 7)
// ---------------------------------------------------------------------------------------------------------------------------

export const CREDIT_ALLOWANCE_KINDS = ['TODAY', 'STANDING'] as const;
// The status a list shows: ACTIVE runs today; ENDED is past its last day or replaced by a newer one; REVOKED by the supervisor
export const CREDIT_ALLOWANCE_STATUSES = ['ACTIVE', 'ENDED', 'REVOKED'] as const;
export const CREDIT_ALLOWANCE_SORT_COLUMNS = ['createdAt'] as const;
// What credit_allowances.amountPerDay can hold
export const MAX_ALLOWANCE = 9_999_999_999.99;

export class CreditAllowanceGrantDto {
  @IsIn(CREDIT_ALLOWANCE_KINDS)
  kind: (typeof CREDIT_ALLOWANCE_KINDS)[number];

  // Per day; at least the part of the bill being approved that is not yet approved (ALLOWANCE_TOO_SMALL)
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MAX_ALLOWANCE)
  amount: number;

  // STANDING: the last day it runs, today or later; absent or null runs until revoked. TODAY ends today
  @BusinessDate()
  endDate?: string | null;
}

// POST /orders/:id/credit/approve
export class CreditApprovalDto extends CreditDecisionDto {
  // Given with the approval: absent means this bill only
  @IsOptional()
  @ValidateNested()
  @Type(() => CreditAllowanceGrantDto)
  allowance?: CreditAllowanceGrantDto;
}

// PUT /orders/credit-allowances/:id: what is absent stays as it is
export class UpdateCreditAllowanceDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MAX_ALLOWANCE)
  amount?: number;

  // A standing allowance's last day, today or later; null runs it until revoked
  @BusinessDate()
  endDate?: string | null;

  // Mandatory; a blank reason is 422 REASON_REQUIRED
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

// POST /orders/credit-allowances/:id/revoke
export class RevokeCreditAllowanceDto {
  // Mandatory; a blank reason is 422 REASON_REQUIRED
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class ListCreditAllowancesQueryDto extends PaginationQueryDto {
  @FilterId()
  customerId?: string;

  // TODAY, STANDING or both (comma-separated); all when absent
  @CsvIn(CREDIT_ALLOWANCE_KINDS)
  kind?: (typeof CREDIT_ALLOWANCE_KINDS)[number][];

  // Business dates on createdAt, the day it was given; inclusive
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Single status or comma-separated list; all when absent
  @CsvIn(CREDIT_ALLOWANCE_STATUSES)
  status?: (typeof CREDIT_ALLOWANCE_STATUSES)[number][];

  // Default: createdAt descending (newest first)
  @SortBy(CREDIT_ALLOWANCE_SORT_COLUMNS)
  sortBy: string = 'createdAt';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'desc';

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

// GET /orders/credit-allowances/left?customerId=
export class CreditAllowanceLeftQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'id contains invalid characters' })
  customerId: string;
}

export class PricePreviewLineDto {
  @IsOptional()
  @IsString()
  lineId?: string;

  @IsString()
  @IsNotEmpty()
  itemId: string;

  // The godown the line will be sold from: its cost walks that godown's batches, as the order's will. Absent: every godown of
  // the book (release 0.1.0, A6)
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  godownId?: string | null;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999999)
  quantity: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(MAX_RATE)
  unitPrice: number;

  @IsOptional()
  @IsEnum(RateReason)
  rateReason?: RateReason | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  rateNote?: string | null;

  // As on an order line (A7): the preview shows a short or expired choice before the order is sent
  @IsOptional()
  @IsString()
  @MaxLength(64)
  @Matches(SAFE_ID, { message: 'chosenBatchId contains invalid characters' })
  chosenBatchId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  shelfNote?: string | null;
}

export class PricePreviewDto {
  @IsString()
  @IsNotEmpty()
  customerId: string;

  // The order being edited, when there is one: a deactivated customer already on it is previewed, as the edit itself allows (M3)
  @IsOptional()
  @IsString()
  @Matches(SAFE_ID)
  @MaxLength(64)
  orderId?: string;

  // Absent: the channel's default, as on an order
  @IsOptional()
  @Matches(LEVEL_CODE, { message: "priceLevel is a price level's code" })
  priceLevel?: string;

  // Absent: the customer's channel
  @IsOptional()
  @IsEnum(SalesChannel)
  channel?: SalesChannel;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  extraCharges?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_DISCOUNT)
  discountAmount?: number;

  @IsOptional()
  @IsEnum(DiscountReason)
  discountReason?: DiscountReason | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  discountNote?: string | null;

  // The Ship to's state and the third-party tick as the form has them (0.2.0 D2-52), so the preview splits the tax as the order will
  @IsOptional()
  @Transform(trimmed)
  @ValidateBy({
    name: 'isGstStateCode',
    validator: {
      validate: (value) => value === undefined || value === null || value === '' || (typeof value === 'string' && isGstStateCode(value)),
      defaultMessage: () => 'shipToStateCode must be a GST state code (two digits, for example 32)',
    },
  })
  shipToStateCode?: string | null;

  @IsOptional()
  @IsBoolean()
  thirdPartyDelivery?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ORDER_LINES)
  @ValidateNested({ each: true })
  @Type(() => PricePreviewLineDto)
  items: PricePreviewLineDto[];
}

// Anything absent stays as it is. A discount limit of 0 means no limit of that kind
export class UpdatePricingSettingsDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  rateCutHoldPct?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  minMarginPct?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_DISCOUNT)
  discountLimitAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  discountLimitPct?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  discountLedger?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  freightLedger?: string;
}

// Sent by auth-staff-service when a handover is accepted or forced
export class MoveBillingOwnerDto {
  @IsString()
  @MaxLength(64)
  fromUserId: string;

  @IsString()
  @MaxLength(64)
  toUserId: string;

  // The open request this move closes: a duty moves on nothing else
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  handoverId: string;
}

export class RecheckOrderDto {
  @IsString()
  @IsNotEmpty()
  reason: string;
}

export class CancelOrderDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

export class RevokeOrderDto {
  @IsOptional()
  @IsString()
  reason?: string;
}

// deliveredAt lists delivered orders only: an order with no delivery has no place in that order (OrdersService.listOrders)
export const ORDER_SORT_COLUMNS = ['createdAt', 'invoicedAt', 'orderNo', 'deliveredAt'] as const;
export const CREDIT_OVERRIDE_SORT_COLUMNS = ['createdAt'] as const;
export const ORDER_AUDIT_SORT_COLUMNS = ['timestamp'] as const;

export class ListOrdersQueryDto extends PaginationQueryDto {
  // Single status or comma-separated list, e.g. PENDING_INVENTORY,RECHECK
  @CsvIn(Object.values(OrderStatus))
  status?: OrderStatus[];

  @IsOptional()
  @IsEnum(OrderPriority)
  priority?: OrderPriority;

  @IsOptional()
  @IsEnum(SalesChannel)
  channel?: SalesChannel;

  @FilterId()
  customerId?: string;

  @FilterId()
  tripId?: string;

  // Settlement turns it into the tender used, or SPLIT
  @IsOptional()
  @IsIn(SETTLED_PAYMENT_MODES)
  paymentMode?: string;

  // A query string always arrives as text
  @IsOptional()
  @Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]))
  @IsBoolean()
  deliveryRequired?: boolean;

  // The dashboard's drill-downs (0.2.0 step 2a-1, B4). The customer's type as the order keeps it (customerType, read with the
  // customer's name when the customer was set on the order)
  @IsOptional()
  @IsIn(CUSTOMER_TYPES)
  customerType?: (typeof CUSTOMER_TYPES)[number];

  @IsOptional()
  @IsEnum(CreditStatus)
  creditStatus?: CreditStatus;

  // One reason the godown flagged on the order (discrepancyReasons), read on order_issues in creation order
  @IsOptional()
  @IsEnum(DiscrepancyReason)
  issue?: DiscrepancyReason;

  // Who raised the order (billingAgentId), not who holds it now (billingOwnerId)
  @FilterId()
  billingAgentId?: string;

  // Where Tally has the bill: there with its number, cancelled there, or deleted there (REMOVED)
  @IsOptional()
  @IsIn(['IN_TALLY', 'CANCELLED', 'REMOVED'])
  tally?: 'IN_TALLY' | 'CANCELLED' | 'REMOVED';

  // Matches order number, invoice number or customer name
  @SearchText()
  search?: string;

  // Business dates on createdAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Business dates on invoicedAt
  @BusinessDate()
  invoiceFrom?: string;

  @BusinessDate()
  invoiceTo?: string;

  // The godown person who verified or flagged the pick, at any time, or who is the order's last checker (order-list-filters.ts)
  @FilterId()
  checkedBy?: string;

  // The driver who delivered the order, or, until it is delivered, the driver of the trip it is on (order-list-filters.ts)
  @FilterId()
  driverId?: string;

  // Business dates on deliveredAt
  @BusinessDate()
  deliveredFrom?: string;

  @BusinessDate()
  deliveredTo?: string;

  // true: delivered on a later business day than wantedBy. false: delivered on or before it, or with no wantedBy.
  // Stored with the delivery (deliveredLate); in delivery order unless creation dates are given. A query string always arrives as text
  @IsOptional()
  @Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]))
  @IsBoolean()
  late?: boolean;

  // Default: createdAt descending; invoicedAt or deliveredAt order with invoice or delivery dates. A sort no index serves with these
  // filters is 400 SORT_NOT_SUPPORTED (order-list-plan.ts)
  @SortBy(ORDER_SORT_COLUMNS)
  sortBy: string = 'createdAt';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'desc';

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

export class ListCreditOverridesQueryDto extends PaginationQueryDto {
  // Single status or comma-separated list; PENDING when absent
  @CsvIn(Object.values(OverrideStatus))
  status: OverrideStatus[] = [OverrideStatus.PENDING];

  @FilterId()
  customerId?: string;

  @FilterId()
  orderId?: string;

  // Business dates on createdAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Default: createdAt ascending (oldest request first)
  @SortBy(CREDIT_OVERRIDE_SORT_COLUMNS)
  sortBy: string = 'createdAt';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'asc';

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

export class ListOrderAuditQueryDto extends PaginationQueryDto {
  @FilterId()
  actorId?: string;

  // Single status or comma-separated list
  @CsvIn(Object.values(OrderStatus))
  toStatus?: OrderStatus[];

  // Business dates on timestamp
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  // Default: timestamp ascending (the chronological trail)
  @SortBy(ORDER_AUDIT_SORT_COLUMNS)
  sortBy: string = 'timestamp';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'asc';

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

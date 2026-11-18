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
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { DiscountReason, OrderPriority, OrderStatus, OverrideStatus, RateReason, SalesChannel, PriceLevel } from '@prisma/client';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { BusinessDate, CsvIn, Cursor, FilterId, SearchText, SortBy, SortOrder } from '../../../common/dto/list-query';
import { PAYMENT_MODES, PRICE_LEVELS } from '../../../common/constants/business.constants';

export const MAX_ORDER_LINES = 200;
export const TENDER_MODES = ['CASH', 'UPI', 'CARD', 'BANK', 'CHEQUE'];
// What an order's payment mode can read once settled
export const SETTLED_PAYMENT_MODES = [...TENDER_MODES, 'CREDIT', 'SPLIT'];
// What sales_orders.discountAmount can hold
export const MAX_DISCOUNT = 9_999_999_999.99;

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
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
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
}

export class CreateOrderDto {
  // Re-saving an existing DRAFT routes through the adjust workflow
  @IsOptional()
  @IsString()
  orderId?: string;

  @IsString()
  @IsNotEmpty()
  customerId: string;

  // Absent: the channel's default (RETAIL -> CASH_AND_CARRY, otherwise the customer's level)
  @IsOptional()
  @IsIn(PRICE_LEVELS)
  priceLevel?: PriceLevel;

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
  @IsIn(PRICE_LEVELS)
  priceLevel?: PriceLevel;

  @IsOptional()
  @IsString()
  creditRequestNote?: string;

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
  @IsString()
  @IsNotEmpty()
  customerId: string;

  // Absent: the channel's default (RETAIL -> CASH_AND_CARRY, otherwise the customer's level)
  @IsOptional()
  @IsIn(PRICE_LEVELS)
  priceLevel?: PriceLevel;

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

  // Tally's rate. More than 2 decimals is not a rate the app can hold: refused in plain words, not as a 400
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

export class PricePreviewLineDto {
  @IsOptional()
  @IsString()
  lineId?: string;

  @IsString()
  @IsNotEmpty()
  itemId: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(9999999)
  quantity: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9999999999)
  unitPrice: number;

  @IsOptional()
  @IsEnum(RateReason)
  rateReason?: RateReason | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  rateNote?: string | null;
}

export class PricePreviewDto {
  @IsString()
  @IsNotEmpty()
  customerId: string;

  // Absent: the channel's default, as on an order
  @IsOptional()
  @IsIn(PRICE_LEVELS)
  priceLevel?: PriceLevel;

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
export const ORDER_RECEIPT_SORT_COLUMNS = ['completedAt'] as const;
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
  // Needs deliveredFrom and deliveredTo, at most LATE_MAX_DAYS days. A query string always arrives as text
  @IsOptional()
  @Transform(({ obj, key }) => (obj[key] === 'true' ? true : obj[key] === 'false' ? false : obj[key]))
  @IsBoolean()
  late?: boolean;

  // Default: createdAt descending
  @SortBy(ORDER_SORT_COLUMNS)
  sortBy: string = 'createdAt';

  @SortOrder()
  sortOrder: 'asc' | 'desc' = 'desc';

  // Keyset: the previous page's nextCursor, instead of page (AGENT.md §3.3)
  @Cursor()
  cursor?: string;
}

export class ListOrderReceiptsQueryDto extends PaginationQueryDto {
  @FilterId()
  customerId?: string;

  @IsOptional()
  @IsIn(SETTLED_PAYMENT_MODES)
  paymentMode?: string;

  @IsOptional()
  @IsEnum(SalesChannel)
  channel?: SalesChannel;

  // Matches receipt number, order number, invoice number or customer name
  @SearchText()
  search?: string;

  // Business dates on completedAt
  @BusinessDate()
  from?: string;

  @BusinessDate()
  to?: string;

  @SortBy(ORDER_RECEIPT_SORT_COLUMNS)
  sortBy: string = 'completedAt';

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
}

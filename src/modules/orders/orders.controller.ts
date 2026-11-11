import { Controller, ForbiddenException, Get, Post, Put, Body, Param, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { OrdersService } from './orders.service';
import { OrderWorkflowService } from './order-workflow.service';
import { CounterSalesService } from './counter-sales.service';
import { OrderPriceHoldService } from './order-price-hold.service';
import { TallyBringInService } from './tally-bring-in.service';
import { Actor } from './order-lifecycle.service';
import {
  CreateOrderDto,
  AdjustOrderDto,
  CounterSaleDto,
  CounterPaymentDto,
  CreditDecisionDto,
  MoveBillingOwnerDto,
  RecheckOrderDto,
  CancelOrderDto,
  RevokeOrderDto,
  ListOrdersQueryDto,
  ListOrderReceiptsQueryDto,
  ListOrderAuditQueryDto,
  ListCreditOverridesQueryDto,
  PricePreviewDto,
  UpdatePricingSettingsDto,
  TallyBringInDto,
} from './dto/order.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { holdsAnyPermission, PermissionsGuard } from '../../common/guards/permissions.guard';
import { SafeIdPipe } from '../../common/pipes/safe-id.pipe';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser, RequestUser } from '../../common/decorators/current-user.decorator';
import { AccessToken } from '../../common/decorators/access-token.decorator';
import { CompanyId } from '../../common/decorators/company-id.decorator';
import { PERMISSIONS } from '../../common/constants/permissions.constant';

const actorOf = (user: RequestUser): Actor => ({ id: user.id, role: user.roleCode ?? 'UNKNOWN' });

@ApiTags('Sales Orders')
@ApiBearerAuth()
@Controller('orders')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly workflow: OrderWorkflowService,
    private readonly counterSales: CounterSalesService,
    private readonly priceHold: OrderPriceHoldService,
    private readonly tallyBringInService: TallyBringInService,
  ) {}

  // List sales orders with status filters (paginated)
  @Get()
  @RequirePermissions(PERMISSIONS.ORDER_READ)
  async listOrders(@CompanyId() companyId: string, @Query() query: ListOrdersQueryDto) {
    return this.ordersService.listOrders(companyId, query);
  }

  // Create order (draft) or submit to inventory with credit policy evaluation
  @Post()
  @RequirePermissions(PERMISSIONS.ORDER_CREATE)
  async createOrder(
    @CurrentUser() user: RequestUser,
    @AccessToken() token: string,
    @CompanyId() companyId: string,
    @Body() dto: CreateOrderDto,
  ) {
    // Re-saving a draft edits an order, prices and discount included: order:create alone does not reach it
    if (dto.orderId && !holdsAnyPermission(user.permissions, [PERMISSIONS.ORDER_UPDATE])) {
      throw new ForbiddenException({ error: 'AUTH_INSUFFICIENT_PERMISSIONS', message: `Editing an order requires permission [${PERMISSIONS.ORDER_UPDATE}]` });
    }
    return this.ordersService.createOrder(actorOf(user), token, companyId, dto);
  }

  // Instant walk-in counter cash sale
  @Post('counter-sale')
  @RequirePermissions(PERMISSIONS.ORDER_COUNTER_SALE)
  async counterSale(
    @CurrentUser() user: RequestUser,
    @AccessToken() token: string,
    @CompanyId() companyId: string,
    @Body() dto: CounterSaleDto,
  ) {
    return this.counterSales.counterSale(actorOf(user), token, companyId, dto);
  }

  // Stage 3: a sale entered only in Tally becomes a counter sale on account with Tally's number (tally-sync-service forwards the
  // supervisor's token). dryRun checks every rule and writes nothing; 409 BRING_IN_REFUSED says why, in plain words
  @Post('tally-bring-in')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.TALLY_MANAGE)
  async tallyBringIn(
    @CurrentUser() user: RequestUser,
    @AccessToken() token: string,
    @CompanyId() companyId: string,
    @Body() dto: TallyBringInDto,
  ) {
    return this.tallyBringInService.bringIn(actorOf(user), token, companyId, dto);
  }

  @Get('overview')
  @RequirePermissions(PERMISSIONS.ORDER_READ)
  async getOverview(@CompanyId() companyId: string) {
    return this.ordersService.getOverview(companyId);
  }

  // Counter vouchers & receipts (paginated)
  @Get('receipts')
  @RequirePermissions(PERMISSIONS.ORDER_READ)
  async listReceipts(@CompanyId() companyId: string, @Query() query: ListOrderReceiptsQueryDto) {
    return this.counterSales.listReceipts(companyId, query);
  }

  // Supervisor credit override queue (paginated, PENDING by default)
  @Get('credit-overrides')
  @RequirePermissions(PERMISSIONS.ORDER_CREDIT_OVERRIDE)
  async listCreditOverrides(@CompanyId() companyId: string, @Query() query: ListCreditOverridesQueryDto) {
    return this.workflow.listCreditOverrides(companyId, query);
  }

  // Order entry's live price check (no writes); cost only with pricing:cost_view
  @Post('price-preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDER_CREATE)
  async pricePreview(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: PricePreviewDto) {
    return this.priceHold.preview(companyId, dto, holdsAnyPermission(user.permissions, [PERMISSIONS.PRICING_COST_VIEW]));
  }

  @Get('price-settings')
  @RequirePermissions(PERMISSIONS.PRICING_VIEW)
  async getPriceSettings(@CompanyId() companyId: string) {
    return this.priceHold.getSettings(companyId);
  }

  // Supervisor only, as the demo's requireAdmin: the MD holds admin:settings:manage but not this code
  @Put('price-settings')
  @RequirePermissions(PERMISSIONS.ADMIN_RULES_MANAGE)
  async updatePriceSettings(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Body() dto: UpdatePricingSettingsDto) {
    return this.priceHold.updateSettings(actorOf(user), companyId, dto);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.ORDER_READ)
  async getOrder(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.ordersService.getOrder(companyId, id);
  }

  // Lifecycle transition log (paginated)
  @Get(':id/audit')
  @RequirePermissions(PERMISSIONS.ORDER_READ)
  async getAudit(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Query() query: ListOrderAuditQueryDto) {
    return this.ordersService.getAudit(companyId, id, query);
  }

  // Discrepancy resolution & pre-release edits
  @Put(':id/adjust')
  @RequirePermissions(PERMISSIONS.ORDER_UPDATE)
  async adjustOrder(
    @CurrentUser() user: RequestUser,
    @AccessToken() token: string,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Body() dto: AdjustOrderDto,
  ) {
    return this.ordersService.adjustOrder(actorOf(user), token, companyId, id, dto);
  }

  @Post(':id/counter-complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDER_COUNTER_SALE)
  async counterComplete(
    @CurrentUser() user: RequestUser,
    @AccessToken() token: string,
    @CompanyId() companyId: string,
    @Param('id', SafeIdPipe) id: string,
    @Body() dto: CounterPaymentDto,
  ) {
    return this.counterSales.counterComplete(actorOf(user), token, companyId, id, dto);
  }

  // A handover closed in auth-staff-service moves the billing duty here, only on an open request: its receiver accepts, the supervisor forces
  @Post(':id/billing-owner/handover')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.STAFF_HANDOVER, PERMISSIONS.HANDOVER_FORCE)
  async moveBillingOwner(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: MoveBillingOwnerDto) {
    return this.workflow.moveBillingOwner(actorOf(user), companyId, id, dto, holdsAnyPermission(user.permissions, [PERMISSIONS.HANDOVER_FORCE]));
  }

  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDER_UPDATE)
  async revoke(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: RevokeOrderDto) {
    return this.workflow.revokeFromTrip(actorOf(user), companyId, id, dto);
  }

  // Billing, godown or gate security can send an order back for re-verification
  @Post(':id/recheck')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDER_UPDATE, PERMISSIONS.INVENTORY_PICK_VERIFY, PERMISSIONS.DISPATCH_GATE_CHECK)
  async recheck(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: RecheckOrderDto) {
    return this.workflow.requestRecheck(actorOf(user), companyId, id, dto);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDER_CANCEL)
  async cancel(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CancelOrderDto) {
    return this.workflow.cancelOrder(actorOf(user), companyId, id, dto);
  }

  // The supervisor's view of a price hold: each line's cost, rate and margin
  @Get(':id/price-review')
  @RequirePermissions(PERMISSIONS.PRICING_COST_VIEW)
  async priceReview(@CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string) {
    return this.priceHold.review(companyId, id);
  }

  @Post(':id/price-approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PRICING_APPROVE)
  async approvePrice(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CreditDecisionDto) {
    return this.priceHold.approve(actorOf(user), companyId, id, dto);
  }

  @Post(':id/price-reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PRICING_APPROVE)
  async rejectPrice(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CreditDecisionDto) {
    return this.priceHold.reject(actorOf(user), companyId, id, dto);
  }

  @Post(':id/credit/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDER_CREDIT_OVERRIDE)
  async approveCredit(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CreditDecisionDto) {
    return this.workflow.approveCredit(actorOf(user), companyId, id, dto);
  }

  @Post(':id/credit/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDER_CREDIT_OVERRIDE)
  async rejectCredit(@CurrentUser() user: RequestUser, @CompanyId() companyId: string, @Param('id', SafeIdPipe) id: string, @Body() dto: CreditDecisionDto) {
    return this.workflow.rejectCredit(actorOf(user), companyId, id, dto);
  }
}

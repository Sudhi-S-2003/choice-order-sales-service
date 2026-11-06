import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { OrderWorkflowService } from './order-workflow.service';
import { CounterSalesService } from './counter-sales.service';
import { OrderLifecycleService } from './order-lifecycle.service';
import { OrderPricingService } from './order-pricing.service';
import { OrderPriceHoldService } from './order-price-hold.service';
import { OrderEventsConsumer } from './order-events.consumer';

@Module({
  controllers: [OrdersController],
  providers: [
    OrdersService,
    OrderWorkflowService,
    CounterSalesService,
    OrderLifecycleService,
    OrderPricingService,
    OrderPriceHoldService,
    OrderEventsConsumer,
  ],
  exports: [OrdersService],
})
export class OrdersModule {}

import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import {
  ComplianceEnvelope,
  DocumentMintedPayload,
  EInvoiceCancelledPayload,
  EwayBillCancelledPayload,
  OrderWorkflowService,
  InventoryVerifiedEvent,
  InventoryDiscrepancyEvent,
  TripReleasedEvent,
  DeliveredEvent,
} from './order-workflow.service';

/**
 * Consumes inventory-stock-events and logistics-trip-events to drive order status:
 *  - choice.inventory.verified       -> VERIFIED
 *  - choice.inventory.discrepancy    -> DISCREPANCY_FLAGGED
 *  - choice.inventory.recheck_requested -> RECHECK, the godown having asked on its own route
 *  - choice.inventory.reservation_failed -> back to DRAFT with the godown's message
 *  - choice.logistics.trip_released  -> ASSIGNED_TO_VEHICLE (invoice, e-invoice, e-way bill stamped)
 *  - choice.logistics.delivered      -> DELIVERED
 *  - choice.compliance.document_minted -> invoice number, document date, IRN and e-Way Bill number stamped
 *  - choice.compliance.einvoice_cancelled / eway_bill_cancelled -> audit trail, and cancelledAt on the order's copy
 *  - choice.logistics.trip_assigned / trip_load_checked / trip_started / stop_* -> LOADING,
 *    LOAD_CHECKED, OUT_FOR_DELIVERY, RETURNED_TO_DEPOT, back to VERIFIED, or trip re-link
 *  - choice.logistics.trip_driver_changed -> the trip's new driver on the orders still on it (tripDriverId). trip_assigned,
 *    trip_released, trip_started, stop_added and stop_moved carry the trip's driverId too
 * An order in PRICE_HOLD never leaves it on an event: only the supervisor or an edit moves it (OrderWorkflowService).
 * Its card is ON_HOLD and refuses verify, so a verified can only have crossed the hold on the topics, or say that nothing was left to pick.
 */
@Injectable()
export class OrderEventsConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private consumer?: RetryingConsumer;
  private readonly logger = new Logger(OrderEventsConsumer.name);

  constructor(
    private readonly config: ConfigService,
    private readonly kafkaConsumer: KafkaConsumerService,
    private readonly workflow: OrderWorkflowService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') {
      this.logger.log('Kafka consumer disabled via KAFKA_CONSUMER_ENABLED=false');
      return;
    }
    // Connect in the background so an unavailable broker never blocks HTTP startup
    this.start();
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  private start() {
    const groupId = this.config.get<string>('KAFKA_GROUP_ID', 'order-sales-group');
    this.consumer = this.kafkaConsumer.startConsumer({
      groupId,
      topics: [KAFKA_TOPICS.INVENTORY_STOCK_EVENTS, KAFKA_TOPICS.LOGISTICS_TRIP_EVENTS, KAFKA_TOPICS.COMPLIANCE_STATUTORY_EVENTS],
      eachMessage: (payload) => this.handleMessage(payload),
    });
  }

  private async handleMessage({ topic, message }: EachMessagePayload) {
    if (!message.value) return;

    let value: any;
    try {
      value = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn(`Skipping non-JSON message on ${topic}`);
      return;
    }

    const eventType = message.headers?.eventType?.toString() ?? value.eventType;

    try {
      switch (eventType) {
        case KAFKA_EVENTS.INVENTORY_VERIFIED:
          await this.workflow.handleInventoryVerified(value as InventoryVerifiedEvent);
          break;
        case KAFKA_EVENTS.INVENTORY_DISCREPANCY:
          await this.workflow.handleInventoryDiscrepancy(value as InventoryDiscrepancyEvent);
          break;
        case KAFKA_EVENTS.INVENTORY_RECHECK_REQUESTED:
          await this.workflow.handleInventoryRecheck(value);
          break;
        case KAFKA_EVENTS.INVENTORY_RESERVATION_FAILED:
          await this.workflow.handleReservationFailed(value);
          break;
        case KAFKA_EVENTS.TRIP_RELEASED:
          await this.workflow.handleTripReleased(value as TripReleasedEvent);
          break;
        case KAFKA_EVENTS.DELIVERED:
          await this.workflow.handleDelivered(value as DeliveredEvent);
          break;
        case KAFKA_EVENTS.TRIP_ASSIGNED:
          await this.workflow.handleTripAssigned(value);
          break;
        case KAFKA_EVENTS.TRIP_LOAD_CHECKED:
          await this.workflow.handleTripLoadChecked(value);
          break;
        case KAFKA_EVENTS.LOAD_FLAGGED:
          await this.workflow.handleLoadFlagged(value);
          break;
        case KAFKA_EVENTS.TRIP_STARTED:
          await this.workflow.handleTripStarted(value);
          break;
        case KAFKA_EVENTS.STOP_REMOVED:
          await this.workflow.handleStopRemoved(value);
          break;
        case KAFKA_EVENTS.STOP_UNASSIGNED:
          await this.workflow.handleStopUnassigned(value);
          break;
        case KAFKA_EVENTS.STOP_MOVED:
          await this.workflow.handleStopMoved(value);
          break;
        case KAFKA_EVENTS.STOP_ADDED:
          await this.workflow.handleStopAdded(value);
          break;
        case KAFKA_EVENTS.TRIP_DRIVER_CHANGED:
          await this.workflow.handleTripDriverChanged(value);
          break;
        case KAFKA_EVENTS.DOCUMENT_MINTED:
          await this.workflow.handleDocumentMinted(value as ComplianceEnvelope<DocumentMintedPayload>);
          break;
        case KAFKA_EVENTS.EINVOICE_CANCELLED:
          await this.workflow.handleEInvoiceCancelled(value as ComplianceEnvelope<EInvoiceCancelledPayload>);
          break;
        case KAFKA_EVENTS.EWAY_BILL_CANCELLED:
          await this.workflow.handleEwayBillCancelled(value as ComplianceEnvelope<EwayBillCancelledPayload>);
          break;
        default:
          break;
      }
    } catch (err: any) {
      // Rethrow so kafkajs retries the message instead of committing its offset
      this.logger.error(`Failed to process ${eventType}: ${err.message}`, err.stack);
      throw err;
    }
  }
}

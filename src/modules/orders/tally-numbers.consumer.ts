import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EachMessagePayload } from 'kafkajs';
import { KAFKA_EVENTS, KAFKA_TOPICS } from '../../common/constants/business.constants';
import { isUuid } from '../../common/utils/uuidv7.util';
import { KafkaConsumerService, RetryingConsumer } from '../../infrastructure/messaging/kafka-consumer.service';
import { OrderWorkflowService } from './order-workflow.service';

// tally-sync's job kinds of a customer receipt and a sale (contract 7.3)
const RECEIPT_KIND = 'RECEIPT';
const SALES_KIND = 'SALES';

/**
 * 0.2.0 step 4-3: order-sales' one consumer of tally-sync-events. It reads only voucher.numbered of a receipt (kind RECEIPT) and
 * stores Tally's number on the counter order that holds that receipt (OrderWorkflowService.handleReceiptNumbered). An invoice's number
 * still comes from compliance's document_minted (4-2: the order, the print and the IRN carry compliance's number). Of a sale it reads
 * only what left Tally: voucher.standing, and on voucher.numbered the sales that had the number before; every other event and kind is skipped. Its own group, from the oldest message, like the owners' tally-sync-events consumers; a message that keeps
 * failing is parked with an alert (KafkaConsumerService, parked-events.ts).
 */
@Injectable()
export class TallyNumbersConsumer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(TallyNumbersConsumer.name);
  private consumer?: RetryingConsumer;

  constructor(
    private readonly config: ConfigService,
    private readonly kafka: KafkaConsumerService,
    private readonly workflow: OrderWorkflowService,
  ) {}

  onApplicationBootstrap() {
    if (this.config.get<string>('KAFKA_CONSUMER_ENABLED', 'true') === 'false') return;
    const group = this.config.get<string>('KAFKA_GROUP_ID', 'order-sales-group');
    this.consumer = this.kafka.startConsumer({
      groupId: `${group}-tally-outcomes`,
      topics: [KAFKA_TOPICS.TALLY_SYNC_EVENTS],
      fromBeginning: true,
      eachMessage: async (payload) => {
        await this.handle(payload);
      },
    });
  }

  async onModuleDestroy() {
    await this.consumer?.stop();
  }

  async handle({ topic, message }: Pick<EachMessagePayload, 'topic' | 'message'>): Promise<boolean> {
    if (!message.value) return false;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(message.value.toString());
    } catch {
      this.logger.warn(`Skipping non-JSON message on ${topic}`);
      return false;
    }
    const eventType = message.headers?.eventType?.toString() ?? value.eventType;
    if (eventType === KAFKA_EVENTS.TALLY_VOUCHER_STANDING && value.kind === SALES_KIND) {
      if (typeof value.companyId !== 'string' || !isUuid(value.docId) || typeof value.standing !== 'string') return false;
      return this.workflow.handleSaleStanding({ companyId: value.companyId, docId: value.docId, standing: value.standing });
    }
    if (eventType !== KAFKA_EVENTS.TALLY_VOUCHER_NUMBERED || (value.kind !== RECEIPT_KIND && value.kind !== SALES_KIND)) return false;
    if (typeof value.eventId !== 'string' || typeof value.companyId !== 'string' || !isUuid(value.docId) || typeof value.number !== 'string') {
      this.logger.warn(`Skipping a ${eventType} event without its eventId, company, document or number on ${topic}`);
      return false;
    }
    if (value.kind === SALES_KIND) {
      const removedDocIds = Array.isArray(value.removedDocIds) ? value.removedDocIds.filter(isUuid) : [];
      return this.workflow.handleSaleNumbered({ companyId: value.companyId, docId: value.docId, number: value.number, removedDocIds });
    }
    const previousNumber = typeof value.previousNumber === 'string' ? value.previousNumber : undefined;
    return this.workflow.handleReceiptNumbered({ eventId: value.eventId, companyId: value.companyId, docId: value.docId, number: value.number, previousNumber });
  }
}

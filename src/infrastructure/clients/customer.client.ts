import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { callDownstream } from './downstream-http';

export interface CounterReceiptResult {
  // The receipt's id is its ERP reference (choice-erp:<company>:RECEIPT:<id>, receivables' v_receipts erp_ref): the order keeps
  // it as receiptId. The number is null once Tally numbers receipts (0.2.0 step 4-3); the receipts list reads it live then (4-2)
  id: string;
  receiptNo: string | null;
  customerId: string;
  orderId: string | null;
  total: number;
  change: number;
  context: string;
  createdAt: string;
}

export interface TenderComponent {
  mode: string;
  amount: number;
  reference?: string;
}

/**
 * Commands sent to customer-receivables-service (AGENT.md §3.5: writes go through the owner).
 * Reads of customer data use CustomerReaderService (pg on the contract view) instead.
 */
@Injectable()
export class CustomerClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.baseUrl = config.get<string>('CUSTOMER_SERVICE_URL', 'http://localhost:4002');
    this.timeoutMs = Number(config.get<string>('DOWNSTREAM_TIMEOUT_MS', '2500'));
  }

  /**
   * Mints the RCT receipt for a counter sale; customer-receivables enforces that the counter
   * day is open (₹4,000 float counted), keeps the float out of the books and numbers the receipt.
   */
  recordCounterReceipt(
    token: string,
    companyId: string,
    body: { customerId: string; orderId: string; amount: number; components: TenderComponent[] },
  ): Promise<CounterReceiptResult> {
    return callDownstream<CounterReceiptResult>({
      service: 'customer-receivables-service',
      baseUrl: this.baseUrl,
      path: '/receivables/counter-receipts',
      method: 'POST',
      token,
      companyId,
      body,
      timeoutMs: this.timeoutMs,
    });
  }
}

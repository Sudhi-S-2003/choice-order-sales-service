import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { callDownstream } from './downstream-http';

export interface GeneratedDocuments {
  documentId: string;
  orderId: string;
  docType: string;
  invoiceNo: string;
  // Null until the IRP has answered; the retry worker's result arrives as choice.compliance.document_minted
  einvoice: Record<string, unknown> | null;
  ewayBill: Record<string, unknown> | null;
  einvoiceStatus: string;
  ewayBillStatus: string;
  isSandbox: boolean;
}

/**
 * Commands sent to compliance-einvoice-service, the only minter of invoice numbers (AGENT.md §3.8).
 * Idempotent on orderId + docType: after a timeout the outcome is unknown, and a retry returns the same number.
 * Waits on a government API, so it has its own timeout instead of DOWNSTREAM_TIMEOUT_MS.
 */
@Injectable()
export class ComplianceClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.baseUrl = config.get<string>('COMPLIANCE_SERVICE_URL', 'http://localhost:4007');
    this.timeoutMs = Number(config.get<string>('COMPLIANCE_TIMEOUT_MS', '8000'));
  }

  generateInvoice(token: string, companyId: string, body: { orderId: string; issuedAt: string }): Promise<GeneratedDocuments> {
    return callDownstream<GeneratedDocuments>({
      service: 'compliance-einvoice-service',
      baseUrl: this.baseUrl,
      path: '/compliance/generate-documents',
      method: 'POST',
      token,
      companyId,
      body: { orderId: body.orderId, docType: 'INV', issuedAt: body.issuedAt },
      timeoutMs: this.timeoutMs,
    });
  }
}

/**
 * An invoice number in a sentence (an audit note, a message): the number, or that Tally has not given it yet. From 0.2.0 step 4 a
 * document is invoiced (invoicedAt) before its number comes (voucher.numbered, through compliance's document_minted), so a text
 * never reads "Invoice null" (TALLY-NUMBERS-AND-IDS section 5).
 */
export const NUMBER_PENDING_TEXT = '(number pending from Tally)';

export function invoiceText(invoiceNo: string | null | undefined): string {
  return invoiceNo || NUMBER_PENDING_TEXT;
}

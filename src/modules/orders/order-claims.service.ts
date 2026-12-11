import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { OrderClaim, OrderItem, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { BrandRow, InventoryReaderService } from '../../infrastructure/readers/inventory-reader.service';
import { ProcurementReaderService } from '../../infrastructure/readers/procurement-reader.service';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { formatInr } from '../../common/utils/money.util';
import { act, Actor, OrderLifecycleService } from './order-lifecycle.service';
import { claimKey, isInvoicedSale, OrderWithItems, toClaimView } from './order-view.mapper';
import { OrdersService } from './orders.service';
import { ClaimTagDto } from './dto/order.dto';

/** An item with no brand, or lines of several: the prefill names none. */
const NO_BRAND: { brandId: string | null; brand: string | null } = { brandId: null, brand: null };

/** One supplier the prefill found, with the receiving notes the line's lots came from (latest first). */
export interface ClaimSupplier {
  supplierId: string;
  supplierName: string;
  receipts: Array<{ grnId: string; grnNo: string; receivedOn: string }>;
}

/**
 * Claim tags (release 0.1.0 A10, S3-BATCHES-RATES-CLAIMS.md 3.9): billing or the supervisor marks an invoiced sale, or one of its
 * lines, as money to claim from a supplier or brand, and untags it. Each tag and untag is audited on the order (CLAIM_TAGGED,
 * CLAIM_UNTAGGED). The brand is an active one of inventory's list (P6 M6), by id, its name kept with the tag; the supplier any
 * active one of procurement's directory, the prefill's or another. A claim edited with the brand or the supplier it already has keeps
 * it, whatever has become of it since: the report counts a merged brand with the one it went into. The supplier prefill follows the line's lots back to their receiving notes: the lots it was sold from
 * (inventory's v_sale_line_cost, batch ids only), each lot's receipt lines (v_batch_origin, which follows transfers and
 * returns), and each receipt line's supplier (procurement's v_grn_line_suppliers), all as the read-only roles. Never a cost.
 */
@Injectable()
export class OrderClaimsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly inventory: InventoryReaderService,
    private readonly procurement: ProcurementReaderService,
  ) {}

  /** Tags the sale (lineId null) or one line; a second tag replaces the first and moves taggedAt. */
  async tag(actor: Actor, companyId: string, orderId: string, lineId: string | null, dto: ClaimTagDto) {
    const order = await this.invoicedOrder(companyId, orderId, 'tagged');
    const line = lineId === null ? null : this.lineOf(order, lineId);
    const supplierId = dto.supplierId ?? null;
    const brandId = dto.brandId ?? null;
    const [supplier, brand] = await Promise.all([
      supplierId ? this.procurement.supplier(order.companyId, supplierId) : null,
      brandId ? this.inventory.brand(brandId) : null,
    ]);
    if (supplierId && !supplier) {
      throw new UnprocessableEntityException({
        error: ERROR_CODES.SUPPLIER_NOT_FOUND,
        message: `Supplier ${supplierId} is not in ${order.companyId}'s book.`,
        details: { supplierId },
      });
    }
    const id = claimKey(order.id, line?.id ?? null);
    const data = {
      supplierId,
      supplierName: supplier?.name ?? null,
      expectedAmount: new Prisma.Decimal(dto.expectedAmount),
      note: dto.note || null,
      taggedBy: actor.id,
      taggedAt: new Date(),
    };
    const saved = await this.prisma.$transaction(async (tx) => {
      const before = await tx.orderClaim.findUnique({ where: { id } });
      if (supplier && !supplier.active && before?.supplierId !== supplierId) {
        throw new UnprocessableEntityException({
          error: ERROR_CODES.SUPPLIER_INACTIVE,
          message: `${supplier.name} is inactive: choose an active supplier.`,
          details: { supplierId },
        });
      }
      // The brand it already has stays as stored; another one must be active
      const named = brandId !== null && before?.brandId === brandId ? before.brand : brandId !== null ? this.activeBrandName(brandId, brand) : null;
      const values = { brandId, brand: named, ...data };
      const row = await tx.orderClaim.upsert({
        where: { id },
        create: { id, orderId: order.id, orderItemId: line?.id ?? null, companyId: order.companyId, invoiceDate: order.invoiceDate!, ...values },
        update: values,
      });
      await this.lifecycle.audit(tx, order.id, order.status, order.status, actor, act('CLAIM_TAGGED', `${before ? 'changed: ' : ''}${this.describe(order, line, row)}`));
      return row;
    });
    return { orderId: order.id, orderItemId: line?.id ?? null, claim: toClaimView(saved) };
  }

  /** Removes the sale's or the line's tag; 404 when there is none. */
  async untag(actor: Actor, companyId: string, orderId: string, lineId: string | null) {
    const order = await this.invoicedOrder(companyId, orderId, 'untagged');
    const line = lineId === null ? null : this.lineOf(order, lineId);
    const id = claimKey(order.id, line?.id ?? null);
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.orderClaim.findUnique({ where: { id } });
      const gone = before ? await tx.orderClaim.deleteMany({ where: { id } }) : { count: 0 };
      if (!before || gone.count === 0) {
        throw new NotFoundException({
          error: ERROR_CODES.CLAIM_NOT_FOUND,
          message: line ? `${line.itemName} on ${order.invoiceNo ?? order.orderNo} has no claim tag.` : `${order.invoiceNo ?? order.orderNo} has no claim tag on the whole sale.`,
          details: { orderId: order.id, orderItemId: line?.id ?? null },
        });
      }
      await this.lifecycle.audit(tx, order.id, order.status, order.status, actor, act('CLAIM_UNTAGGED', this.describe(order, line, before)));
    });
    return { orderId: order.id, orderItemId: line?.id ?? null, claim: null };
  }

  /**
   * The supplier and brand (its id and name) prefill for a line's tag. The brand is the item master's. Several suppliers give a list, latest
   * receipt first; exactly one is also given as `supplier`. lotsWithoutReceipt counts the lots that lead to no receiving note
   * (opening stock, a Tally bring-in).
   */
  async suggestion(companyId: string, orderId: string, lineId: string) {
    const order = await this.invoicedOrder(companyId, orderId, 'tagged');
    const line = this.lineOf(order, lineId);
    const [batchIds, brands] = await Promise.all([this.inventory.soldBatchesOfLine(order.companyId, order.id, line.id), this.inventory.itemBrands([line.itemId])]);
    const { brandId, brand } = brands.get(line.itemId) ?? NO_BRAND;
    return { orderId: order.id, orderItemId: line.id, itemId: line.itemId, itemName: line.itemName, brandId, brand, ...(await this.prefill(order.companyId, batchIds)) };
  }

  /**
   * The same prefill for a whole-sale tag, in one call across every line of the order: the lots of all its lines, their
   * receiving notes' suppliers, and the brand when every line's item has the same one (else null). The same shape as a line's,
   * with orderItemId, itemId and itemName null. Bounded by the order's size: each read is an indexed lookup by the order or by
   * the keys it gave.
   */
  async wholeSuggestion(companyId: string, orderId: string) {
    const order = await this.invoicedOrder(companyId, orderId, 'tagged');
    const itemIds = [...new Set(order.items.map((i) => i.itemId))];
    const [batchIds, brands] = await Promise.all([this.inventory.soldBatchesOfOrder(order.companyId, order.id), this.inventory.itemBrands(itemIds)]);
    const named = itemIds.map((id) => brands.get(id) ?? NO_BRAND);
    const { brandId, brand } = named.length > 0 && named.every((b) => b.brandId !== null && b.brandId === named[0].brandId) ? named[0] : NO_BRAND;
    return { orderId: order.id, orderItemId: null, itemId: null, itemName: null, brandId, brand, ...(await this.prefill(order.companyId, batchIds)) };
  }

  /** The name of a brand newly chosen for a tag; 422 for one that is not in the list, inactive, or merged into another. */
  private activeBrandName(brandId: string, brand: BrandRow | null): string {
    const refuse = (error: string, message: string, details: Record<string, unknown> = {}) => new UnprocessableEntityException({ error, message, details: { brandId, ...details } });
    if (!brand) throw refuse(ERROR_CODES.TAXON_NOT_FOUND, `${brandId} is not one of the item master's brands.`);
    if (brand.mergedInto) {
      throw refuse(ERROR_CODES.TAXON_MERGED, `The brand ${brand.name} was merged into ${brand.mergedInto.name}: choose ${brand.mergedInto.name}.`, { mergedIntoId: brand.mergedInto.brandId });
    }
    if (!brand.active) throw refuse(ERROR_CODES.TAXON_INACTIVE, `The brand ${brand.name} is inactive: choose an active one.`);
    return brand.name;
  }

  /** From sold lots to suppliers: each lot's receipt lines (v_batch_origin), then each receipt line's note and supplier. */
  private async prefill(companyId: string, batchIds: string[]) {
    const origins = await this.inventory.batchOrigins(batchIds);
    const grnLineIds = [...new Set(origins.map((o) => o.grnLineId).filter((id): id is string => !!id))];
    const receipts = await this.procurement.grnLineSuppliers(companyId, grnLineIds);

    const bySupplier = new Map<string, ClaimSupplier>();
    for (const r of receipts) {
      const s = bySupplier.get(r.supplierId) ?? { supplierId: r.supplierId, supplierName: r.supplierName, receipts: [] };
      if (!s.receipts.some((x) => x.grnId === r.grnId)) s.receipts.push({ grnId: r.grnId, grnNo: r.grnNo, receivedOn: r.receivedOn });
      bySupplier.set(r.supplierId, s);
    }
    const latest = (s: ClaimSupplier) => s.receipts.reduce((m, x) => (x.receivedOn > m ? x.receivedOn : m), '');
    for (const s of bySupplier.values()) s.receipts.sort((a, b) => b.receivedOn.localeCompare(a.receivedOn) || a.grnNo.localeCompare(b.grnNo));
    const suppliers = [...bySupplier.values()].sort((a, b) => latest(b).localeCompare(latest(a)) || a.supplierName.localeCompare(b.supplierName));
    const traced = new Set(origins.filter((o) => o.grnLineId && receipts.some((r) => r.grnLineId === o.grnLineId)).map((o) => o.batchId));
    return {
      supplier: suppliers.length === 1 ? { supplierId: suppliers[0].supplierId, supplierName: suppliers[0].supplierName } : null,
      suppliers,
      lots: batchIds.length,
      lotsWithoutReceipt: batchIds.filter((b) => !traced.has(b)).length,
    };
  }

  /** The order, refused unless it is an invoiced sale. Another company's order is a 404, as an unknown id. */
  private async invoicedOrder(companyId: string, orderId: string, verb: string): Promise<OrderWithItems> {
    const order = await this.orders.findOrThrow(companyId, orderId);
    if (!isInvoicedSale(order)) {
      throw new ConflictException({
        error: ERROR_CODES.ORDER_NOT_INVOICED,
        message: `${order.orderNo} is ${order.status === OrderStatus.CANCELLED ? 'cancelled' : 'not invoiced yet'}; only an invoiced sale can be ${verb} for a claim.`,
        details: { orderId: order.id, status: order.status, invoiceNo: order.invoiceNo },
      });
    }
    return order;
  }

  private lineOf(order: OrderWithItems, lineId: string): OrderItem {
    const line = order.items.find((i) => i.id === lineId);
    if (!line) {
      throw new NotFoundException({ error: ERROR_CODES.LINE_NOT_FOUND, message: `${order.orderNo} has no line ${lineId}.`, details: { orderId: order.id, lineId } });
    }
    return line;
  }

  /** The audit detail: what is tagged, how much, from whom. */
  private describe(order: OrderWithItems, line: OrderItem | null, c: OrderClaim): string {
    const what = line ? `${line.itemName} on ${order.invoiceNo ?? order.orderNo}` : `${order.invoiceNo ?? order.orderNo} (whole sale)`;
    const from = [c.supplierName, c.brand].filter(Boolean).join(' / ') || 'supplier not named';
    return `${what}: ${formatInr(c.expectedAmount)} expected from ${from}${c.note ? `; ${c.note}` : ''}`;
  }
}

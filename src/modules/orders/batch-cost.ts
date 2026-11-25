import { Prisma } from '@prisma/client';
import { daysBetween } from '../../common/utils/date.util';
import { BatchCost } from '../../infrastructure/readers/inventory-reader.service';

/**
 * The price guard's cost of a line (release 0.1.0, A6 and A7; S3-BUILD-CONTRACT.md sections 4 and 6): the quantity-weighted cost
 * of the batches allocation would take, read from inventory's v_batch_costs. Pure: the batches, what the order already holds
 * and today are passed in, so nothing here touches a database. The frozen cost on the pick line at sale stays the record; this
 * is only the check before it.
 */

const D = Prisma.Decimal;
type Decimal = Prisma.Decimal;

/**
 * A line's batch choice (A7): the batch chosen for it, taken first whatever its days left, and the customer's minimum shelf
 * life in days, which skips the other batches with fewer days left. The default changes nothing.
 */
export interface BatchChoice {
  chosenBatchId: string | null;
  minShelfLifeDays: number;
}

export const NO_BATCH_CHOICE: BatchChoice = Object.freeze({ chosenBatchId: null, minShelfLifeDays: 0 });

/** A line to cost. A price preview has no godown: its line is costed over the item's batches in every godown of the book. */
export interface CostLine {
  itemId: string;
  godownId?: string | null;
  quantity: Prisma.Decimal.Value;
  choice?: BatchChoice;
}

/** What a line's walk found: its weighted cost (null when no batch with stock can serve it) and what the batches left uncovered. */
export interface LineWalk {
  cost: Decimal | null;
  uncovered: Decimal;
}

/** Whole days from today to a batch's expiry: 0 on the expiry day, which counts as expired (inventory's rule, owner 0.1.0). */
export const daysLeft = (expiryDate: string, today: string): number => daysBetween(today, expiryDate);

/** A batch as every screen names it: "B-123", and "B-123 (lot 2)" once the number has more than one lot. */
export const batchLabel = (batchNumber: string, lot: number): string => (lot > 1 ? `${batchNumber} (lot ${lot})` : batchNumber);

/** Earliest expiry first; on the same day the older batch, as allocation's createdAt (batch ids are UUIDv7). */
const allocationOrder = (a: BatchCost, b: BatchCost) =>
  a.expiryDate < b.expiryDate ? -1 : a.expiryDate > b.expiryDate ? 1 : a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0;

/**
 * Each line as inventory's allocation would take its stock (picking.service allocate): the chosen batch first (A7), then
 * earliest expiry, skipping batches expired today (expiry on or before today, the Indian business date), batches with nothing
 * free and, under a minimum shelf life, the other batches with fewer days left. `held` is what the order itself already holds
 * per batch (v_order_reserved_batches): allocation releases it before it re-reserves, so it counts as free again. Lines draw on
 * a running free quantity, so two lines of one item in one godown never count the same stock twice.
 */
export function walkLines(lines: CostLine[], batches: BatchCost[], today: string, held: ReadonlyMap<string, Decimal> = new Map()): LineWalk[] {
  const freeOf = (b: BatchCost) => b.qtyFree.plus(held.get(b.batchId) ?? 0);
  const usable = batches.filter((b) => freeOf(b).gt(0) && daysLeft(b.expiryDate, today) > 0).sort(allocationOrder);
  const free = new Map(usable.map((b) => [b.batchId, freeOf(b)]));

  return lines.map((line) => {
    const choice = line.choice ?? NO_BATCH_CHOICE;
    const quantity = new D(line.quantity);
    const own = usable.filter((b) => b.itemId === line.itemId && (!line.godownId || b.godownId === line.godownId));
    const chosen = choice.chosenBatchId ? own.find((b) => b.batchId === choice.chosenBatchId) : undefined;
    const walk = [...(chosen ? [chosen] : []), ...own.filter((b) => b !== chosen && daysLeft(b.expiryDate, today) >= choice.minShelfLifeDays)];
    if (walk.length === 0) return { cost: null, uncovered: quantity };
    if (quantity.lte(0)) return { cost: walk[0].costRate, uncovered: new D(0) };

    let remaining = quantity;
    let amount = new D(0);
    for (const b of walk) {
      if (remaining.lte(0)) break;
      const take = D.min(free.get(b.batchId)!, remaining);
      if (take.lte(0)) continue;
      amount = amount.plus(take.times(b.costRate));
      free.set(b.batchId, free.get(b.batchId)!.minus(take));
      remaining = remaining.minus(take);
    }
    const uncovered = remaining.gt(0) ? remaining : new D(0);
    // What the batches with stock cannot cover is costed at the last of them
    if (uncovered.gt(0)) amount = amount.plus(uncovered.times(walk[walk.length - 1].costRate));
    // To the view's own precision (cost_rate is Decimal(12,4))
    return { cost: amount.div(quantity).toDecimalPlaces(4), uncovered };
  });
}

/** Each line's cost (walkLines); null for a line no batch with stock can serve, which the caller costs at the item's last cost. */
export function batchLineCosts(lines: CostLine[], batches: BatchCost[], today: string, held?: ReadonlyMap<string, Decimal>): Array<Decimal | null> {
  return walkLines(lines, batches, today, held).map((w) => w.cost);
}

/**
 * How much of each line the batches with enough days left cannot cover, beyond what plain stock leaves short: the shelf life the
 * customer asks for takes it out of reach (an instant counter sale is refused for it). 0 without a minimum.
 */
export function shelfShortfall(lines: CostLine[], batches: BatchCost[], today: string, held?: ReadonlyMap<string, Decimal>): Decimal[] {
  const withMinimum = walkLines(lines, batches, today, held);
  const anyBatch = walkLines(lines.map((l) => ({ ...l, choice: { chosenBatchId: l.choice?.chosenBatchId ?? null, minShelfLifeDays: 0 } })), batches, today, held);
  return withMinimum.map((w, i) => D.max(w.uncovered.minus(anyBatch[i].uncovered), 0));
}

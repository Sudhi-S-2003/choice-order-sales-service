import { PrismaClient, OrderStatus, CreditStatus, OrderPriority, DiscrepancyReason, Prisma, SalesChannel } from '@prisma/client';
import { lineAmounts, orderTotals } from '../src/common/utils/gst-calc.util';
import { COMPANIES, seriesPrefixFor } from '../src/common/constants/business.constants';
import { pricingDefaults } from '../src/modules/orders/price-check';
import { businessDateOf, toDbDate } from '../src/common/utils/date.util';

const prisma = new PrismaClient();

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

// Item facts for pricing the demo lines; the live catalog is read from inventory-godown-service (v_catalog_items)
const catalog = [
  { id: 'item-ctl1001', sku: 'CTL1001', name: 'Chicken Breast Boneless 2kg', primaryUom: 'Pack', hsnCode: '02071200', gstRate: 5, mrp: 680 },
  { id: 'item-fm110', sku: 'FM110', name: 'Fresh Milk Toned 500ml', primaryUom: 'Pack', hsnCode: '04012000', gstRate: 0, mrp: 15 },
  { id: 'item-2m771', sku: '2M771', name: 'Basmati Rice Premium 5kg', primaryUom: 'Pack', hsnCode: '10063020', gstRate: 5, mrp: 285 },
  { id: 'item-oil220', sku: 'OIL220', name: 'Sunflower Oil 15L Tin', primaryUom: 'Nos', hsnCode: '15121110', gstRate: 5, mrp: 2450 },
  { id: 'item-chs310', sku: 'CHS310', name: 'Mozzarella Cheese Block 2kg', primaryUom: 'Pack', hsnCode: '04069000', gstRate: 12, mrp: 1180 },
  { id: 'item-sau415', sku: 'SAU415', name: 'Tomato Ketchup 1kg Pouch', primaryUom: 'Pack', hsnCode: '21032000', gstRate: 12, mrp: 140 },
];
const byId = new Map(catalog.map((c) => [c.id, c]));

interface SeedLine {
  id: string;
  itemId: string;
  godownId: string;
  qty: number;
  price: number;
  verifiedQty?: number;
  discrepancy?: { reason: DiscrepancyReason; notes: string };
}

interface SeedOrder {
  id: string;
  companyId?: string; // CTL when absent
  channel?: SalesChannel; // Institutional when absent
  sisterCompany?: string;
  orderNo: string;
  customerId: string;
  customerName: string;
  customerGstin: string | null;
  status: OrderStatus;
  priority?: OrderPriority;
  paymentMode: string;
  priceLevel: string;
  deliveryRequired?: boolean;
  createdAt: Date;
  lines: SeedLine[];
  extra?: Partial<Prisma.SalesOrderUncheckedCreateInput>;
}

const orders: SeedOrder[] = [
  {
    id: 'ord-2026-0001',
    orderNo: 'ORD-2026-0001',
    customerId: 'cust-002',
    customerName: 'ABC Food Services',
    customerGstin: '32AAJFO9812K1ZZ',
    status: OrderStatus.CREDIT_HOLD,
    priority: OrderPriority.URGENT,
    paymentMode: 'CREDIT',
    priceLevel: 'CASH_AND_CARRY',
    createdAt: daysAgo(0),
    lines: [
      { id: 'oi-001', itemId: 'item-ctl1001', godownId: 'gdn-chk', qty: 12, price: 620 },
      { id: 'oi-002', itemId: 'item-ctl1001', godownId: 'gdn-wm', qty: 5, price: 620 },
    ],
    extra: {
      creditStatus: CreditStatus.BLOCKED,
      creditReasons: ['₹1,40,000.00 overdue, oldest 8 days past due', 'Outstanding ₹5,03,067.00 exceeds credit limit ₹5,00,000.00'],
      creditRequestNote: 'Weekend banquet order; customer promised payment on Friday',
    },
  },
  {
    id: 'ord-2026-0002',
    orderNo: 'ORD-2026-0002',
    customerId: 'cust-001',
    customerName: 'Hotel Royal Suites',
    customerGstin: '32AABCR1234F1Z1',
    status: OrderStatus.PENDING_INVENTORY,
    paymentMode: 'CREDIT',
    priceLevel: 'INSTITUTIONAL',
    createdAt: daysAgo(0),
    lines: [
      { id: 'oi-003', itemId: 'item-oil220', godownId: 'gdn-chk', qty: 4, price: 2280 },
      { id: 'oi-004', itemId: 'item-2m771', godownId: 'gdn-chk', qty: 10, price: 262 },
    ],
    extra: { creditStatus: CreditStatus.APPROVED },
  },
  {
    id: 'ord-2026-0003',
    orderNo: 'ORD-2026-0003',
    customerId: 'cust-003',
    customerName: 'Fresh Mart Supermarket',
    customerGstin: '32AAFFM4567C1ZK',
    status: OrderStatus.DISCREPANCY_FLAGGED,
    paymentMode: 'CREDIT',
    priceLevel: 'RETAIL',
    createdAt: daysAgo(1),
    lines: [
      { id: 'oi-005', itemId: 'item-chs310', godownId: 'gdn-wm', qty: 6, price: 1095, verifiedQty: 4, discrepancy: { reason: DiscrepancyReason.DAMAGED, notes: '2 blocks with torn vacuum seal' } },
      { id: 'oi-006', itemId: 'item-sau415', godownId: 'gdn-wm', qty: 24, price: 128, verifiedQty: 24 },
    ],
    extra: {
      creditStatus: CreditStatus.APPROVED,
      inventoryCheckerId: 'usr-manoj',
      discrepancyNote: 'CHS310: 4/6 (DAMAGED)',
      discrepancyFlaggedAt: daysAgo(0),
    },
  },
  {
    id: 'ord-2026-0004',
    orderNo: 'ORD-2026-0004',
    customerId: 'cust-005',
    customerName: 'Malabar Caterers',
    customerGstin: '32AAHCM7788D1Z9',
    status: OrderStatus.VERIFIED,
    paymentMode: 'UPI',
    priceLevel: 'INSTITUTIONAL',
    createdAt: daysAgo(1),
    lines: [{ id: 'oi-007', itemId: 'item-2m771', godownId: 'gdn-chk', qty: 20, price: 255, verifiedQty: 20 }],
    extra: { creditStatus: CreditStatus.APPROVED, inventoryCheckerId: 'usr-manoj' },
  },
  {
    id: 'ord-2026-0005',
    orderNo: 'ORD-2026-0005',
    customerId: 'cust-001',
    customerName: 'Hotel Royal Suites',
    customerGstin: '32AABCR1234F1Z1',
    status: OrderStatus.DELIVERED,
    paymentMode: 'CREDIT',
    priceLevel: 'INSTITUTIONAL',
    createdAt: daysAgo(3),
    lines: [{ id: 'oi-008', itemId: 'item-ctl1001', godownId: 'gdn-chk', qty: 10, price: 580, verifiedQty: 10 }],
    extra: {
      creditStatus: CreditStatus.APPROVED,
      invoiceNo: 'CW-05601/26-27',
      invoicedAt: daysAgo(2),
      deliveryTripId: 'trip-0041',
      tripDriverId: 'usr-suresh',
      deliveredByDriverId: 'usr-suresh',
      deliveredAt: daysAgo(2),
      podReceiverName: 'Front office store',
    },
  },
  {
    id: 'ord-2026-0006',
    orderNo: 'ORD-2026-0006',
    customerId: 'cust-006',
    customerName: 'Cash Sales - Walk-in Counter',
    customerGstin: null,
    channel: SalesChannel.RETAIL,
    status: OrderStatus.COMPLETED_COUNTER,
    paymentMode: 'CASH',
    priceLevel: 'CASH_AND_CARRY',
    deliveryRequired: false,
    createdAt: daysAgo(0),
    lines: [
      { id: 'oi-009', itemId: 'item-fm110', godownId: 'gdn-chk', qty: 2, price: 14.4, verifiedQty: 2 },
      { id: 'oi-010', itemId: 'item-2m771', godownId: 'gdn-chk', qty: 1, price: 257.14, verifiedQty: 1 },
    ],
    extra: {
      creditStatus: CreditStatus.APPROVED,
      invoiceNo: 'CR-03008/26-27',
      receiptNo: 'RCT-00001/26-27',
      paymentComponents: [{ mode: 'CASH', amount: 299, reference: null }],
      cashTendered: 300,
      changeReturned: 1,
      completedAt: daysAgo(0),
      invoicedAt: daysAgo(0),
    },
  },
  // A sale to the sister company: shows on Food Solutions' Incoming through v_sister_invoices
  {
    id: 'ord-2026-0007',
    orderNo: 'ORD-2026-0007',
    sisterCompany: 'FS',
    customerId: 'cust-sister-fs',
    customerName: 'Food Solutions (sister company)',
    customerGstin: '32AAJFF1122K1ZT',
    status: OrderStatus.DELIVERED,
    paymentMode: 'CREDIT',
    priceLevel: 'CASH_AND_CARRY',
    createdAt: daysAgo(5),
    lines: [{ id: 'oi-011', itemId: 'item-ctl1001', godownId: 'gdn-wm', qty: 5, price: 620, verifiedQty: 5 }],
    extra: {
      creditStatus: CreditStatus.APPROVED,
      invoiceNo: 'CW-05696/26-27',
      invoicedAt: daysAgo(4),
      deliveryTripId: 'trip-0042',
      tripDriverId: 'usr-suresh',
      deliveredByDriverId: 'usr-suresh',
      deliveredAt: daysAgo(4),
      podReceiverName: 'Food Solutions stores',
    },
  },
  // Food Solutions book: its own order numbers and godown
  {
    id: 'ord-fs-2026-0001',
    companyId: 'FS',
    orderNo: 'ORD-2026-0001',
    customerId: 'cust-101',
    customerName: 'Hotel Kovalam Sands',
    customerGstin: '32AAHFK5101M1ZJ',
    status: OrderStatus.VERIFIED,
    paymentMode: 'CREDIT',
    priceLevel: 'CASH_AND_CARRY',
    createdAt: daysAgo(1),
    lines: [{ id: 'oi-101', itemId: 'item-sau415', godownId: 'gdn-ptt', qty: 12, price: 128, verifiedQty: 12 }],
    extra: { creditStatus: CreditStatus.APPROVED, inventoryCheckerId: 'usr-manoj' },
  },
];

async function main() {
  console.log('Starting database seed for order-sales-service...');


  for (const o of orders) {
    const companyId = o.companyId ?? 'CTL';
    const channel = o.channel ?? SalesChannel.INSTITUTIONAL;
    const a2Fields = {
      companyId,
      channel,
      seriesPrefix: seriesPrefixFor(companyId, channel),
      sisterCompany: o.sisterCompany ?? null,
    };

    if (await prisma.salesOrder.findUnique({ where: { id: o.id } })) {
      // Older seeds numbered CTL on the FS series and called its second godown gdn-ptt
      await prisma.salesOrder.update({
        where: { id: o.id },
        data: { ...a2Fields, ...(o.extra?.invoiceNo ? { invoiceNo: o.extra.invoiceNo } : {}) },
      });
      for (const l of o.lines) {
        await prisma.orderItem.update({ where: { id: l.id }, data: { godownId: l.godownId } });
      }
      continue;
    }

    const priced = o.lines.map((l) => ({ l, amounts: lineAmounts(l.qty, l.price, byId.get(l.itemId)!.gstRate, false) }));
    const totals = orderTotals(priced.map((p) => p.amounts));
    const reserved = !['DRAFT', 'COMPLETED_COUNTER', 'DELIVERED'].includes(o.status);

    await prisma.salesOrder.create({
      data: {
        id: o.id,
        ...a2Fields,
        orderNo: o.orderNo,
        customerId: o.customerId,
        customerName: o.customerName,
        customerGstin: o.customerGstin,
        billingAgentId: 'usr-anjali',
        billingOwnerId: 'usr-anjali',
        priceLevel: o.priceLevel,
        status: o.status,
        priority: o.priority ?? OrderPriority.STANDARD,
        deliveryRequired: o.deliveryRequired ?? true,
        placeOfSupply: '32',
        isInterState: false,
        ...totals,
        paymentMode: o.paymentMode,
        // Charged to account at release, as the demo: a credit order waiting in the godown owes nothing yet
        creditAmount: o.paymentMode === 'CREDIT' && o.extra?.invoiceNo ? totals.grandTotal : 0,
        releasedAt: o.extra?.invoiceNo ? o.createdAt : null,
        amountReceived: o.status === OrderStatus.COMPLETED_COUNTER ? totals.grandTotal : 0,
        createdAt: o.createdAt,
        // The invoice's business date (P9), set with invoicedAt as the invoicing code sets it
        ...(o.extra?.invoicedAt ? { invoiceDate: toDbDate(businessDateOf(o.extra.invoicedAt as Date)) } : {}),
        ...o.extra,
        items: {
          create: priced.map(({ l, amounts }) => {
            const item = byId.get(l.itemId)!;
            return {
              id: l.id,
              itemId: item.id,
              sku: item.sku,
              itemName: item.name,
              uom: item.primaryUom,
              hsnCode: item.hsnCode,
              godownId: l.godownId,
              requestedQty: l.qty,
              verifiedQty: l.verifiedQty ?? null,
              unitPrice: l.price,
              gstRate: item.gstRate,
              ...amounts,
              isDiscrepancy: !!l.discrepancy,
              discrepancyReason: l.discrepancy?.reason ?? null,
              discrepancyNotes: l.discrepancy?.notes ?? null,
              reservedQty: reserved ? l.qty : 0,
            };
          }),
        },
        // The stage times: sent to the godown when raised, checked half an hour later
        ...(o.status === OrderStatus.DRAFT ? {} : { submittedAt: o.createdAt }),
        ...(o.extra?.inventoryCheckerId ? { verifiedAt: new Date(o.createdAt.getTime() + 30 * 60 * 1000) } : {}),
        // Who checked the pick, as the godown's result writes it
        ...(o.extra?.inventoryCheckerId ? { checks: { create: [{ userId: o.extra.inventoryCheckerId as string, companyId, createdAt: o.createdAt }] } } : {}),
        auditLogs: {
          create: [{ fromStatus: OrderStatus.DRAFT, toStatus: o.status, actorId: 'usr-anjali', actorRole: 'BILLING', note: 'Seeded demo order', timestamp: o.createdAt }],
        },
      },
    });

    if (o.status === OrderStatus.CREDIT_HOLD) {
      await prisma.creditOverride.create({
        data: {
          companyId,
          orderId: o.id,
          customerId: o.customerId,
          orderAmount: totals.grandTotal,
          reasons: (o.extra?.creditReasons as string[]) ?? [],
          requestNote: (o.extra?.creditRequestNote as string) ?? null,
          requestedBy: 'usr-anjali',
        },
      });
    }
  }
  console.log(`Seeded ${orders.length} demo sales orders`);

  // A claim tag on a delivered sale's line (release 0.1.0 A10): the chicken on CW-05601/26-27, from procurement's demo poultry
  // supplier. Keyed by the line's id, as every line tag is. No brand: a tag names its brand by inventory's id (P6 M6), and the
  // brands inventory's seed makes have generated ids
  const tagged = await prisma.salesOrder.findUnique({ where: { id: 'ord-2026-0005' }, select: { companyId: true, invoiceDate: true } });
  if (tagged?.invoiceDate) {
    await prisma.orderClaim.upsert({
      where: { id: 'oi-008' },
      update: {},
      create: {
        id: 'oi-008',
        orderId: 'ord-2026-0005',
        orderItemId: 'oi-008',
        companyId: tagged.companyId,
        invoiceDate: tagged.invoiceDate,
        brandId: null,
        brand: null,
        supplierId: 'sup-001',
        supplierName: 'Kerala Cold Chain Poultry (DEMO)',
        expectedAmount: 450,
        note: 'Scheme: 7.5% back on the November lot',
        taggedBy: 'usr-anjali',
        taggedAt: daysAgo(1),
      },
    });
  }

  // The price rules each company starts with (a missing row means the same defaults)
  for (const companyId of COMPANIES) {
    const d = pricingDefaults(companyId);
    await prisma.pricingSettings.upsert({
      where: { companyId },
      update: {},
      create: {
        companyId,
        rateCutHoldPct: d.rateCutHoldPct,
        minMarginPct: d.minMarginPct,
        discountLimitAmount: d.discountLimitAmount,
        discountLimitPct: d.discountLimitPct,
        discountLedger: d.discountLedger,
        freightLedger: d.freightLedger,
      },
    });
  }

  // Keep the order series ahead of the seeded orders; invoice series live in compliance-einvoice-service
  const sequences = [
    { key: 'ORD:CTL:2026', lastValue: 7 },
    { key: 'ORD:FS:2026', lastValue: 1 },
  ];
  for (const s of sequences) {
    await prisma.documentSequence.upsert({ where: { key: s.key }, update: {}, create: s });
  }

  console.log('order-sales-service seed completed successfully!');
}

// Demo data. A real deployment never loads it: the test server opts in by name
if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SEED !== 'true') {
  console.error('Refused: this seed loads demo data and NODE_ENV=production. Set ALLOW_DEMO_SEED=true only on a test server.');
  process.exit(1);
}

main()
  .catch((e) => {
    console.error('Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

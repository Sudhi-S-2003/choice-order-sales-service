import { PriceLevelRow } from '../src/infrastructure/readers/inventory-reader.service';

/** The levels every company starts with (inventory's BASE_PRICE_LEVELS), no fallback between them: what a fake reader answers. */
export const BASE_LEVELS = new Map<string, PriceLevelRow>(
  (
    [
      ['INSTITUTIONAL', 'Institutional'],
      ['CASH_AND_CARRY', 'Cash & Carry'],
      ['RETAIL', 'Retail'],
      ['LULU', 'Lulu (S)'],
      ['MRP', 'MRP'],
    ] as const
  ).map(([code, name]) => [code, { code, name, kind: code === 'MRP' ? 'MRP' : 'LIST', fallbackCode: null, active: true }]),
);

/** A customer with no price of its own and no rule. */
export const NO_PRICES = async () => ({ prices: new Map(), rules: [] });

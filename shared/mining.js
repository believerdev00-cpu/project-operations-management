// The mining form's figures, shared by the server, the screen and the Excel
// export so all three work profit out the same way.
//
// The form, in the order the business asked for it: Date, Buying cost, Selling
// cost, Operations cost, Taxes, Transportation, Profit, Remarks. Profit is the
// only figure nobody types: Selling − Buying − Operations − Taxes −
// Transportation.

export const MINING_AMOUNT_FIELDS = ['buyingCost', 'sellingCost', 'operationsCost', 'taxes', 'transportation'];

const toCents = (value) => Math.round((Number(value) || 0) * 100);

export function miningProfit(record) {
  if (!record) return 0;
  const cents = toCents(record.sellingCost) - toCents(record.buyingCost) - toCents(record.operationsCost)
    - toCents(record.taxes) - toCents(record.transportation);
  return cents / 100;
}

// Totals of a list of records, profit included, added in cents so a column of
// .01s never drifts.
export function miningTotals(records) {
  const totals = { buyingCost: 0, sellingCost: 0, operationsCost: 0, taxes: 0, transportation: 0 };
  for (const record of records || []) {
    for (const field of MINING_AMOUNT_FIELDS) totals[field] += toCents(record[field]);
  }
  for (const field of MINING_AMOUNT_FIELDS) totals[field] /= 100;
  return { ...totals, profit: miningProfit(totals), count: (records || []).length };
}

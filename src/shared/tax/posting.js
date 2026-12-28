const {
  moneyToMinorUnits,
  minorUnitsToMoney,
  applyRecoverablePercent,
} = require('./taxMath');

// Compatibility helper for consumers that still expect a Number at the API/UI
// boundary. All aggregation in this module is performed in integer minor units.
function round2(n) {
  return Number(minorUnitsToMoney(moneyToMinorUnits(n)));
}

function emptyMinorBuckets() {
  return {
    recoverable: 0n,
    nonRecoverable: 0n,
    withholding: 0n,
    reverseCharge: 0n,
    total: 0n,
  };
}

function bucketsToNumbers(buckets) {
  return Object.fromEntries(
    Object.entries(buckets).map(([key, value]) => [key, Number(minorUnitsToMoney(value))])
  );
}

function bucketsToStrings(buckets) {
  return Object.fromEntries(
    Object.entries(buckets).map(([key, value]) => [key, minorUnitsToMoney(value)])
  );
}

/**
 * Tax packs store withholding lines with direction `withholding`, which does not
 * say who withholds. Callers that post to the ledger pass `side`: on a purchase
 * we withhold from the supplier (payable), on a sale the customer withholds from
 * us (receivable).
 */
function resolveWithholdingDirection(direction, side) {
  if (direction === 'input' || direction === 'output') return direction;
  return side === 'purchase' ? 'input' : 'output';
}

function summarizeLineTaxDetails(lines = [], { side = null } = {}) {
  const minor = {
    totalTax: 0n,
    recoverableInputTax: 0n,
    nonRecoverableInputTax: 0n,
    reverseChargeTax: 0n,
    outputTax: 0n,
    withholdingReceivable: 0n,
    withholdingPayable: 0n,
  };
  const byPostingAccountMinor = new Map();
  const byLineId = new Map();
  const byLineIdExact = new Map();

  for (const line of lines) {
    const details = Array.isArray(line.taxDetails) ? line.taxDetails : [];
    const buckets = emptyMinorBuckets();

    for (const d of details) {
      const taxAmount = d.taxAmount ?? d.tax_amount ?? 0;
      const taxMinor = moneyToMinorUnits(taxAmount);
      const recoverablePercent = d.recoverablePercent ?? d.recoverable_percent ?? 1;
      const postingAccountId = d.postingAccountId || d.posting_account_id || null;
      const taxType = d.taxType || d.tax_type || null;
      const isWithholding = String(taxType || '').toUpperCase() === 'WITHHOLDING';
      const direction = isWithholding ? resolveWithholdingDirection(d.direction, side) : d.direction || null;
      const reverseCharge = d.reverseCharge === true || d.reverse_charge === true;
      const recovery = applyRecoverablePercent(taxAmount, recoverablePercent);
      const recoverableMinor = moneyToMinorUnits(recovery.recoverableAmount);
      const nonRecoverableMinor = moneyToMinorUnits(recovery.nonRecoverableAmount);

      minor.totalTax += taxMinor;
      buckets.total += taxMinor;
      // Withholding is a settlement deduction, never part of the cost or revenue.
      if (!isWithholding) {
        buckets.recoverable += recoverableMinor;
        buckets.nonRecoverable += nonRecoverableMinor;
      }

      if (direction === 'output' && !isWithholding) minor.outputTax += taxMinor;
      if (direction === 'input' && !isWithholding) {
        minor.recoverableInputTax += recoverableMinor;
        minor.nonRecoverableInputTax += nonRecoverableMinor;
      }
      if (reverseCharge) {
        minor.reverseChargeTax += taxMinor;
        buckets.reverseCharge += taxMinor;
      }
      if (isWithholding && direction === 'input') {
        minor.withholdingPayable += taxMinor;
        buckets.withholding += taxMinor;
      }
      if (isWithholding && direction === 'output') {
        minor.withholdingReceivable += taxMinor;
        buckets.withholding += taxMinor;
      }

      if (postingAccountId) {
        byPostingAccountMinor.set(
          postingAccountId,
          (byPostingAccountMinor.get(postingAccountId) || 0n) + taxMinor
        );
      }
    }

    byLineId.set(line.id, bucketsToNumbers(buckets));
    byLineIdExact.set(line.id, bucketsToStrings(buckets));
  }

  const byPostingAccount = new Map(
    Array.from(byPostingAccountMinor.entries()).map(([accountId, value]) => [
      accountId,
      Number(minorUnitsToMoney(value)),
    ])
  );

  return {
    // Legacy presentation-compatible Number fields. New accounting decisions should use `exact` below.
    totalTax: Number(minorUnitsToMoney(minor.totalTax)),
    recoverableInputTax: Number(minorUnitsToMoney(minor.recoverableInputTax)),
    nonRecoverableInputTax: Number(minorUnitsToMoney(minor.nonRecoverableInputTax)),
    reverseChargeTax: Number(minorUnitsToMoney(minor.reverseChargeTax)),
    outputTax: Number(minorUnitsToMoney(minor.outputTax)),
    withholdingReceivable: Number(minorUnitsToMoney(minor.withholdingReceivable)),
    withholdingPayable: Number(minorUnitsToMoney(minor.withholdingPayable)),
    byPostingAccount,
    byLineId,
    exact: {
      totalTax: minorUnitsToMoney(minor.totalTax),
      recoverableInputTax: minorUnitsToMoney(minor.recoverableInputTax),
      nonRecoverableInputTax: minorUnitsToMoney(minor.nonRecoverableInputTax),
      reverseChargeTax: minorUnitsToMoney(minor.reverseChargeTax),
      outputTax: minorUnitsToMoney(minor.outputTax),
      withholdingReceivable: minorUnitsToMoney(minor.withholdingReceivable),
      withholdingPayable: minorUnitsToMoney(minor.withholdingPayable),
      byPostingAccount: new Map(Array.from(byPostingAccountMinor.entries()).map(([accountId, value]) => [accountId, minorUnitsToMoney(value)])),
      byLineId: byLineIdExact,
    },
  };
}

module.exports = {
  round2,
  summarizeLineTaxDetails,
};

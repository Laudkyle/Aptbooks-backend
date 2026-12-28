const { AppError } = require('../../../shared/errors/AppError');
const { moneyUnits, moneyStringFromUnits, absUnits } = require('../../../shared/utils/financialMath');

const min = (a, b) => (a < b ? a : b);
const positive = (units) => (units > 0n ? units : 0n);

/**
 * What earlier revaluations and impairments of an asset left behind: the surplus still held
 * in the revaluation reserve, and the losses charged to profit or loss. Events saved before
 * the split was recorded went wholly to the reserve (revaluation) or to profit or loss
 * (impairment).
 */
async function loadRevaluationHistory({ orgId, assetId, client }) {
  const { rows } = await client.query(
    `SELECT event_type, payload_json FROM asset_events
      WHERE organization_id=$1 AND asset_id=$2 AND event_type IN ('revaluation','impairment')
      ORDER BY created_at, id`, [orgId, assetId]);
  let surplus = 0n;
  let losses = 0n;
  for (const { event_type: type, payload_json: payload } of rows) {
    if (type === 'revaluation') {
      const delta = payload?.delta != null ? moneyUnits(payload.delta) : moneyUnits(payload?.newValue || '0') - moneyUnits(payload?.priorValue || '0');
      const profitLoss = moneyUnits(payload?.profitLossChange || '0');
      surplus += delta - profitLoss;
      losses -= profitLoss;
    } else {
      const fromReserve = moneyUnits(payload?.fromReserve || '0');
      surplus -= fromReserve;
      losses += moneyUnits(payload?.impairmentAmount || '0') - fromReserve;
    }
  }
  return { surplus: positive(surplus), losses: positive(losses) };
}

/**
 * IAS 16.39: an increase goes to the reserve, after reversing losses once charged to profit or loss.
 * IAS 16.40: a decrease uses up the asset's own surplus; the rest is a loss.
 */
function splitRevaluation({ deltaUnits, history }) {
  const profitLoss = deltaUnits > 0n
    ? min(deltaUnits, history.losses)
    : deltaUnits + min(-deltaUnits, history.surplus);
  return { profitLoss, reserve: deltaUnits - profitLoss };
}

function signedLine(accountId, units, description) {
  const amount = moneyStringFromUnits(absUnits(units));
  return units > 0n
    ? { accountId, debit: '0.00', credit: amount, description }
    : { accountId, debit: amount, credit: '0.00', description };
}

function revaluationLines({ deltaUnits, history, assetAccountId, reserveAccountId, profitLossAccountId }) {
  const { profitLoss, reserve } = splitRevaluation({ deltaUnits, history });
  if (profitLoss !== 0n && !profitLossAccountId) {
    throw new AppError(422, profitLoss < 0n
      ? `Choose a profit or loss account: ${moneyStringFromUnits(-profitLoss)} of this decrease is more than the surplus held for this asset (IAS 16)`
      : `Choose a profit or loss account: ${moneyStringFromUnits(profitLoss)} of this increase reverses an earlier loss on this asset (IAS 16)`);
  }
  const lines = [signedLine(assetAccountId, -deltaUnits, deltaUnits > 0n ? 'Asset revaluation increase' : 'Asset revaluation decrease')];
  if (reserve !== 0n) lines.push(signedLine(reserveAccountId, reserve, reserve > 0n ? 'Revaluation reserve' : 'Revaluation reserve decrease'));
  if (profitLoss !== 0n) lines.push(signedLine(profitLossAccountId, profitLoss, profitLoss > 0n ? 'Reversal of earlier loss' : 'Revaluation loss'));
  return { lines, profitLoss };
}

/** The reserve account that holds an asset's surplus, taken from its latest revaluation journal. */
async function findReserveAccount({ orgId, assetId, client }) {
  const { rows } = await client.query(
    `SELECT l.account_id
       FROM asset_events e
       JOIN journal_entries j ON j.id=(e.payload_json->>'journalId')::uuid AND j.organization_id=e.organization_id
       JOIN journal_entry_lines l ON l.journal_entry_id=j.id AND l.description LIKE 'Revaluation reserve%'
      WHERE e.organization_id=$1 AND e.asset_id=$2 AND e.event_type='revaluation'
      ORDER BY e.created_at DESC LIMIT 1`, [orgId, assetId]);
  return rows[0]?.account_id || null;
}

/** IAS 36.60-61: an impairment first uses up the surplus of a revalued asset; the rest is a loss. */
async function impairmentLines({ orgId, assetId, client, amountUnits, assetAccountId, lossAccountId }) {
  const history = await loadRevaluationHistory({ orgId, assetId, client });
  const reserveAccountId = history.surplus > 0n ? await findReserveAccount({ orgId, assetId, client }) : null;
  const fromReserve = reserveAccountId ? min(amountUnits, history.surplus) : 0n;
  const lines = [];
  if (fromReserve > 0n) lines.push(signedLine(reserveAccountId, -fromReserve, 'Revaluation reserve decrease'));
  if (amountUnits > fromReserve) lines.push(signedLine(lossAccountId, fromReserve - amountUnits, 'Impairment loss'));
  lines.push(signedLine(assetAccountId, amountUnits, 'Asset impairment'));
  return { lines, fromReserve };
}

module.exports = { loadRevaluationHistory, revaluationLines, impairmentLines };

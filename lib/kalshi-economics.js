'use strict';

/** Kalshi maker coefficient (PDF): fees = round_up(M × 0.0175 × C × P × (1−P)) */
const MAKER_FEE_RATE = 0.0175;

/**
 * Kalshi taker fee: round_up(M × 0.07 × C × P × (1−P)) to the nearest cent.
 * (Paper ledger uses whole-cent rounding for cash conservation simplicity.)
 */
function estimateTakerFeeDollars(price, contracts, rate = 0.07, multiplier = 1) {
  if (!Number.isFinite(price) || price < 0 || price > 1 || !Number.isFinite(contracts) || contracts <= 0) return Infinity;
  return Math.ceil(rate * multiplier * contracts * price * (1 - price) * 100 - 1e-10) / 100;
}

/**
 * Kalshi maker fee: round_up(M × 0.0175 × C × P × (1−P)).
 *
 * Default M=0 for most series including KXBTC15M (PDF maker default M=0;
 * KXBTC15M absent from fee-schedule exceptions across all pages; series
 * metadata fee_type=quadratic). Listed exceptions use M=1.
 * Configurable via KALSHI_MAKER_FEE_MULTIPLIER.
 *
 * Rounding: round up to a centicent ($0.0001) per Kalshi PDF. When M=0 the
 * fee is exactly $0.
 *
 * @see https://kalshi.com/docs/kalshi-fee-schedule.pdf
 * @see https://kalshi.com/fee-schedule
 */
function estimateMakerFeeDollars(price, contracts, multiplier = 0, rate = MAKER_FEE_RATE) {
  if (!Number.isFinite(price) || price < 0 || price > 1
    || !Number.isFinite(contracts) || contracts <= 0) return 0;
  const m = Number(multiplier);
  if (!(m > 0) || !(rate > 0)) return 0;
  const raw = m * rate * contracts * price * (1 - price);
  // Round up to nearest centicent ($0.0001), matching Kalshi's schedule wording.
  return Math.ceil(raw * 10000 - 1e-12) / 10000;
}
function expectedValuePerContract(probability, price, feePerContract = 0) {
  if (![probability, price, feePerContract].every(Number.isFinite) || probability < 0 || probability > 1 || price < 0 || price > 1) return -Infinity;
  return probability - price - feePerContract;
}
function kellyBankrollFraction(probability, price, feePerContract = 0, fraction = 0.08) {
  if (![probability, price, feePerContract, fraction].every(Number.isFinite) ||
      probability <= 0 || probability >= 1 || price <= 0 || price >= 1 || feePerContract < 0 || fraction <= 0) return 0;
  const risk = price + feePerContract;
  const winProfit = 1 - price - feePerContract;
  if (risk <= 0 || winProfit <= 0) return 0;
  const fullKelly = probability - (1 - probability) * risk / winProfit;
  return Math.max(0, Math.min(0.25, fullKelly * fraction));
}
function sizeContracts(probability, price, bankroll, maxPositionDollars, feeRate = 0.07, feeMultiplier = 1, kellyFraction = 0.08) {
  if (![probability, price, bankroll, maxPositionDollars].every(Number.isFinite) || price <= 0 || price >= 1 || bankroll <= 0 || maxPositionDollars <= 0) return 0;
  const oneFee = estimateTakerFeeDollars(price, 1, feeRate, feeMultiplier);
  const fraction = kellyBankrollFraction(probability, price, oneFee, kellyFraction);
  const budget = Math.min(bankroll * fraction, maxPositionDollars, bankroll);
  let count = Math.floor(budget / (price + oneFee));
  while (count > 0 && count * price + estimateTakerFeeDollars(price, count, feeRate, feeMultiplier) > budget) count--;
  return count;
}
module.exports = {
  estimateTakerFeeDollars,
  estimateMakerFeeDollars,
  expectedValuePerContract,
  kellyBankrollFraction,
  sizeContracts,
  MAKER_FEE_RATE,
};

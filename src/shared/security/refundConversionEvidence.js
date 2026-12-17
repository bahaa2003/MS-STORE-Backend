'use strict';
// Evidence-only calculation. This is deliberately not wired into any refund
// endpoint until order anchors, reconciliation and transactional writes exist.
const mongoose = require('mongoose');
const { User } = require('../../modules/users/user.model');
const { Order } = require('../../modules/orders/order.model');
const { history } = require('./currencyConversionJournal');
const { BusinessRuleError } = require('../errors/AppError');
const invalid = () => new BusinessRuleError('Refund conversion evidence requires authorized reconciliation.', 'REFUND_CONVERSION_RECONCILIATION_REQUIRED');
const money = value => typeof value === 'string' && /^(?:0|[1-9]\d{0,13})(?:\.\d{1,2})?$/.test(value);
const rational = value => {
  if (typeof value !== 'string' || value.length > 80 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw invalid();
  const [whole, fraction = ''] = value.split('.'); const numerator = BigInt(whole + fraction); if (numerator <= 0n) throw invalid();
  return [numerator, 10n ** BigInt(fraction.length)];
};
const cents = value => { const [whole, fraction = ''] = value.split('.'); return BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2)); };
const checkedHistory = async (args, session) => {
  try { return await history(args, { session }); }
  catch (error) { if (error.code === 'CONVERSION_EVIDENCE_INVALID') throw invalid(); throw error; }
};
const resolve = async ({ orderId, originalAmount }, { session } = {}) => {
  if (!session?.inTransaction() || !mongoose.isValidObjectId(orderId) || !money(originalAmount)) throw invalid();
  const order = await Order.collection.findOne({ _id: new mongoose.Types.ObjectId(String(orderId)) }, { session });
  if (!order || !mongoose.isValidObjectId(order.userId) || !/^[A-Z]{3}$/.test(order.currency || '') || !Number.isSafeInteger(order.currencyConversionSequenceAtOrder) || order.currencyConversionSequenceAtOrder < 0) throw invalid();
  const account = await User.collection.findOne({ _id: order.userId }, { session });
  const anchor = account?.currencyConversionAnchor; const end = account?.currencyConversionSequence; const start = order.currencyConversionSequenceAtOrder;
  if (!anchor || anchor.sequence !== 0 || !/^[A-Z]{3}$/.test(anchor.currency || '') || !mongoose.isValidObjectId(anchor.approvedBy) || typeof anchor.evidenceId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(anchor.evidenceId) || !(anchor.approvedAt instanceof Date) || !Number.isFinite(anchor.approvedAt.getTime()) || !Number.isSafeInteger(end) || end < start || end > 1000 || end - start > 32 || !/^[A-Z]{3}$/.test(account.currency || '')) throw invalid();
  // Verify the original denomination against the anchored prefix; the order
  // sequence must be recorded atomically by the future order integration.
  if (start === 0) { if (order.currency !== anchor.currency) throw invalid(); }
  else await checkedHistory({ accountId: order.userId, fromSequence: 1, toSequence: start, fromCurrency: anchor.currency, toCurrency: order.currency }, session);
  if (start === end) {
    if (order.currency !== account.currency) throw invalid();
    const value = cents(originalAmount);
    return { amount: `${value / 100n}.${String(value % 100n).padStart(2, '0')}`, currency: account.currency, sequences: [] };
  }
  const records = await checkedHistory({ accountId: order.userId, fromSequence: start + 1, toSequence: end, fromCurrency: order.currency, toCurrency: account.currency }, session);
  // Retain the full rational value across the chain. Monetary amounts in the
  // existing wallet use two decimals; round only the final positive refund.
  const originalCents = cents(originalAmount);
  let numerator = originalCents, denominator = 1n;
  for (const record of records) {
    const [from, fromScale] = rational(record.fromRate); const [to, toScale] = rational(record.toRate);
    numerator *= fromScale * to; denominator *= from * toScale;
  }
  const amount = (numerator * 2n + denominator) / (denominator * 2n);
  // A non-zero obligation rounding below the ledger's minimum must be
  // reviewed, not marked refunded without a corresponding wallet credit.
  if ((originalCents > 0n && amount === 0n) || amount > 900000000000000n) throw invalid();
  return { amount: `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`, currency: account.currency, sequences: records.map(record => record.sequence) };
};
module.exports = { resolve };

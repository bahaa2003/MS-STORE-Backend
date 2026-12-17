'use strict';
// Internal, deliberately unmounted service. Refund/order/deposit integration,
// trusted anchor provisioning and production rollout are separate gates.
const mongoose = require('mongoose');
const Decimal = require('decimal.js');
const { User } = require('../../modules/users/user.model');
const { Currency } = require('../../modules/currency/currency.model');
const { Journal, append, history } = require('./currencyConversionJournal');
const tokens = require('./tokens');
const { AppError, AuthenticationError, AuthorizationError, BusinessRuleError, ConflictError, NotFoundError } = require('../errors/AppError');
const fields = ['walletBalance', 'creditLimit', 'creditUsed'];
const amountString = value => new Decimal(value).toFixed(2);
const badEvidence = () => new BusinessRuleError('Account conversion evidence requires reconciliation.', 'CONVERSION_EVIDENCE_INVALID');
const ensureIndexes = async () => {
  let indexes;
  try { indexes = await Journal.collection.indexes(); } catch (_) { throw new AppError('Conversion journal indexes are unavailable.', 503, 'CONVERSION_INDEX_UNAVAILABLE'); }
  const valid = (name, second) => indexes.some(index => index.name === name && index.unique === true && !index.sparse && !index.partialFilterExpression && Object.keys(index.key).length === 2 && index.key.accountId === 1 && index.key[second] === 1);
  if (!valid('conversion_account_sequence_unique', 'sequence') || !valid('conversion_account_operation_unique', 'operationId')) throw new AppError('Conversion journal indexes are unavailable.', 503, 'CONVERSION_INDEX_UNAVAILABLE');
};
const convert = async ({ accountId, targetCurrency, operationId, accessToken }, { session: outerSession } = {}) => {
  if (!mongoose.isValidObjectId(accountId) || typeof targetCurrency !== 'string' || !/^[A-Z]{3}$/.test(targetCurrency) || typeof operationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) throw new BusinessRuleError('Invalid conversion request.', 'CONVERSION_REQUEST_INVALID');
  let claims;
  try { claims = tokens.verify(accessToken, 'access'); } catch (_) { throw new AuthenticationError('Invalid session.'); }
  const actor = await User.findById(claims.id).select('role permissions status deletedAt sessionVersion isTwoFactorEnabled');
  tokens.validateUser(claims, actor);
  if (!actor || !['ADMIN', 'SUPERVISOR'].includes(actor.role) || !actor.isTwoFactorEnabled || claims.mfa !== true || (actor.role === 'SUPERVISOR' && (!actor.permissions.includes('MANAGE_USERS') || !actor.permissions.includes('MANAGE_WALLET')))) throw new AuthorizationError();
  if (Date.now() / 1000 - claims.auth_time > 300) throw new AppError('Recent authentication required.', 401, 'REAUTH_REQUIRED');
  await ensureIndexes();
  if (outerSession && !outerSession.inTransaction()) throw new BusinessRuleError('Active transaction required.', 'CONVERSION_TRANSACTION_REQUIRED');
  const session = outerSession || await mongoose.startSession(); let result;
  try {
    const perform = async () => {
      require('./emergency').assertExecutionAllowed();
      if (claims.exp <= Date.now() / 1000 || Date.now() / 1000 - claims.auth_time > 300) throw new AppError('Recent authentication required.', 401, 'REAUTH_REQUIRED');
      const liveActor = await User.collection.findOne({ _id: actor._id }, { session });
      tokens.validateUser(claims, liveActor);
      if (!liveActor || !liveActor.isTwoFactorEnabled || !['ADMIN', 'SUPERVISOR'].includes(liveActor.role) || (liveActor.role === 'SUPERVISOR' && (!Array.isArray(liveActor.permissions) || !liveActor.permissions.includes('MANAGE_USERS') || !liveActor.permissions.includes('MANAGE_WALLET')))) throw new AuthorizationError();
      const id = new mongoose.Types.ObjectId(String(accountId));
      const account = await User.collection.findOne({ _id: id }, { session });
      if (!account) throw new NotFoundError('User');
      if (liveActor.role === 'SUPERVISOR' && account.role !== 'CUSTOMER') throw new AuthorizationError();
      const prior = await Journal.findOne({ accountId: id, operationId }).session(session).lean();
      if (prior) {
        if (String(prior.actorId) !== String(actor._id) || prior.toCurrency !== targetCurrency) throw new ConflictError('Conversion operation ID already belongs to another request.');
        result = { idempotent: true, sequence: prior.sequence, fromCurrency: prior.fromCurrency, toCurrency: prior.toCurrency, before: prior.before, after: prior.after }; return;
      }
      if (!/^[A-Z]{3}$/.test(account.currency || '') || !fields.every(field => typeof account[field] === 'number' && Number.isFinite(account[field])) || account.creditLimit < 0 || account.creditUsed < 0) throw badEvidence();
      if (account.currency === targetCurrency) { result = { idempotent: true, noChange: true }; return; }
      // A write conflicts with concurrent revocation/permission changes. It is
      // rolled back with every failed conversion and does not alter credentials.
      const actorLock = await User.collection.updateOne({ _id: actor._id, sessionVersion: liveActor.sessionVersion, status: 'ACTIVE', isTwoFactorEnabled: true }, { $inc: { currencyConversionAuthRevision: 1 } }, { session });
      if (actorLock.matchedCount !== 1) throw new AuthenticationError('Session is no longer valid.');
      let anchor = account.currencyConversionAnchor;
      let sequence = account.currencyConversionSequence;
      let newAnchor;
      if (anchor === undefined && sequence === undefined) {
        if (await Journal.exists({ accountId: id }).session(session)) throw badEvidence();
        // This baseline describes only the current persisted account state at
        // conversion; it makes no claim about pre-existing financial history.
        newAnchor = { sequence: 0, currency: account.currency, approvedBy: actor._id, evidenceId: `conversion:${operationId}`.slice(0, 128), approvedAt: new Date(), scope: 'prospective' };
        anchor = newAnchor; sequence = 0;
      }
      if (!anchor || anchor.sequence !== 0 || !/^[A-Z]{3}$/.test(anchor.currency || '') || !mongoose.isValidObjectId(anchor.approvedBy) || typeof anchor.evidenceId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(anchor.evidenceId) || !(anchor.approvedAt instanceof Date) || !Number.isFinite(anchor.approvedAt.getTime())) throw badEvidence();
      if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= 1000) throw badEvidence();
      if (sequence === 0) {
        if (anchor.currency !== account.currency || await Journal.exists({ accountId: id }).session(session)) throw badEvidence();
      } else {
        await history({ accountId: id, fromSequence: 1, toSequence: sequence, fromCurrency: anchor.currency, toCurrency: account.currency }, { session });
      }
      // Real writes to rate documents establish write conflicts with concurrent
      // configuration changes; no timestamps or exchange-rate values change.
      const rateDocs = {};
      for (const code of [account.currency, targetCurrency].sort()) {
        const doc = await Currency.findOne({ code, isActive: true }).session(session).lean();
        if (!doc || typeof doc.platformRate !== 'number' || !Number.isFinite(doc.platformRate) || doc.platformRate <= 0) throw new BusinessRuleError('Currency rate is unavailable.', 'CONVERSION_RATE_INVALID');
        const lock = await Currency.collection.updateOne({ _id: doc._id, code, isActive: true, platformRate: doc.platformRate }, { $inc: { conversionRevision: 1 } }, { session });
        if (lock.matchedCount !== 1) throw new ConflictError('Currency configuration changed; retry.');
        rateDocs[code] = doc;
      }
      const fromRate = new Decimal(rateDocs[account.currency].platformRate); const toRate = new Decimal(rateDocs[targetCurrency].platformRate);
      const before = {}, after = {}, updated = {};
      for (const field of fields) {
        const value = new Decimal(account[field]);
        if (!value.mul(100).isInteger()) throw badEvidence();
        before[field] = amountString(value);
        // Preserve the established Number/toFixed conversion semantics,
        // including the existing behavior at binary floating-point ties.
        const converted = require('../utils/currencyMath').convertBalance(account[field], Number(fromRate), Number(toRate));
        if (!Number.isFinite(converted) || Math.abs(converted) > 9000000000000) throw badEvidence();
        after[field] = amountString(converted); updated[field] = converted;
      }
      const baselineFilter = newAnchor ? { currencyConversionAnchor: { $exists: false }, currencyConversionSequence: { $exists: false } } : { currencyConversionSequence: sequence };
      const change = await User.collection.updateOne({ _id: id, currency: account.currency, walletBalance: account.walletBalance, creditLimit: account.creditLimit, creditUsed: account.creditUsed, ...baselineFilter }, { $set: { ...updated, currency: targetCurrency, currencyConversionSequence: sequence + 1, ...(newAnchor ? { currencyConversionAnchor: newAnchor } : {}) } }, { session });
      if (change.matchedCount !== 1) throw new ConflictError('Account changed; retry conversion.');
      const journal = await append({ accountId: id, actorId: actor._id, operationId, sequence: sequence + 1, fromCurrency: account.currency, toCurrency: targetCurrency, fromRate: fromRate.toFixed(), toRate: toRate.toFixed(), before, after }, { session });
      // Insert directly in this transaction: unlike securityEvent.write, a
      // local audit failure must roll back this account only, not freeze all.
      const { Event } = require('./securityEvent');
      await Event.create([{ actorId: actor._id, actorRole: liveActor.role, action: 'CURRENCY_CONVERTED', outcome: 'SUCCESS', correlationId: require('node:crypto').randomUUID(), metadata: { accountId: id, operationId, sequence: journal.sequence, fromCurrency: account.currency, toCurrency: targetCurrency } }], { session });
      require('./emergency').assertExecutionAllowed();
      result = { idempotent: false, sequence: journal.sequence, fromCurrency: account.currency, toCurrency: targetCurrency, before, after };
    };
    if (outerSession) await perform();
    else await session.withTransaction(perform, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    return result;
  } finally { if (!outerSession) await session.endSession(); }
};
module.exports = { convert };

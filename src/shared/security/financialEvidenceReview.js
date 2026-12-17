'use strict';
// Durable non-financial review requests. Does not provision an anchor, settle a
// refund or assert that an evidence reference proves historical completeness.
const mongoose = require('mongoose');
const { User } = require('../../modules/users/user.model');
const tokens = require('./tokens');
const { AppError, AuthenticationError, AuthorizationError, BusinessRuleError, ConflictError } = require('../errors/AppError');
const schema = new mongoose.Schema({
  accountId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  orderId: { type: mongoose.Schema.Types.ObjectId, default: null, immutable: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, required: true, immutable: true },
  operationId: { type: String, required: true, immutable: true, match: /^[A-Za-z0-9._:-]{1,128}$/ },
  evidenceReference: { type: String, required: true, immutable: true, match: /^[A-Za-z0-9._:-]{1,128}$/ },
  status: { type: String, enum: ['OPEN', 'APPROVED', 'REJECTED', 'CLOSED'], default: 'OPEN' },
  decision: { type: String, enum: ['APPROVED', 'REJECTED'] },
  decisionActorId: { type: mongoose.Schema.Types.ObjectId },
  decisionOperationId: { type: String },
  decidedAt: { type: Date },
  closedBy: { type: mongoose.Schema.Types.ObjectId },
  closedAt: { type: Date },
  closureOperationId: { type: String },
}, { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw', versionKey: false });
schema.index({ actorId: 1, operationId: 1 }, { unique: true, name: 'financial_review_actor_operation_unique' });
schema.pre('save', function appendOnly(next) { if (!this.isNew) return next(new Error('Financial review evidence is append-only.')); next(); });
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete']) schema.pre(operation, function rejectMutation(next) { next(new Error('Financial review evidence is append-only.')); });
schema.pre('bulkWrite', function rejectBulk(next) { next(new Error('Financial review evidence bulk writes are prohibited.')); });
const Review = mongoose.models.FinancialEvidenceReview || mongoose.model('FinancialEvidenceReview', schema);
const open = async ({ accountId, orderId = null, operationId, evidenceReference, accessToken }) => {
  if (!mongoose.isValidObjectId(accountId) || (orderId && !mongoose.isValidObjectId(orderId)) || !/^[A-Za-z0-9._:-]{1,128}$/.test(operationId || '') || !/^[A-Za-z0-9._:-]{1,128}$/.test(evidenceReference || '')) throw new BusinessRuleError('Invalid review request.', 'FINANCIAL_REVIEW_INVALID');
  let claims; try { claims = tokens.verify(accessToken, 'access'); } catch (_) { throw new AuthenticationError(); }
  const actor = await User.findById(claims.id).select('role permissions status deletedAt isTwoFactorEnabled sessionVersion');
  tokens.validateUser(claims, actor);
  if (!actor || !actor.isTwoFactorEnabled || claims.mfa !== true || !['ADMIN', 'SUPERVISOR'].includes(actor.role) || (actor.role === 'SUPERVISOR' && (!actor.permissions.includes('MANAGE_USERS') || !actor.permissions.includes('MANAGE_WALLET')))) throw new AuthorizationError();
  if (Date.now() / 1000 - claims.auth_time > 300) throw new AppError('Recent authentication required.', 401, 'REAUTH_REQUIRED');
  const indexes = await Review.collection.indexes();
  if (!indexes.some(index => index.name === 'financial_review_actor_operation_unique' && index.unique === true && !index.sparse && !index.partialFilterExpression && index.key.actorId === 1 && index.key.operationId === 1 && Object.keys(index.key).length === 2)) throw new AppError('Review index unavailable.', 503, 'FINANCIAL_REVIEW_INDEX_UNAVAILABLE');
  const session = await mongoose.startSession(); let result;
  try {
    await session.withTransaction(async () => {
      const liveActor = await User.collection.findOne({ _id: actor._id }, { session }); tokens.validateUser(claims, liveActor);
      if (claims.exp <= Date.now() / 1000 || Date.now() / 1000 - claims.auth_time > 300) throw new AppError('Recent authentication required.', 401, 'REAUTH_REQUIRED');
      if (!liveActor.isTwoFactorEnabled || !['ADMIN', 'SUPERVISOR'].includes(liveActor.role) || (liveActor.role === 'SUPERVISOR' && (!liveActor.permissions?.includes('MANAGE_USERS') || !liveActor.permissions?.includes('MANAGE_WALLET')))) throw new AuthorizationError();
      const account = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(String(accountId)) }, { session });
      if (!account || (liveActor.role === 'SUPERVISOR' && account.role !== 'CUSTOMER')) throw new AuthorizationError();
      if (orderId && !await require('../../modules/orders/order.model').Order.collection.findOne({ _id: new mongoose.Types.ObjectId(String(orderId)), userId: account._id }, { session })) throw new BusinessRuleError('Order does not belong to account.', 'FINANCIAL_REVIEW_INVALID');
      const existing = await Review.findOne({ actorId: actor._id, operationId }).session(session).lean();
      if (existing) {
        if (String(existing.accountId) !== String(accountId) || String(existing.orderId || '') !== String(orderId || '') || existing.evidenceReference !== evidenceReference) throw new ConflictError('Review operation ID already used.');
        result = { reviewId: String(existing._id), status: existing.status, idempotent: true }; return;
      }
      const locked = await User.collection.updateOne({ _id: actor._id, sessionVersion: liveActor.sessionVersion, status: 'ACTIVE', isTwoFactorEnabled: true }, { $inc: { financialReviewAuthRevision: 1 } }, { session });
      if (locked.matchedCount !== 1) throw new AuthenticationError();
      const [review] = await Review.create([{ accountId, orderId, actorId: actor._id, operationId, evidenceReference }], { session });
      const { Event } = require('./securityEvent');
      await Event.create([{ actorId: actor._id, actorRole: liveActor.role, action: 'FINANCIAL_EVIDENCE_REVIEW_OPENED', outcome: 'SUCCESS', correlationId: require('node:crypto').randomUUID(), metadata: { reviewId: review._id, accountId: account._id, orderId, evidenceReference } }], { session });
      result = { reviewId: String(review._id), status: 'OPEN', idempotent: false };
    });
    return result;
  } finally { await session.endSession(); }
};
const authorize = async accessToken => {
  let claims; try { claims = tokens.verify(accessToken, 'access'); } catch (_) { throw new AuthenticationError(); }
  const actor = await User.findById(claims.id).select('role permissions status deletedAt isTwoFactorEnabled sessionVersion');
  tokens.validateUser(claims, actor);
  if (!actor.isTwoFactorEnabled || claims.mfa !== true || !['ADMIN', 'SUPERVISOR'].includes(actor.role) || (actor.role === 'SUPERVISOR' && (!actor.permissions.includes('MANAGE_USERS') || !actor.permissions.includes('MANAGE_WALLET')))) throw new AuthorizationError();
  if (Date.now() / 1000 - claims.auth_time > 300) throw new AppError('Recent authentication required.', 401, 'REAUTH_REQUIRED');
  return { claims, actor };
};
const list = async ({ accessToken, accountId, reviewId, limit = 25 }) => {
  const { actor } = await authorize(accessToken);
  if (!mongoose.isValidObjectId(accountId) || (reviewId && !mongoose.isValidObjectId(reviewId)) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new BusinessRuleError('Invalid review query.', 'FINANCIAL_REVIEW_INVALID');
  const account = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(String(accountId)) }, { projection: { role: 1 } });
  if (!account || (actor.role === 'SUPERVISOR' && account.role !== 'CUSTOMER')) throw new AuthorizationError();
  return Review.find({ accountId, ...(reviewId ? { _id: reviewId } : {}) }).sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
};
const decide = async ({ accessToken, reviewId, operationId, decision }) => {
  if (!mongoose.isValidObjectId(reviewId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(operationId || '') || !['APPROVED', 'REJECTED', 'CLOSED'].includes(decision)) throw new BusinessRuleError('Invalid review decision.', 'FINANCIAL_REVIEW_INVALID');
  const { actor, claims } = await authorize(accessToken);
  const session = await mongoose.startSession(); let result;
  try {
    await session.withTransaction(async () => {
      const liveActor = await User.collection.findOne({ _id: actor._id }, { session }); tokens.validateUser(claims, liveActor);
      if (claims.exp <= Date.now() / 1000 || Date.now() / 1000 - claims.auth_time > 300) throw new AppError('Recent authentication required.', 401, 'REAUTH_REQUIRED');
      if (!liveActor.isTwoFactorEnabled || !['ADMIN', 'SUPERVISOR'].includes(liveActor.role) || (liveActor.role === 'SUPERVISOR' && (!liveActor.permissions?.includes('MANAGE_USERS') || !liveActor.permissions?.includes('MANAGE_WALLET')))) throw new AuthorizationError();
      const review = await Review.collection.findOne({ _id: new mongoose.Types.ObjectId(String(reviewId)) }, { session });
      if (!review) throw new BusinessRuleError('Review not found.', 'FINANCIAL_REVIEW_NOT_FOUND');
      const account = await User.collection.findOne({ _id: review.accountId }, { session });
      if (!account || (liveActor.role === 'SUPERVISOR' && account.role !== 'CUSTOMER')) throw new AuthorizationError();
      if (decision === 'CLOSED' && review.status === 'CLOSED' && review.closureOperationId === operationId && String(review.closedBy) === String(actor._id)) { result = { status: 'CLOSED', idempotent: true }; return; }
      if (decision !== 'CLOSED' && review.decision === decision && review.decisionOperationId === operationId && String(review.decisionActorId) === String(actor._id)) { result = { status: review.status, idempotent: true }; return; }
      if (review.status === 'CLOSED' || (decision === 'CLOSED' ? !['APPROVED', 'REJECTED'].includes(review.status) : review.status !== 'OPEN')) throw new ConflictError('Review is already decided or closed.');
      const actorLock = await User.collection.updateOne({ _id: actor._id, sessionVersion: liveActor.sessionVersion, status: 'ACTIVE', isTwoFactorEnabled: true }, { $inc: { financialReviewAuthRevision: 1 } }, { session });
      if (actorLock.matchedCount !== 1) throw new AuthenticationError();
      if (decision === 'APPROVED') {
        if (review.orderId) {
          const { Order } = require('../../modules/orders/order.model');
          const order = await Order.findOne({ _id: review.orderId, userId: review.accountId }).session(session);
          if (!order || order.refunded || !['FAILED', 'CANCELED', 'PARTIAL'].includes(order.status)) throw new BusinessRuleError('Order is not eligible for verified settlement.', 'FINANCIAL_REVIEW_EVIDENCE_INSUFFICIENT');
          require('./financialReconciliation').assertRefundReconciled(order);
          // A prospective account anchor alone cannot establish an old order's
          // denomination. Only an order with a transactionally recorded marker
          // and an independently verified complete journal chain may settle.
          const rawOrder = await Order.collection.findOne({ _id: order._id }, { session });
          if (!Number.isSafeInteger(rawOrder?.currencyConversionSequenceAtOrder)) throw new BusinessRuleError('Order conversion evidence is insufficient.', 'FINANCIAL_REVIEW_EVIDENCE_INSUFFICIENT');
          const partial = order.status === 'PARTIAL';
          const remains = Number(order.remains);
          if (partial && (!Number.isSafeInteger(remains) || remains <= 0 || remains >= order.quantity)) throw new BusinessRuleError('Partial refund evidence is insufficient.', 'FINANCIAL_REVIEW_EVIDENCE_INSUFFICIENT');
          const charged = Number(order.chargedAmount || order.walletDeducted || 0);
          const wallet = partial ? Math.floor((remains / order.quantity) * charged) : Number(order.walletDeducted || order.chargedAmount || 0);
          const credit = partial ? 0 : Number(order.creditUsedAmount || 0);
          if (!Number.isFinite(wallet) || wallet <= 0 || !Number.isFinite(credit) || credit < 0) throw new BusinessRuleError('Refund evidence is insufficient.', 'FINANCIAL_REVIEW_EVIDENCE_INSUFFICIENT');
          const marked = await Order.updateOne({ _id: order._id, refunded: { $ne: true } }, { $set: { refunded: true, refundedAt: new Date() } }, { session });
          if (marked.matchedCount !== 1) throw new ConflictError('Refund already settled.');
          const { transaction } = await require('../../modules/wallet/wallet.service').refundWalletAtomic({ userId: order.userId, walletDeducted: wallet, creditUsedAmount: credit, reference: order._id, description: `Reviewed refund for order ${order.orderNumber}`, session });
          await require('./securityEvent').Event.create([{ actorId: actor._id, actorRole: liveActor.role, action: 'REFUND_RECONCILED', outcome: 'SUCCESS', correlationId: require('node:crypto').randomUUID(), metadata: { reviewId: review._id, orderId: order._id, walletCreditAmount: transaction.amount, walletCreditCurrency: transaction.currency || order.currency, originalAmount: wallet, originalCurrency: order.currency, evidenceReference: review.evidenceReference } }], { session });
          require('./emergency').assertExecutionAllowed();
        } else {
        // This is a prospective baseline only. It says nothing about any order
        // created before the baseline and never fabricates a historical rate.
        if (review.orderId || !/^[A-Z]{3}$/.test(account.currency || '') || !['walletBalance', 'creditLimit', 'creditUsed'].every(field => typeof account[field] === 'number' && Number.isFinite(account[field])) || account.creditLimit < 0 || account.creditUsed < 0 || account.currencyConversionAnchor !== undefined || account.currencyConversionSequence !== undefined) throw new BusinessRuleError('Account requires manual reconciliation.', 'FINANCIAL_REVIEW_EVIDENCE_INSUFFICIENT');
        const { Currency } = require('../../modules/currency/currency.model');
        const currencyLock = await Currency.collection.updateOne({ code: account.currency, isActive: true }, { $inc: { approvalRevision: 1 } }, { session });
        if (currencyLock.matchedCount !== 1 || await require('./currencyConversionJournal').Journal.exists({ accountId: account._id }).session(session)) throw new BusinessRuleError('Currency or conversion history requires reconciliation.', 'FINANCIAL_REVIEW_EVIDENCE_INSUFFICIENT');
        const anchor = { sequence: 0, currency: account.currency, approvedBy: actor._id, evidenceId: review.evidenceReference, approvedAt: new Date(), scope: 'prospective' };
        const changed = await User.collection.updateOne({ _id: account._id, currency: account.currency, walletBalance: account.walletBalance, creditLimit: account.creditLimit, creditUsed: account.creditUsed, currencyConversionAnchor: { $exists: false }, currencyConversionSequence: { $exists: false } }, { $set: { currencyConversionAnchor: anchor, currencyConversionSequence: 0 } }, { session });
        if (changed.matchedCount !== 1) throw new ConflictError('Account changed during review; retry.');
        }
      }
      const set = decision === 'CLOSED' ? { status: 'CLOSED', closedBy: actor._id, closedAt: new Date(), closureOperationId: operationId } : { status: decision, decision, decisionActorId: actor._id, decisionOperationId: operationId, decidedAt: new Date() };
      const updated = await Review.collection.updateOne({ _id: review._id, status: review.status }, { $set: set }, { session });
      if (updated.matchedCount !== 1) throw new ConflictError('Review changed; retry.');
      await require('./securityEvent').Event.create([{ actorId: actor._id, actorRole: liveActor.role, action: 'FINANCIAL_EVIDENCE_REVIEW_DECIDED', outcome: 'SUCCESS', correlationId: require('node:crypto').randomUUID(), metadata: { reviewId: review._id, accountId: review.accountId, decision, operationId, evidenceReference: review.evidenceReference } }], { session });
      result = { status: decision, idempotent: false };
    });
    return result;
  } finally { await session.endSession(); }
};
// System-created review is deliberately non-settling: it preserves the
// unpaid order and makes the evidence gap visible to authorized operators.
const openRefundHold = async orderId => {
  if (!mongoose.isValidObjectId(orderId)) throw new BusinessRuleError('Invalid review order.', 'FINANCIAL_REVIEW_INVALID');
  const indexes = await Review.collection.indexes();
  if (!indexes.some(index => index.name === 'financial_review_actor_operation_unique' && index.unique === true && !index.sparse && !index.partialFilterExpression && index.key.actorId === 1 && index.key.operationId === 1 && Object.keys(index.key).length === 2)) throw new AppError('Review index unavailable.', 503, 'FINANCIAL_REVIEW_INDEX_UNAVAILABLE');
  const session = await mongoose.startSession();
  const systemActor = new mongoose.Types.ObjectId('000000000000000000000000');
  const operationId = `refund:${String(orderId)}`;
  try {
    await session.withTransaction(async () => {
      const order = await require('../../modules/orders/order.model').Order.collection.findOne({ _id: new mongoose.Types.ObjectId(String(orderId)), refunded: { $ne: true } }, { session });
      if (!order) return;
      if (await Review.exists({ actorId: systemActor, operationId }).session(session)) return;
      const [review] = await Review.create([{ accountId: order.userId, orderId: order._id, actorId: systemActor, operationId, evidenceReference: 'missing-refund-evidence' }], { session });
      await require('./securityEvent').Event.create([{ actorRole: 'SYSTEM', action: 'FINANCIAL_EVIDENCE_REVIEW_OPENED', outcome: 'PENDING', correlationId: require('node:crypto').randomUUID(), metadata: { reviewId: review._id, accountId: order.userId, orderId: order._id } }], { session });
    });
  } catch (error) {
    if (error.code !== 11000 || !await Review.exists({ actorId: systemActor, operationId })) throw error;
  } finally { await session.endSession(); }
};
module.exports = { Review, open, list, decide, openRefundHold };

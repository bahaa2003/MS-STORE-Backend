'use strict';
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { User } = require('../../modules/users/user.model');
const { WalletTransaction, TRANSACTION_TYPES } = require('../../modules/wallet/walletTransaction.model');
const { AppError, BusinessRuleError, NotFoundError, ConflictError } = require('../errors/AppError');
const { current } = require('./requestContext');
const { assertExecutionAllowed } = require('./emergency');
const adjustmentSchema = new mongoose.Schema({
    actor: mongoose.Schema.Types.ObjectId, key: String, fingerprint: String,
    transactionId: mongoose.Schema.Types.ObjectId,
}, { timestamps: true });
adjustmentSchema.index({ actor: 1, key: 1 }, { unique: true });
const Adjustment = mongoose.model('WalletAdjustment', adjustmentSchema);
const intentSchema = new mongoose.Schema({ actor: mongoose.Schema.Types.ObjectId, key: String, fingerprint: String,
    userId: mongoose.Schema.Types.ObjectId, mode: String, amount: Number, reason: String,
    state: { type: String, enum: ['UNKNOWN', 'COMMITTED', 'REJECTED'], default: 'UNKNOWN' },
    rejectionCode: String, rejectionMessage: String, rejectionStatus: Number, rejectedAt: Date,
}, { timestamps: true });
intentSchema.index({ actor: 1, key: 1 }, { unique: true });
const Intent = mongoose.model('WalletOperationIntent', intentSchema);
// The committed adjustment remains authoritative, including for legacy intents.
const describeOperation = (intent, adjustment) => {
    if (adjustment) return { status: 'COMMITTED', transactionId: adjustment.transactionId, reconciliationRequired: false };
    if (intent?.state === 'REJECTED') return { status: 'REJECTED', rejectionCode: intent.rejectionCode, reconciliationRequired: false };
    return { status: 'UNKNOWN', reconciliationRequired: true };
};
const adjust = async (mode, userId, amount, reason, actor, key = current()?.idempotencyKey) => {
    assertExecutionAllowed();
    if (!['ADD', 'DEDUCT', 'SET'].includes(mode)) throw new BusinessRuleError('Invalid adjustment mode.', 'INVALID_ADJUSTMENT_MODE');
    if (!key || typeof key !== 'string' || key.length > 128) throw new BusinessRuleError('Idempotency-Key is required for wallet adjustments.', 'IDEMPOTENCY_KEY_REQUIRED');
    if (typeof amount !== 'number' || !Number.isFinite(amount)) throw new BusinessRuleError('Invalid adjustment amount.', 'INVALID_ADJUSTMENT_AMOUNT');
    const value = Math.round((amount + Math.sign(amount) * Number.EPSILON) * 100) / 100;
    if (!Number.isFinite(value) || (mode !== 'SET' && (value <= 0 || value > 5000)) || Math.abs(value) > 1000000) throw new BusinessRuleError('Invalid adjustment amount.', 'INVALID_ADJUSTMENT_AMOUNT');
    const operator = await User.findById(actor).select('role permissions status deletedAt isTwoFactorEnabled');
    if (!operator || operator.deletedAt || operator.status !== 'ACTIVE' || !['ADMIN', 'SUPERVISOR'].includes(operator.role) || (operator.role === 'SUPERVISOR' && !operator.permissions.includes('MANAGE_WALLET'))) throw new (require('../errors/AppError').AuthorizationError)();
    if (!operator.isTwoFactorEnabled) throw new (require('../errors/AppError').AuthorizationError)('Administrator MFA is required for wallet adjustments.');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([mode, String(userId), value, reason || ''])).digest('hex');
    // Persist identity before the transaction: a killed worker leaves a visible
    // unresolved operation. A lookup of the committed Adjustment settles it.
    let intent;
    try {
        intent = await Intent.findOneAndUpdate({ actor, key }, { $setOnInsert: { actor, key, fingerprint, userId, mode, amount: value, reason: reason || '' } }, { upsert: true, new: true, writeConcern: { w: 'majority' } });
    } catch (error) {
        if (error.code !== 11000) throw error;
        intent = await Intent.findOne({ actor, key });
    }
    if (intent.fingerprint !== fingerprint) throw new ConflictError('Idempotency key already used for a different adjustment.');
    const existing = await Adjustment.findOne({ actor, key });
    const replay = async (record) => {
        if (record.fingerprint !== fingerprint) throw new ConflictError('Idempotency key already used for a different adjustment.');
        return { transaction: await WalletTransaction.findById(record.transactionId), idempotent: true };
    };
    if (existing) return replay(existing);
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            assertExecutionAllowed();
            const prior = await Adjustment.findOne({ actor, key }).session(session);
            if (prior) { result = await replay(prior); return; }
            const currentIntent = await Intent.findById(intent._id).session(session);
            if (!currentIntent) throw new AppError('Wallet operation requires reconciliation.', 503, 'OPERATION_RECONCILIATION_REQUIRED');
            if (currentIntent.state === 'REJECTED') {
                result = { rejection: new AppError(currentIntent.rejectionMessage, currentIntent.rejectionStatus, currentIntent.rejectionCode) };
                return;
            }
            if (currentIntent.state === 'COMMITTED') throw new AppError('Wallet operation requires reconciliation.', 503, 'OPERATION_RECONCILIATION_REQUIRED');
            const reject = async (error) => {
                // Commit a terminal rejection and its audit together, with no
                // financial write. Competing success/rejection attempts write
                // the same intent, preventing snapshot write skew.
                await Intent.updateOne({ _id: intent._id }, { $set: { state: 'REJECTED', rejectionCode: error.code,
                    rejectionMessage: error.message, rejectionStatus: error.statusCode, rejectedAt: new Date() } }, { session });
                await require('./securityEvent').write('ADMIN_WALLET_ADJUSTMENT', 'REJECTED', { userId, mode, amount: value, operationKey: key, code: error.code }, session, operator);
                assertExecutionAllowed();
                result = { rejection: error };
            };
            const user = await User.findById(userId).session(session);
            if (!user) return reject(new NotFoundError('User'));
            if (operator.role === 'SUPERVISOR' && user.role !== 'CUSTOMER') return reject(new (require('../errors/AppError').AuthorizationError)('Supervisors may adjust customer wallets only.'));
            const before = Number(user.walletBalance || 0);
            if (!Number.isFinite(before) || !Number.isFinite(Number(user.creditLimit)) || Number(user.creditLimit) < 0) return reject(new BusinessRuleError('Invalid wallet state.', 'INVALID_WALLET_STATE'));
            const after = Math.round((mode === 'SET' ? value : before + (mode === 'ADD' ? value : -value)) * 100) / 100;
            // Every mode that can reduce the balance must respect the same lower
            // bound (negative credit limit). SET previously bypassed it.
            const floor = -Number(user.creditLimit || 0);
            if (mode !== 'ADD' && after < floor) return reject(new BusinessRuleError('Insufficient balance.', 'INSUFFICIENT_BALANCE'));
            const delta = Math.round((after - before) * 100) / 100;
            if (Math.abs(delta) > 5000) return reject(new BusinessRuleError('Maximum wallet change per operation is 5000.', 'INVALID_ADJUSTMENT_AMOUNT'));
            if (!delta) return reject(new BusinessRuleError('Adjustment must change the balance.', 'INVALID_ADJUSTMENT_AMOUNT'));
            await Intent.updateOne({ _id: intent._id }, { $set: { state: 'COMMITTED' } }, { session });
            user.walletBalance = after;
            user.creditUsed = Math.min(Math.max(-after, 0), Number(user.creditLimit || 0));
            await user.save({ session });
            const [transaction] = await WalletTransaction.create([{ userId, type: delta > 0 ? TRANSACTION_TYPES.CREDIT : TRANSACTION_TYPES.DEBIT,
                amount: Math.abs(delta), balanceBefore: before, balanceAfter: after, status: 'COMPLETED', description: reason || `Admin ${mode}` }], { session });
            await Adjustment.create([{ actor, key, fingerprint, transactionId: transaction._id }], { session });
            await require('./securityEvent').write('ADMIN_WALLET_ADJUSTMENT', 'SUCCESS', { userId, mode, amount: value, before, after, reason, operationKey: key }, session, operator);
            assertExecutionAllowed();
            result = { transaction, idempotent: false };
        });
        if (result?.rejection) throw result.rejection;
        return result;
    } catch (error) {
        if (error.code === 11000) {
            const prior = await Adjustment.findOne({ actor, key });
            if (prior) return replay(prior);
        }
        throw error;
    } finally { await session.endSession(); }
};
module.exports = { adjust, Adjustment, Intent, describeOperation };

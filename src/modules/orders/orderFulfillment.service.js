'use strict';

/**
 * orderFulfillment.service.js
 *
 * Handles the post-payment provider fulfillment lifecycle.
 * Completely decoupled from order.service.js — called after the financial
 * transaction has committed, so no wallet/session logic lives here.
 *
 * Responsibilities:
 *   1. Call provider.placeOrder()      → executeOrder()
 *   2. Atomic idempotent refund        → refundFailedOrder()
 *   3. Process one status update       → processOrderStatusResult()
 *   4. Cron: batch-poll PROCESSING     → pollProcessingOrders()
 *
 * Design contract:
 *   - executeOrder() NEVER throws — returns result object, logs audit.
 *   - refundFailedOrder() is idempotent via the `refunded` boolean guard.
 *   - pollProcessingOrders() is idempotent — safe to run 1× per minute.
 */

const mongoose = require('mongoose');
const crypto = require('crypto');
const { reserveDispatch } = require('../../shared/security/supplierVelocity');
const { Order, ORDER_STATUS, MAX_RETRY_COUNT, ORDER_EXECUTION_TYPES } = require('../orders/order.model');
const { getExternalProductId } = require('../products/product.service');
const { refundWalletAtomic } = require('../wallet/wallet.service');
const { createAuditLog } = require('../audit/audit.service');
const { applyProviderMapping } = require('./orderFields.validator');
const {
    ORDER_ACTIONS,
    WALLET_ACTIONS,
    PROVIDER_ACTIONS,
    ENTITY_TYPES,
    ACTOR_ROLES,
} = require('../audit/audit.constants');
const { toInternalStatus, isTerminal, requiresRefund } = require('../providers/statusMapper');
const { notifyOrderCompleted, notifyOrderFailed } = require('../notifications/notification.service');
const { XENA_PROVIDER_SLUG } = require('../providers/xena.constants');
const { extractXenaRechargeId } = require('../providers/adapters/xena.adapter');
const { COIN_RECHARGE_PROVIDER_SLUG } = require('../providers/coinRecharge.constants');

const XENA_RECHARGE_ID_MISSING = 'XENA_RECHARGE_ID_MISSING';

const isXenaOrder = (order) => String(order?.providerCode || '').toLowerCase() === XENA_PROVIDER_SLUG;
const isCoinRechargeOrder = (order) => String(order?.providerCode || '').toLowerCase() === COIN_RECHARGE_PROVIDER_SLUG;
const isBrandOneCardOrder = (order) => order?.providerCode === 'brand-one-card';

const logXenaMissingRechargeId = (order, extra = {}) => {
    console.warn('[XenaRechargeIdMissing]', {
        orderId: order?._id?.toString?.() || null,
        orderNumber: order?.orderNumber ?? null,
        providerCode: order?.providerCode ?? null,
        providerStatus: order?.providerStatus ?? null,
        requestId: order?.providerRequestId ?? null,
        errorCode: XENA_RECHARGE_ID_MISSING,
        ...extra,
    });
};

const moveXenaMissingIdToManualReview = async (order, rawResponse = null, now = new Date()) => {
    await Order.findByIdAndUpdate(order._id, {
        $set: {
            status: ORDER_STATUS.MANUAL_REVIEW,
            providerRawResponse: rawResponse ?? order.providerRawResponse ?? null,
            providerOutcome: 'uncertain',
            providerErrorCode: XENA_RECHARGE_ID_MISSING,
            providerRequestId: order.providerRequestId ?? rawResponse?.requestId ?? null,
            lastCheckedAt: now,
            fulfillmentLockUntil: null,
            fulfillmentLockOwner: null,
        },
    });

    createAuditLog({
        actorId: order.userId,
        actorRole: ACTOR_ROLES.SYSTEM,
        action: PROVIDER_ACTIONS.RETRY_LIMIT_EXCEEDED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            orderId: order._id.toString(),
            providerCode: order.providerCode,
            reason: XENA_RECHARGE_ID_MISSING,
        },
    });

    logXenaMissingRechargeId(order, { action: 'manual_review' });
};

const reconcileXenaMissingProviderOrderIds = async (orders, stats) => {
    const now = new Date();
    const remaining = [];

    for (const order of orders) {
        if (!isXenaOrder(order) || order.providerOrderId) {
            remaining.push(order);
            continue;
        }

        const recoveredId = extractXenaRechargeId(order.providerRawResponse);
        if (recoveredId) {
            await Order.findByIdAndUpdate(order._id, {
                $set: {
                    providerOrderId: recoveredId,
                    providerErrorCode: null,
                    lastCheckedAt: now,
                    fulfillmentLockUntil: null,
                    fulfillmentLockOwner: null,
                },
            });
            const updated = await Order.findById(order._id);
            remaining.push(updated);
            stats.pending++;
            continue;
        }

        await moveXenaMissingIdToManualReview(order, order.providerRawResponse, now);
        stats.manualReview++;
    }

    return remaining.filter(Boolean);
};

// ─────────────────────────────────────────────────────────────────────────────
// IDEMPOTENT REFUND
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Atomically refund a failed order exactly once.
 *
 * CROSS-CURRENCY SAFE:
 *   Uses order.usdAmount (the USD truth frozen at order time) and converts
 *   it to the user's CURRENT currency rate before crediting the wallet.
 *
 * Guard: the `refunded` boolean is set to true via a compare-and-swap
 * findOneAndUpdate so concurrent refund calls cannot double-credit the wallet.
 *
 * @param {Object} order  - Mongoose Order document
 * @returns {Promise<boolean>} true if refund was applied, false if already refunded
 */
const refundFailedOrder = async (order) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    const session = await mongoose.startSession();
    const persisted = await Order.findById(order._id);
    if (persisted?.providerOutcome === 'uncertain' || (persisted?.providerDispatchStartedAt && persisted.status !== ORDER_STATUS.FAILED)) {
        await session.endSession();
        throw new (require('../../shared/errors/AppError').BusinessRuleError)('Supplier outcome requires reconciliation before refund.', 'RECONCILIATION_REQUIRED');
    }
    session.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    try {
    // Compare-and-swap: only proceeds when refunded===false
    const swapped = await Order.findOneAndUpdate(
        { _id: order._id, refunded: false },
        { $set: { refunded: true, refundedAt: new Date() } },
        { new: true, session }
    );

    if (!swapped) {
        await session.abortTransaction();
        return false;
    }



        // ── Use the EXACT amounts originally deducted ────────────────────
        // NEVER do a live currency conversion. Exchange rates fluctuate.
        // The user must receive back exactly what was taken from their wallet.
        //
        // Source of truth (frozen at order creation):
        //   walletDeducted   – amount taken from the wallet balance
        //   creditUsedAmount – amount taken from the credit line
        //   chargedAmount    – total (fallback for legacy orders)
        const walletPortion = Number(order.walletDeducted || 0);
        const creditPortion = Number(order.creditUsedAmount || 0);

        // Fallback: if split fields are 0 but chargedAmount exists, use it
        const refundWallet = walletPortion > 0 ? walletPortion : Number(order.chargedAmount || 0);
        const refundCredit = creditPortion;
        const totalRefund = refundWallet + refundCredit;

        if (totalRefund <= 0) {
            // Nothing to refund — undo the CAS flag and bail
            await session.abortTransaction();
            console.error(`[Fulfillment] refundFailedOrder: order ${order._id} has 0 refundable amount (walletDeducted=${order.walletDeducted}, chargedAmount=${order.chargedAmount})`);
            return false;
        }

        const { transaction: refundTransaction } = await refundWalletAtomic({
            userId: order.userId,
            walletDeducted: refundWallet,
            creditUsedAmount: refundCredit,
            reference: order._id,
            description: `Auto-refund: provider order ${order.providerOrderId ?? 'N/A'} failed (${totalRefund} ${order.currency || 'USD'})`,
            session,
        });

        await require('../../shared/security/securityEvent').write('ORDER_REFUNDED', 'SUCCESS', { orderId: String(order._id), userId: String(order.userId), totalRefund, originalCurrency: order.currency, walletCreditAmount: refundTransaction.amount, walletCreditCurrency: refundTransaction.currency || order.currency }, session);
        require('../../shared/security/emergency').assertExecutionAllowed();
        await session.commitTransaction();

        // Audit — fire-and-forget, after commit
        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.REFUNDED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                currency: order.currency,
                walletRefunded: refundWallet,
                creditRefunded: refundCredit,
                totalRefund,
                originalChargedAmount: order.chargedAmount,
                originalWalletDeducted: order.walletDeducted,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: WALLET_ACTIONS.CREDIT,
            entityType: ENTITY_TYPES.WALLET,
            entityId: order.userId,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                walletRefunded: refundWallet,
                creditRefunded: refundCredit,
                totalRefund,
                currency: order.currency,
                reason: 'PROVIDER_ORDER_FAILED',
            },
        });

        return true;

    } catch (err) {
        if (session.inTransaction()) await session.abortTransaction();
        if (err.code === 'REFUND_CONVERSION_RECONCILIATION_REQUIRED') await require('../../shared/security/financialEvidenceReview').openRefundHold(order._id);
        // Marker and wallet change both rolled back by the transaction.
        throw err;
    } finally {
        try { session.endSession(); } catch (_) { /* already ended */ }
    }
};
const { getProviderAdapter } = require('../providers/adapters/adapter.factory');
const { Provider } = require('../providers/provider.model');
const { Product } = require('../products/product.model');

// ─────────────────────────────────────────────────────────────────────────────
// EXECUTE ORDER (called immediately after createOrder commits)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * executeOrder(orderId, provider?, auditContext?)
 *
 * Calls provider.placeOrder(), interprets the result, and updates the Order.
 *
 * Case A: success=true  + Completed  → COMPLETED
 * Case B: success=true  + Pending    → keep PROCESSING, save providerOrderId
 * Case C: success=true  + Cancelled  → FAILED + refund
 * Case D: success=false              → FAILED + refund
 *
 * If no provider adapter is passed, the function self-resolves it from
 * Product.provider. If that also fails, the order is marked FAILED + refund.
 *
 * This function NEVER throws — all errors are caught, the order is marked
 * FAILED, and a refund is attempted.
 *
 * @param {string|ObjectId} orderId
 * @param {Object|null}     [provider]      - adapter instance (null = self-resolve)
 * @param {Object|null}     [auditContext]
 * @returns {Promise<{ order: Order, placed: boolean, refunded: boolean }>}
 */
const executeOrder = async (orderId, provider = null, auditContext = null) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    // Kept outside the crash guard: once a non-idempotent sale call begins,
    // any later local failure must never trigger an automatic refund.
    let nonIdempotentSaleAttempted = false;
    let nonIdempotentOrder = null;
    // ─── TOP-LEVEL CRASH GUARD ─────────────────────────────────────────────
    // Wraps the entire function so ANY crash (parsing, DB, provider resolution)
    // marks the order FAILED + refund instead of leaving it stuck in PROCESSING.
    try {

    const order = await Order.findById(orderId)
        .populate('productId', 'name providerProduct providerMapping provider');
    if (!order) {
        console.error(`[Fulfillment] executeOrder: order ${orderId} not found`);
        return { order: null, placed: false, refunded: false };
    }
    nonIdempotentOrder = order;
    // A persisted dispatch fence survives worker death and lease expiry.
    if (order.providerDispatchStartedAt) return { order, placed: false, refunded: false, reconciliationRequired: true };

    // Guard: only attempt execution once
    if (order.status !== ORDER_STATUS.PROCESSING) {
        return { order, placed: false, refunded: false };
    }

    const lockOwner = `fulfillment:${process.pid}:${crypto.randomUUID()}`;
    const lockUntil = new Date(Date.now() + 2 * 60 * 1000);
    const claimedOrder = await Order.findOneAndUpdate(
        {
            _id: orderId,
            status: ORDER_STATUS.PROCESSING,
            $or: [
                { fulfillmentLockUntil: null },
                { fulfillmentLockUntil: { $exists: false } },
                { fulfillmentLockUntil: { $lte: new Date() } },
            ],
        },
        {
            $set: {
                fulfillmentLockUntil: lockUntil,
                fulfillmentLockOwner: lockOwner,
            },
        },
        { new: true }
    );

    if (!claimedOrder) {
        return { order, placed: false, refunded: false, locked: true };
    }

    const actorId = auditContext?.actorId ?? order.userId;
    const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.SYSTEM;
    const ipAddress = auditContext?.ipAddress ?? null;
    const userAgent = auditContext?.userAgent ?? null;

    // ── Self-resolve provider adapter if none was passed ──────────────────
    let resolvedProvider = provider;
    if (!resolvedProvider) {
        try {
            const productProviderId = order.productId?.provider;
            if (!productProviderId) {
                throw new Error('Product has no Provider linked.');
            }
            const providerDoc = await Provider.findById(productProviderId);
            if (!providerDoc) {
                throw new Error(`Provider ${productProviderId} not found in DB.`);
            }
            if (!providerDoc.isActive) {
                throw new Error(`Provider '${providerDoc.name}' is inactive.`);
            }
            resolvedProvider = getProviderAdapter(providerDoc, { strict: true });
        } catch (resolveErr) {
            console.error(`[Fulfillment] Provider resolution failed for order ${orderId}:`, resolveErr.message);

            // Mark FAILED with clear diagnostic message
            const now = new Date();
            await Order.findByIdAndUpdate(orderId, {
                $set: {
                    status: ORDER_STATUS.FAILED,
                    providerRawResponse: { error: resolveErr.message },
                    fulfillmentLockUntil: null,
                    fulfillmentLockOwner: null,
                    failedAt: now,
                    lastCheckedAt: now,
                },
            });

            createAuditLog({
                actorId, actorRole, ipAddress, userAgent,
                action: ORDER_ACTIONS.FAILED,
                entityType: ENTITY_TYPES.ORDER,
                entityId: orderId,
                metadata: { orderId: orderId.toString(), reason: 'PROVIDER_RESOLUTION_FAILED', error: resolveErr.message },
            });

            // Refund the user
            let refundIssued = false;
            try {
                const freshOrder = await Order.findById(orderId);
                refundIssued = await refundFailedOrder(freshOrder);
            } catch (refundErr) {
                console.error(`[Fulfillment] Refund FAILED for order ${orderId}:`, refundErr.message);
            }

            return { order: await Order.findById(orderId), placed: false, refunded: refundIssued };
        }
    }

    // ── Resolve externalProductId via the 3-layer chain ─────────────────────
    // Order → Platform Product → ProviderProduct → externalProductId
    let externalProductId = null;
    try {
        if (order.productId?._id) {
            externalProductId = await getExternalProductId(order.productId._id);
        }
    } catch (_) { /* non-fatal — fallback to productId below */ }

    // ── Build provider params from customerInput.values + providerMapping ───────
    // Convert internal field keys → provider-expected parameter names.
    // Falls back to identity mapping when no providerMapping is defined.
    const rawCustomerValues = order.customerInput?.values ?? {};
    const mappedCustomerFields = applyProviderMapping(
        rawCustomerValues,
        order.productId?.providerMapping ?? null
    );

    // ── Call the provider ──────────────────────────────────────────────────────
    console.log(`[Fulfillment] Placing order ${orderId} with provider…`);

    // Reserve the rolling hourly budget and persist the dispatch fence in one
    // transaction. Limit/config/storage failures must never reach the supplier.
    let fenced;
    try {
        fenced = await reserveDispatch(order, lockOwner, (isCoinRechargeOrder(order) || isBrandOneCardOrder(order)) ? String(order._id) : String(order.orderNumber || order._id));
    } catch (error) {
        await Order.updateOne({ _id: orderId, fulfillmentLockOwner: lockOwner, providerDispatchStartedAt: null }, { $set: {
            status: ORDER_STATUS.MANUAL_REVIEW, providerErrorCode: error.code || 'SUPPLIER_LIMIT_UNAVAILABLE',
            fulfillmentLockUntil: null, fulfillmentLockOwner: null,
        } });
        return { order: await Order.findById(orderId), placed: false, refunded: false, manualReview: true };
    }
    if (!fenced) return { order: await Order.findById(orderId), placed: false, refunded: false, reconciliationRequired: true };
    let result;
    try {
        require('../../shared/security/emergency').assertExecutionAllowed();
        nonIdempotentSaleAttempted = true;
        require('../../shared/security/emergency').assertExecutionAllowed();
        result = await resolvedProvider.placeOrder({
            externalProductId: externalProductId ?? String(order.productId._id),
            quantity: order.quantity,
            orderId: String(order._id),
            // Brand One Card and Coin Recharge use the persistent order ID;
            // preserve the public reference convention for other providers.
            // Coin Recharge remains protected by its explicit manual path below.
            referenceId: (isCoinRechargeOrder(order) || isBrandOneCardOrder(order)) ? String(order._id) : String(order.orderNumber || order._id),
            clientReference: `order-${order.orderNumber || order._id}`,
            providerIdempotencyKey: `xena-order-${order._id}`,
            ...mappedCustomerFields,   // ← spread translated customer fields onto params
        });
    } catch (err) {
        result = { success: true, providerOrderId: null, providerStatus: 'PLACEMENT_UNCERTAIN',
            outcomeUncertain: true, rawResponse: { code: err.code || 'DISPATCH_UNCERTAIN' }, errorMessage: null };
    }

    if (isCoinRechargeOrder(order) && result?.definitePreSendFailure !== true) {
        // The adapter either completed a call or returned an indeterminate
        // result after constructing the sale request.  Preserve this fact for
        // the outer crash guard, but do not set it for a proven pre-send error.
        nonIdempotentSaleAttempted = true;
    }

    console.log(`[Fulfillment] Provider response for order ${orderId}:`, JSON.stringify({
        success: result?.success,
        providerOrderId: result?.providerOrderId ?? null,
        providerStatus: result?.providerStatus ?? null,
        providerOutcome: result?.outcomeUncertain ? 'uncertain' : null,
        errorCode: result?.errorCode ?? result?.rawResponse?.code ?? null,
        requestId: result?.requestId ?? result?.rawResponse?.requestId ?? null,
    }));

    // ── Interpret result ───────────────────────────────────────────────────────
    let newStatus;
    let refundIssued = false;

    const outcomeUncertain = result.outcomeUncertain === true
        || result.rawResponse?.outcomeUncertain === true;

    // This supplier has neither a provider id nor idempotent placement.  Fail
    // closed: only a proven pre-send failure or confirmed completion may leave
    // this branch. Every other returned shape is terminally indeterminate.
    const isCoinRechargeConfirmedSuccess = result?.success === true
        && String(result?.providerStatus || '').toLowerCase() === 'completed';
    if (isCoinRechargeOrder(order)
        && result?.definitePreSendFailure !== true
        && !isCoinRechargeConfirmedSuccess) {
        await Order.findByIdAndUpdate(orderId, {
            $set: {
                status: ORDER_STATUS.MANUAL_REVIEW,
                providerStatus: result.providerStatus || 'Unknown',
                providerOrderId: null,
                providerRawResponse: result.rawResponse || null,
                providerOutcome: 'uncertain',
                providerErrorCode: result.errorCode ?? null,
                providerRequestId: null,
                providerRequestHash: null,
                fulfillmentLockUntil: null,
                fulfillmentLockOwner: null,
                lastCheckedAt: new Date(),
            },
        });
        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: PROVIDER_ACTIONS.ORDER_PLACE_FAILED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            metadata: { orderId: orderId.toString(), providerCode: order.providerCode, outcome: 'uncertain', reason: result.errorCode ?? 'COIN_RECHARGE_AMBIGUOUS_SALE' },
        });
        return { order: await Order.findById(orderId), placed: false, refunded: false, manualReview: true };
    }

    if (outcomeUncertain) {
        newStatus = ORDER_STATUS.PROCESSING;
    } else if (!result.success) {
        newStatus = ORDER_STATUS.FAILED;
    } else {
        try {
            newStatus = toInternalStatus(result.providerStatus);
        } catch (_) {
            newStatus = ORDER_STATUS.FAILED;
        }
    }

    // ── Persist the provider response onto the order ───────────────────────────
    const now = new Date();

    if (newStatus === ORDER_STATUS.FAILED) {
        await Order.findByIdAndUpdate(orderId, {
            $set: {
                status: ORDER_STATUS.FAILED,
                providerStatus: outcomeUncertain && !result.providerOrderId ? 'PLACEMENT_UNCERTAIN' : result.providerStatus,
                providerOrderId: result.providerOrderId,
                providerRawResponse: result.rawResponse,
                providerOutcome: 'definite',
                providerErrorCode: result.errorCode ?? result.rawResponse?.code ?? null,
                providerRequestId: result.requestId ?? result.rawResponse?.requestId ?? null,
                providerRequestHash: result.requestHash ?? result.rawResponse?.requestHash ?? null,
                fulfillmentLockUntil: null,
                fulfillmentLockOwner: null,
                failedAt: now,
                lastCheckedAt: now,
            },
        });

        // Audit: placement failed
        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: PROVIDER_ACTIONS.ORDER_PLACE_FAILED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            metadata: {
                orderId: orderId.toString(),
                errorMessage: result.errorMessage,
                providerStatus: result.providerStatus,
                rawResponse: result.rawResponse,
            },
        });

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: ORDER_ACTIONS.FAILED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            metadata: { orderId: orderId.toString(), reason: 'PROVIDER_REJECTED' },
        });

        // Refund
        try {
            const freshOrder = await Order.findById(orderId);
            refundIssued = await refundFailedOrder(freshOrder);
        } catch (refundErr) {
            console.error(`[Fulfillment] Refund FAILED for order ${orderId}:`, refundErr.message);
        }

        // Notification: fire-and-forget
        if (refundIssued) notifyOrderFailed(await Order.findById(orderId).catch(() => null));
        else require('../notifications/notification.service').notifyUser({ userId: order.userId, title: 'Order failed', message: 'Your order failed. Its refund is pending review.', type: 'WARNING', source: 'ORDER' });

        return { order: await Order.findById(orderId), placed: false, refunded: refundIssued };
    }

    if (newStatus === ORDER_STATUS.PROCESSING) {
        if (isXenaOrder(order) && !result.providerOrderId && (result.errorCode === XENA_RECHARGE_ID_MISSING || result.rawResponse?.code === XENA_RECHARGE_ID_MISSING)) {
            await Order.findByIdAndUpdate(orderId, {
                $set: {
                    status: ORDER_STATUS.MANUAL_REVIEW,
                    providerStatus: result.providerStatus,
                    providerOrderId: null,
                    providerRawResponse: result.rawResponse,
                    providerOutcome: 'uncertain',
                    providerErrorCode: XENA_RECHARGE_ID_MISSING,
                    providerRequestId: result.requestId ?? result.rawResponse?.requestId ?? null,
                    providerRequestHash: result.requestHash ?? result.rawResponse?.requestHash ?? null,
                    lastCheckedAt: now,
                    fulfillmentLockUntil: null,
                    fulfillmentLockOwner: null,
                },
            });
            logXenaMissingRechargeId(order, {
                action: 'placement_manual_review',
                requestId: result.requestId ?? result.rawResponse?.requestId ?? null,
            });
            return { order: await Order.findById(orderId), placed: false, refunded: false, manualReview: true };
        }

        const nextRetry = result.providerOrderId ? order.retryCount : order.retryCount + 1;
        if (!result.providerOrderId && nextRetry >= MAX_RETRY_COUNT) {
            await Order.findByIdAndUpdate(orderId, {
                $set: {
                    status: ORDER_STATUS.MANUAL_REVIEW,
                    providerStatus: result.providerStatus,
                    providerRawResponse: result.rawResponse,
                    providerOutcome: outcomeUncertain ? 'uncertain' : 'processing',
                    providerErrorCode: result.errorCode ?? result.rawResponse?.code ?? null,
                    providerRequestId: result.requestId ?? result.rawResponse?.requestId ?? null,
                    providerRequestHash: result.requestHash ?? result.rawResponse?.requestHash ?? null,
                    retryCount: nextRetry,
                    lastCheckedAt: now,
                    fulfillmentLockUntil: null,
                    fulfillmentLockOwner: null,
                },
            });
            return { order: await Order.findById(orderId), placed: false, refunded: false, manualReview: true };
        }
        // Case B: pending — save providerOrderId, cron will poll
        await Order.findByIdAndUpdate(orderId, {
            $set: {
                providerOrderId: result.providerOrderId,
                providerStatus: result.providerStatus,
                providerRawResponse: result.rawResponse,
                providerOutcome: outcomeUncertain ? 'uncertain' : 'processing',
                providerErrorCode: result.errorCode ?? result.rawResponse?.code ?? null,
                providerRequestId: result.requestId ?? result.rawResponse?.requestId ?? null,
                providerRequestHash: result.requestHash ?? result.rawResponse?.requestHash ?? null,
                retryCount: nextRetry,
                fulfillmentLockUntil: null,
                fulfillmentLockOwner: null,
                lastCheckedAt: now,
            },
        });

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: PROVIDER_ACTIONS.ORDER_PLACED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            metadata: {
                orderId: orderId.toString(),
                providerOrderId: result.providerOrderId,
                providerStatus: result.providerStatus,
            },
        });

        return { order: await Order.findById(orderId), placed: true, refunded: false };
    }

    // Case A: Completed immediately
    await Order.findByIdAndUpdate(orderId, {
        $set: {
            status: ORDER_STATUS.COMPLETED,
            providerOrderId: result.providerOrderId,
            providerStatus: result.providerStatus,
            providerRawResponse: result.rawResponse,
            providerOutcome: 'definite',
            providerErrorCode: result.errorCode ?? result.rawResponse?.code ?? null,
            providerRequestId: result.requestId ?? result.rawResponse?.requestId ?? null,
            providerRequestHash: result.requestHash ?? result.rawResponse?.requestHash ?? null,
            fulfillmentLockUntil: null,
            fulfillmentLockOwner: null,
            lastCheckedAt: now,
        },
    });

    createAuditLog({
        actorId, actorRole, ipAddress, userAgent,
        action: PROVIDER_ACTIONS.ORDER_COMPLETED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: orderId,
        metadata: {
            orderId: orderId.toString(),
            providerOrderId: result.providerOrderId,
        },
    });

    createAuditLog({
        actorId, actorRole, ipAddress, userAgent,
        action: ORDER_ACTIONS.COMPLETED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: orderId,
        metadata: { orderId: orderId.toString() },
    });

    // Notification: fire-and-forget
    notifyOrderCompleted(await Order.findById(orderId));

    return { order: await Order.findById(orderId), placed: true, refunded: false };

    // ─── END OF TOP-LEVEL CRASH GUARD ──────────────────────────────────────
    } catch (fatalErr) {
        // Something completely unexpected crashed — mark FAILED + refund
        console.error(`[Fulfillment] FATAL crash in executeOrder for ${orderId}:`, fatalErr);

        try {
            if (nonIdempotentSaleAttempted && nonIdempotentOrder) {
                await Order.findByIdAndUpdate(orderId, {
                    $set: {
                        status: ORDER_STATUS.MANUAL_REVIEW,
                        providerOutcome: 'uncertain',
                        providerErrorCode: 'POST_DISPATCH_LOCAL_FAILURE',
                        providerRawResponse: { errorCode: 'POST_DISPATCH_LOCAL_FAILURE' },
                        fulfillmentLockUntil: null,
                        fulfillmentLockOwner: null,
                        lastCheckedAt: new Date(),
                    },
                });
                return { order: await Order.findById(orderId).catch(() => null), placed: false, refunded: false, manualReview: true };
            }
            const now = new Date();
            await Order.findByIdAndUpdate(orderId, {
                $set: {
                    status: ORDER_STATUS.FAILED,
                    providerRawResponse: { fatalError: fatalErr.message, stack: fatalErr.stack },
                    fulfillmentLockUntil: null,
                    fulfillmentLockOwner: null,
                    failedAt: now,
                    lastCheckedAt: now,
                },
            });

            const freshOrder = await Order.findById(orderId);
            if (freshOrder) {
                await refundFailedOrder(freshOrder);
            }
        } catch (cleanupErr) {
            console.error(`[Fulfillment] Cleanup also failed for ${orderId}:`, cleanupErr.message);
        }

        return { order: await Order.findById(orderId).catch(() => null), placed: false, refunded: false };
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// PROCESS ONE STATUS RESULT (shared between cron and manual check)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * processOrderStatusResult(order, statusResult)
 *
 * Given a fresh OrderStatusResult from the provider, update the local order.
 * Handles COMPLETED, CANCELLED (→ refund), and PENDING (→ increment retry).
 *
 * @param {Object} order        - Mongoose Order document (must be PROCESSING)
 * @param {Object} statusResult - { providerOrderId, providerStatus, rawResponse }
 * @returns {Promise<{ action: 'completed'|'failed'|'pending'|'skipped' }>}
 */
const processOrderStatusResult = async (order, statusResult) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    if (order.status !== ORDER_STATUS.PROCESSING) {
        return { action: 'skipped' };
    }

    const now = new Date();
    const providerStatus = statusResult.providerStatus;
    const outcomeUncertain = statusResult.outcomeUncertain === true
        || statusResult.rawResponse?.outcomeUncertain === true
        || String(providerStatus ?? '').toLowerCase() === 'unknown';

    let terminal = false;
    if (!outcomeUncertain) {
        terminal = isTerminal(providerStatus);
    }

    if (!terminal) {
        // Still pending — bump retry count
        const newRetry = order.retryCount + 1;

        if (newRetry >= MAX_RETRY_COUNT && outcomeUncertain) {
            await Order.findByIdAndUpdate(order._id, {
                $set: {
                    status: ORDER_STATUS.MANUAL_REVIEW,
                    providerStatus: providerStatus,
                    providerRawResponse: statusResult.rawResponse,
                    providerOutcome: 'uncertain',
                    providerErrorCode: statusResult.errorCode ?? statusResult.rawResponse?.errorCode ?? null,
                    providerRequestId: statusResult.requestId ?? statusResult.rawResponse?.requestId ?? null,
                    retryCount: newRetry,
                    lastCheckedAt: now,
                },
            });

            createAuditLog({
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
                action: PROVIDER_ACTIONS.RETRY_LIMIT_EXCEEDED,
                entityType: ENTITY_TYPES.ORDER,
                entityId: order._id,
                metadata: {
                    orderId: order._id.toString(),
                    providerOrderId: order.providerOrderId,
                    retryCount: newRetry,
                    outcome: 'uncertain',
                    reason: 'XENA_UNKNOWN_REQUIRES_MANUAL_REVIEW',
                },
            });

            return { action: 'pending' };
        }

        if (newRetry >= MAX_RETRY_COUNT) {
            // Exceeded retry limit → force-fail
            await Order.findByIdAndUpdate(order._id, {
                $set: {
                    status: ORDER_STATUS.FAILED,
                    providerStatus: providerStatus,
                    providerRawResponse: statusResult.rawResponse,
                    retryCount: newRetry,
                    failedAt: now,
                    lastCheckedAt: now,
                },
            });

            createAuditLog({
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
                action: PROVIDER_ACTIONS.RETRY_LIMIT_EXCEEDED,
                entityType: ENTITY_TYPES.ORDER,
                entityId: order._id,
                metadata: {
                    orderId: order._id.toString(),
                    providerOrderId: order.providerOrderId,
                    retryCount: newRetry,
                },
            });

            createAuditLog({
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
                action: ORDER_ACTIONS.FAILED,
                entityType: ENTITY_TYPES.ORDER,
                entityId: order._id,
                metadata: { orderId: order._id.toString(), reason: 'RETRY_LIMIT_EXCEEDED' },
            });

            const freshOrder = await Order.findById(order._id);
            await refundFailedOrder(freshOrder).catch((e) =>
                console.error(`[Fulfillment] Refund error (retry limit) for ${order._id}:`, e.message)
            );

            return { action: 'failed' };
        }

        // Not yet at limit — just update retry count and lastCheckedAt
        await Order.findByIdAndUpdate(order._id, {
            $set: {
                providerStatus: providerStatus,
                providerRawResponse: statusResult.rawResponse,
                providerOutcome: outcomeUncertain ? 'uncertain' : 'processing',
                providerErrorCode: statusResult.errorCode ?? statusResult.rawResponse?.errorCode ?? null,
                providerRequestId: statusResult.requestId ?? statusResult.rawResponse?.requestId ?? null,
                retryCount: newRetry,
                lastCheckedAt: now,
            },
        });

        return { action: 'pending' };
    }

    // Terminal: Completed — no refund needed
    if (!requiresRefund(providerStatus)) {
        await Order.findByIdAndUpdate(order._id, {
            $set: {
                status: ORDER_STATUS.COMPLETED,
                providerStatus: providerStatus,
                providerRawResponse: statusResult.rawResponse,
                providerOutcome: 'definite',
                providerErrorCode: statusResult.errorCode ?? statusResult.rawResponse?.errorCode ?? null,
                providerRequestId: statusResult.requestId ?? statusResult.rawResponse?.requestId ?? null,
                lastCheckedAt: now,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: PROVIDER_ACTIONS.ORDER_COMPLETED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                status: providerStatus,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.COMPLETED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: { orderId: order._id.toString() },
        });

        // Notification: fire-and-forget
        notifyOrderCompleted(order);

        return { action: 'completed' };
    }

    // ── Determine if this is CANCELED or PARTIAL ─────────────────────────
    const mappedStatus = toInternalStatus(providerStatus);

    if (mappedStatus === ORDER_STATUS.PARTIAL) {
        // ── PARTIAL: extract remains from provider response ──────────────
        const remainsStr = statusResult?.rawResponse?.remains
            || statusResult?.rawResponse?.data?.remains
            || '0';
        const remains = parseInt(remainsStr, 10) || 0;

        await Order.findByIdAndUpdate(order._id, {
            $set: {
                status: ORDER_STATUS.PARTIAL,
                providerStatus: providerStatus,
                providerRawResponse: statusResult.rawResponse,
                remains: remains,
                lastCheckedAt: now,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.PARTIAL_REFUNDED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                status: providerStatus,
                remains,
                quantity: order.quantity,
            },
        });

        // Trigger partial refund via processOrderRefund
        const { processOrderRefund } = require('./order.service');
        try {
            await processOrderRefund(order._id, remains, {
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
            });
        } catch (e) {
            console.error(`[Fulfillment] Partial refund error for ${order._id}:`, e.message);
        }

        return { action: 'failed' };
    }

    if (mappedStatus === ORDER_STATUS.CANCELED) {
        // ── CANCELED: full refund ────────────────────────────────────────
        await Order.findByIdAndUpdate(order._id, {
            $set: {
                status: ORDER_STATUS.CANCELED,
                providerStatus: providerStatus,
                providerRawResponse: statusResult.rawResponse,
                providerOutcome: 'definite',
                providerErrorCode: statusResult.errorCode ?? statusResult.rawResponse?.errorCode ?? null,
                providerRequestId: statusResult.requestId ?? statusResult.rawResponse?.requestId ?? null,
                failedAt: now,
                lastCheckedAt: now,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: PROVIDER_ACTIONS.ORDER_CANCELLED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                status: providerStatus,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.CANCELED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: { orderId: order._id.toString(), reason: 'PROVIDER_CANCELLED' },
        });

        // Trigger full refund via processOrderRefund
        const { processOrderRefund } = require('./order.service');
        try {
            await processOrderRefund(order._id, 0, {
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
            });
        } catch (e) {
            console.error(`[Fulfillment] Full refund error for ${order._id}:`, e.message);
        }

        return { action: 'failed' };
    }

    // ── FAILED (internal failures, rejected) — existing refund path ──────
    await Order.findByIdAndUpdate(order._id, {
        $set: {
            status: ORDER_STATUS.FAILED,
            providerStatus: providerStatus,
            providerRawResponse: statusResult.rawResponse,
            providerOutcome: 'definite',
            providerErrorCode: statusResult.errorCode ?? statusResult.rawResponse?.errorCode ?? null,
            providerRequestId: statusResult.requestId ?? statusResult.rawResponse?.requestId ?? null,
            failedAt: now,
            lastCheckedAt: now,
        },
    });

    createAuditLog({
        actorId: order.userId,
        actorRole: ACTOR_ROLES.SYSTEM,
        action: PROVIDER_ACTIONS.ORDER_CANCELLED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            orderId: order._id.toString(),
            providerOrderId: order.providerOrderId,
            status: providerStatus,
        },
    });

    createAuditLog({
        actorId: order.userId,
        actorRole: ACTOR_ROLES.SYSTEM,
        action: ORDER_ACTIONS.FAILED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: { orderId: order._id.toString(), reason: 'PROVIDER_FAILED' },
    });

    const freshOrder = await Order.findById(order._id);
    await refundFailedOrder(freshOrder).catch((e) =>
        console.error(`[Fulfillment] Refund error (failed) for ${order._id}:`, e.message)
    );

    return { action: 'failed' };
};

// ─────────────────────────────────────────────────────────────────────────────
// CRON: POLL ALL PROCESSING ORDERS (batch, grouped by providerCode snapshot)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Escape special regex characters in a string.
 * @private
 */
const _escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * pollProcessingOrders(providerOverride?)
 *
 * Called by the cron job every N minutes.
 *
 * Finds all PROCESSING automatic orders with a providerOrderId, then groups
 * them by order.providerCode — the immutable slug snapshotted at order-creation
 * time. This is the race-condition fix: we never traverse product→provider,
 * so an admin changing a product's provider cannot corrupt in-flight orders.
 *
 * Per-group:
 *   1. Resolve the provider doc from DB by slug (not by product)
 *   2. Call adapter.checkOrders(ids) — one HTTP batch call per provider
 *   3. For each result:
 *       Completed / accept    → COMPLETED
 *       Cancelled / reject    → FAILED + refund  (via processOrderStatusResult)
 *       wait / Pending / 5xx  → leave PROCESSING, increment retryCount
 *
 * @param {Object|null} [providerOverride]  - single mock provider (tests only)
 * @returns {Promise<{ checked, completed, failed, pending, errors }>}
 */
const pollProcessingOrders = async (providerOverride = null) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    const stats = { checked: 0, completed: 0, failed: 0, pending: 0, manualReview: 0, errors: [] };

    // ── 1. Fetch all PROCESSING automatic orders with a provider-side ID ──────
    const processingOrders = await Order.find({
        status: ORDER_STATUS.PROCESSING,
        executionType: ORDER_EXECUTION_TYPES.AUTOMATIC,
        $or: [
            { providerOrderId: { $ne: null } },
            { providerCode: XENA_PROVIDER_SLUG },
            { providerStatus: 'PLACEMENT_UNCERTAIN', providerOrderId: null },
        ],
    }).sort({ lastCheckedAt: 1 }).limit(200);  // oldest-checked first, cap 200/run

    if (!processingOrders.length) return stats;

    // ── 2. Dead-Letter Kill-Switch ────────────────────────────────────────────
    // Partition orders into exhausted (retryCount >= MAX_RETRY_COUNT) and healthy.
    // Exhausted orders are moved to MANUAL_REVIEW RIGHT NOW — NO provider API call
    // is made for them. This prevents infinite loops when a provider goes offline.
    const exhausted = [];
    let healthy   = [];

    for (const order of processingOrders) {
        if (order.retryCount >= MAX_RETRY_COUNT) {
            exhausted.push(order);
        } else {
            healthy.push(order);
        }
    }

    if (exhausted.length) {
        const now = new Date();
        console.warn(
            `[FulfillmentCron] Kill-switch: ${exhausted.length} order(s) exceeded ` +
            `MAX_RETRY_COUNT (${MAX_RETRY_COUNT}) — moving to MANUAL_REVIEW.`
        );

        await Promise.all(exhausted.map(async (order) => {
            try {
                await Order.findByIdAndUpdate(order._id, {
                    $set: {
                        status: ORDER_STATUS.MANUAL_REVIEW,
                        lastCheckedAt: now,
                    },
                });

                createAuditLog({
                    actorId:    order.userId,
                    actorRole:  ACTOR_ROLES.SYSTEM,
                    action:     PROVIDER_ACTIONS.RETRY_LIMIT_EXCEEDED,
                    entityType: ENTITY_TYPES.ORDER,
                    entityId:   order._id,
                    metadata: {
                        orderId:        order._id.toString(),
                        providerOrderId: order.providerOrderId,
                        providerCode:   order.providerCode,
                        retryCount:     order.retryCount,
                        maxRetryCount:  MAX_RETRY_COUNT,
                        reason:         'PROVIDER_OFFLINE_OR_STUCK',
                    },
                });

                stats.manualReview++;
                console.warn(
                    `[FulfillmentCron] Order ${order._id} (provider: ${order.providerCode}) ` +
                    `→ MANUAL_REVIEW (retryCount=${order.retryCount})`
                );
            } catch (err) {
                stats.errors.push(`[DLQ:${order._id}] ${err.message}`);
                console.error(
                    `[FulfillmentCron] Failed to move order ${order._id} to MANUAL_REVIEW:`,
                    err.message
                );
            }
        }));
    }

    // Bail early if every order was exhausted
    if (!healthy.length) {
        console.log(
            `[FulfillmentCron] Done (all orders exhausted). ` +
            `manualReview=${stats.manualReview} errors=${stats.errors.length}`
        );
        return stats;
    }

    stats.checked = healthy.length;
    healthy = await reconcileXenaMissingProviderOrderIds(healthy, stats);

    if (!healthy.length) {
        return stats;
    }
    console.log(`[FulfillmentCron] Checking ${healthy.length} healthy PROCESSING order(s)…`);


    // ── Helper: process results from a single provider batch ─────────────────
    const _applyResults = async (orders, statusResults) => {
        const resultMap = new Map(
            statusResults.map((r) => [String(r.providerOrderId), r])
        );

        for (const order of orders) {
            const statusResult = resultMap.get(String(order.providerOrderId));

            if (!statusResult) {
                // Provider didn't include this order  — skip this cycle
                stats.pending++;
                continue;
            }

            try {
                const { action } = await processOrderStatusResult(order, statusResult);
                if (action === 'completed') stats.completed++;
                else if (action === 'failed') stats.failed++;
                else stats.pending++;
            } catch (err) {
                stats.errors.push(`[${order._id}] ${err.message}`);
                console.error(`[FulfillmentCron] Error processing order ${order._id}:`, err.message);
                stats.pending++;
            }
        }
    };

    // ── Test / single-provider override ──────────────────────────────────────
    if (providerOverride) {
        const ids = healthy.map((o) => o.providerOrderId);
        let statusResults = [];
        try {
            // Support both method names for test mocks
            const batchFn = providerOverride.checkOrdersBatch ?? providerOverride.checkOrders;
            statusResults = await batchFn.call(providerOverride, ids);
        } catch (err) {
            stats.errors.push(`Batch check failed: ${err.message}`);
            console.error('[FulfillmentCron] checkOrders error (override):', err.message);
            return stats;
        }
        await _applyResults(healthy, statusResults);
        console.log(`[FulfillmentCron] Done (override). completed=${stats.completed} failed=${stats.failed} pending=${stats.pending}`);
        return stats;
    }

    // ── Production: group by order.providerCode (snapshot, race-condition safe) ──
    const groupsByCode = new Map();
    for (const order of healthy) {
        const code = String(order.providerCode || '').toLowerCase().trim() || '_unknown';
        if (!groupsByCode.has(code)) groupsByCode.set(code, []);
        groupsByCode.get(code).push(order);
    }

    for (const [code, orders] of groupsByCode) {
        try {
            // ── Resolve provider doc by slug snapshot (not by product) ────────
            const { Provider } = require('../providers/provider.model');
            const providerDoc = await Provider.findOne({
                $or: [
                    { slug: code },
                    { name: { $regex: `^${_escapeRegex(code)}$`, $options: 'i' } },
                ],
                isActive: true,
            });

            if (!providerDoc) {
                console.warn(
                    `[FulfillmentCron] No active provider for code "${code}" —` +
                    ` skipping ${orders.length} order(s). ` +
                    `(Provider may have been deactivated or renamed.)`
                );
                orders.forEach(() => stats.pending++);
                continue;
            }

            const adapter = getProviderAdapter(providerDoc, { strict: true });
            // A Canonical upstream can acknowledge an order after a placement
            // timeout. Recover by orderNumber, or _id for Brand One Card;
            // never apply generic recovery to non-idempotent Coin Recharge.
            const unresolved = orders.filter((order) => order.providerStatus === 'PLACEMENT_UNCERTAIN' && !order.providerOrderId && !isCoinRechargeOrder(order));
            for (const order of unresolved) {
                if (typeof adapter.checkOrderByReference !== 'function') { stats.pending++; continue; }
                try {
                    const recovered = await adapter.checkOrderByReference(isBrandOneCardOrder(order) ? String(order._id) : order.orderNumber);
                    if (recovered?.found && recovered.providerOrderId) {
                        await Order.findByIdAndUpdate(order._id, { $set: { providerOrderId: recovered.providerOrderId, providerStatus: recovered.providerStatus, providerRawResponse: recovered.rawResponse, providerOutcome: 'processing', lastCheckedAt: new Date() } });
                        order.providerOrderId = recovered.providerOrderId;
                        order.providerStatus = recovered.providerStatus;
                    } else {
                        const retryCount = order.retryCount + 1;
                        await Order.findByIdAndUpdate(order._id, { $set: { retryCount, lastCheckedAt: new Date(), ...(retryCount >= MAX_RETRY_COUNT ? { status: ORDER_STATUS.MANUAL_REVIEW } : {}) } });
                        if (retryCount >= MAX_RETRY_COUNT) stats.manualReview++; else stats.pending++;
                    }
                } catch (error) { stats.errors.push(`[${order._id}] reference recovery: ${error.message}`); stats.pending++; }
            }
            const normalOrders = orders.filter((order) => order.providerOrderId != null);
            if (!normalOrders.length) continue;
            const ids = normalOrders.map((o) => o.providerOrderId);

            // ── Call the provider batch-check endpoint ────────────────────────
            let statusResults = [];
            try {
                // Adapters expose checkOrders(); base may also alias checkOrdersBatch()
                const batchFn = adapter.checkOrders?.bind(adapter)
                    ?? adapter.checkOrdersBatch?.bind(adapter);

                if (!batchFn) {
                    throw new Error(`Adapter for "${code}" has no checkOrders / checkOrdersBatch method.`);
                }

                statusResults = await batchFn(ids);
            } catch (batchErr) {
                // Classify: transient network / 5xx → leave PROCESSING, do NOT fail orders.
                // Hard error (adapter bug, auth failure) → log as error.
                const isTransient =
                    batchErr.code === 'ECONNABORTED' ||
                    batchErr.code === 'ETIMEDOUT'    ||
                    batchErr.code === 'ECONNRESET'   ||
                    (batchErr.response?.status ?? 0) >= 500 ||
                    String(batchErr.message ?? '').toLowerCase().includes('timeout');

                console[isTransient ? 'warn' : 'error'](
                    `[FulfillmentCron] ${isTransient ? 'Transient error' : 'Error'} ` +
                    `checking batch for "${code}" (${orders.length} orders):`,
                    batchErr.message
                );

                // Leave all orders in this group PROCESSING  — cron will retry.
                orders.forEach(() => stats.pending++);
                stats.errors.push(`[${code}] ${batchErr.message}`);
                continue;   // don't crash the loop for other providers
            }

            await _applyResults(normalOrders, statusResults);

        } catch (groupErr) {
            // Unexpected crash (e.g. DB error) — log but keep going
            console.error(`[FulfillmentCron] Group "${code}" crashed:`, groupErr.message);
            orders.forEach(() => stats.errors.push(`[${code}] ${groupErr.message}`));
        }
    }

    console.log(
        `[FulfillmentCron] Done. ` +
        `checked=${stats.checked} completed=${stats.completed} ` +
        `failed=${stats.failed} pending=${stats.pending} ` +
        `manualReview=${stats.manualReview} errors=${stats.errors.length}`
    );
    return stats;
};

module.exports = {
    executeOrder,
    refundFailedOrder,
    processOrderStatusResult,
    pollProcessingOrders,
};

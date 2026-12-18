'use strict';

const mongoose = require('mongoose');
const { DepositRequest, DEPOSIT_STATUS } = require('./deposit.model');
const { User } = require('../users/user.model');
const { creditWalletDirect } = require('../wallet/wallet.service');
// convertUsdToUserCurrency removed — deposits now credit requestedAmount directly
const {
    NotFoundError,
    BusinessRuleError,
    AuthorizationError,
} = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { DEPOSIT_ACTIONS, WALLET_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { notifyNewDeposit, notifyDepositApproved, notifyDepositRejected } = require('../notifications/notification.service');
const { sendAdminNotification } = require('../whatsapp/whatsapp.service');

const safeParseJson = (value) => {
    if (typeof value !== 'string') return null;
    try {
        return JSON.parse(value);
    } catch (_) {
        return null;
    }
};

const normalizeSenderDetails = (source = {}) => {
    const rawDetails = source.senderDetails && typeof source.senderDetails === 'object'
        ? source.senderDetails
        : safeParseJson(source.senderDetails);
    const details = rawDetails && typeof rawDetails === 'object' ? rawDetails : {};
    const value = String(
        details.value
        || source.senderDetailValue
        || source.senderWalletAddress
        || source.senderWalletNumber
        || source.transferredFromNumber
        || ''
    ).trim();

    if (!value) return null;

    const methodType = String(
        details.methodType
        || details.type
        || source.paymentMethodType
        || ''
    ).trim().toLowerCase();
    const field = String(
        details.field
        || source.senderDetailField
        || (source.senderWalletAddress ? 'senderWalletAddress' : 'senderWalletNumber')
    ).trim();
    const label = String(
        details.label
        || (field === 'senderWalletAddress' || methodType === 'usdt'
            ? 'عنوان المحفظة المحول منها'
            : 'رقم المحفظة المحول منها')
    ).trim();

    return {
        methodType: methodType.slice(0, 64),
        field: field.slice(0, 64),
        label: label.slice(0, 128),
        value: value.slice(0, 200),
    };
};

const formatAdminWhatsAppValue = (value) => {
    if (value === undefined || value === null || value === '') return '-';
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value);
        } catch (_) {
            return '[object]';
        }
    }
    return String(value);
};

const formatSenderDetailsForWhatsApp = (senderDetails) => {
    if (!senderDetails) return '-';
    const label = senderDetails.label || senderDetails.field || 'بيانات المرسل';
    const value = senderDetails.value || '';
    const methodType = senderDetails.methodType ? ` (${senderDetails.methodType})` : '';
    return value ? `${label}${methodType}: ${value}` : '-';
};

const notifyAdminWhatsAppNewDeposit = ({ deposit, customer }) => {
    const customerName = customer?.name || 'غير متوفر';
    const customerEmail = customer?.email || 'غير متوفر';
    const shortId = String(deposit._id || '').slice(-6) || '-';

    const message = [
        'طلب شحن رصيد جديد',
        `رقم الطلب: ${shortId}`,
        `العميل: ${customerName} - ${customerEmail}`,
        `المبلغ: ${formatAdminWhatsAppValue(deposit.requestedAmount)} ${deposit.currency || '-'}`,
        `القيمة بالدولار: ${formatAdminWhatsAppValue(deposit.amountUsd)}`,
        `طريقة الدفع: ${deposit.paymentMethodId || '-'}`,
        `بيانات المرسل: ${formatSenderDetailsForWhatsApp(deposit.senderDetails)}`,
        `ملاحظات: ${deposit.notes || '-'}`,
    ].join('\n');

    sendAdminNotification(message, {
        event: 'DEPOSIT_REQUEST_CREATED',
        depositId: deposit._id?.toString?.() || String(deposit._id),
    }).then((result) => {
        if (result && result.success === false) {
            console.error('[WhatsApp] Admin deposit notification failed:', result.error || 'Unknown error');
        }
    }).catch((err) => {
        console.error('[WhatsApp] Admin deposit notification failed:', err.message);
    });
};

// =============================================================================
// CREATE
// =============================================================================

/**
 * Customer creates a new deposit request (multi-currency).
 *
 * Business rules:
 *   - User must exist and be ACTIVE (enforced upstream by requireActiveUser middleware).
 *   - requestedAmount must be > 0 (enforced by schema).
 *   - amountUsd is pre-calculated by the controller using the frozen exchangeRate.
 *   - No wallet credit at this stage; the request is PENDING until admin review.
 *   - Multiple concurrent PENDING deposits are allowed.
 *
 * Audit: DEPOSIT_REQUESTED — fire-and-forget after save.
 *
 * @param {Object} params
 * @param {string|ObjectId} params.userId
 * @param {string}          params.paymentMethodId
 * @param {number}          params.requestedAmount
 * @param {string}          params.currency
 * @param {number}          params.exchangeRate
 * @param {number}          params.amountUsd
 * @param {string}          params.receiptImage
 * @param {string|null}     [params.notes]
 * @param {Object|null}     [params.senderDetails]
 * @param {Object|null}     [params.auditContext]
 *
 * @returns {Promise<DepositRequest>}
 */
const createDepositRequest = async ({
    userId,
    paymentMethodId,
    requestedAmount,
    currency,
    exchangeRate,
    amountUsd,
    receiptImage,
    notes = null,
    senderDetails = null,
    auditContext = null,
}) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    // Confirm user exists (belt-and-suspenders — middleware already checks ACTIVE)
    const user = await User.findById(userId).select('_id name email role');
    if (!user) throw new NotFoundError('User');

    const deposit = await DepositRequest.create({
        userId,
        paymentMethodId,
        requestedAmount: Number(parseFloat(requestedAmount).toFixed(2)),
        currency,
        exchangeRate,
        amountUsd: Number(parseFloat(amountUsd).toFixed(2)),
        receiptImage,
        notes,
        senderDetails,
        status: DEPOSIT_STATUS.PENDING,
    });

    // Audit: fire-and-forget
    createAuditLog({
        actorId: auditContext?.actorId ?? userId,
        actorRole: auditContext?.actorRole ?? ACTOR_ROLES.CUSTOMER,
        action: DEPOSIT_ACTIONS.REQUESTED,
        entityType: ENTITY_TYPES.DEPOSIT,
        entityId: deposit._id,
        metadata: {
            userId: userId.toString(),
            paymentMethodId,
            requestedAmount: deposit.requestedAmount,
            currency,
            exchangeRate,
            amountUsd: deposit.amountUsd,
            senderDetails,
        },
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null,
    });

    notifyNewDeposit(deposit);
    notifyAdminWhatsAppNewDeposit({ deposit, customer: user });

    return deposit;
};

// =============================================================================
// APPROVE
// =============================================================================

/**
 * Admin approves a deposit request and credits the user's wallet with amountUsd.
 *
 * All mutations use an atomic compare-and-swap on { _id, status: PENDING }:
 *   1. Load and validate the deposit.
 *   2. Atomic findOneAndUpdate — prevents double-approval even under
 *      concurrent requests (no-op if status changed).
 *   3. Atomically credit the user's wallet with the pre-calculated amountUsd.
 *
 * Concurrency safety:
 *   findOneAndUpdate with { _id, status: PENDING } acts as a compare-and-swap.
 *   The first concurrent approve wins; the second finds no matching document
 *   (status is no longer PENDING) and throws DEPOSIT_ALREADY_APPROVED.
 *
 * Audit: DEPOSIT_APPROVED + WALLET_CREDIT — both fire-and-forget AFTER commit.
 *
 * @param {string|ObjectId} depositId
 * @param {string|ObjectId} adminId
 * @param {Object|null}     [auditContext]
 *
 * @returns {Promise<DepositRequest>}
 */
const runDepositTestHook = async (hook, payload) => {
    if (!hook) return;
    if (process.env.NODE_ENV !== 'test') throw new Error('Deposit test hooks are only available in NODE_ENV=test.');
    await hook(payload);
};

const approveDeposit = async (depositId, adminId, adminOverrides = {}, auditContext = null, testHooks = {}) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    const mongoose = require('mongoose');
    const session = await mongoose.startSession();
    let committed;
    try {
        await session.withTransaction(async () => {
            require('../../shared/security/emergency').assertExecutionAllowed();
            const deposit = await DepositRequest.findById(depositId).session(session);
            if (!deposit) throw new NotFoundError('DepositRequest');
            if (deposit.status !== DEPOSIT_STATUS.PENDING) throw new BusinessRuleError('Deposit has already been reviewed.', deposit.status === DEPOSIT_STATUS.APPROVED ? 'DEPOSIT_ALREADY_APPROVED' : 'DEPOSIT_ALREADY_REJECTED');
            const originalRequestedAmount = deposit.requestedAmount;
            const originalCurrency = deposit.currency;
            const amount = Math.round(Number(adminOverrides.amount ?? deposit.requestedAmount) * 100) / 100;
            if (!Number.isFinite(amount) || amount <= 0) throw new BusinessRuleError('Invalid deposit amount.', 'INVALID_AMOUNT');
            const currency = String(adminOverrides.currency || deposit.currency || 'USD').toUpperCase();
            const user = await User.findById(deposit.userId).session(session);
            if (!user) throw new NotFoundError('User');
            const walletCurrency = String(user.currency || 'USD').toUpperCase();
            let credit = amount;
            let appliedFromRate = null;
            let appliedToRate = null;
            if (currency !== walletCurrency) {
                const { getConversionRate } = require('../../services/currencyConverter.service');
                const from = await getConversionRate(currency);
                const to = await getConversionRate(walletCurrency);
                if (!Number.isFinite(from) || from <= 0 || !Number.isFinite(to) || to <= 0) throw new BusinessRuleError('Invalid conversion rate.', 'INVALID_RATE');
                credit = Math.round((amount / from) * to * 100) / 100;
                appliedFromRate = from;
                appliedToRate = to;
            }
            deposit.status = DEPOSIT_STATUS.APPROVED;
            deposit.reviewedBy = adminId;
            deposit.reviewedAt = new Date();
            deposit.requestedAmount = amount;
            deposit.currency = currency;
            if (adminOverrides.adminNotes) deposit.adminNotes = String(adminOverrides.adminNotes).trim();
            await deposit.save({ session });
            await runDepositTestHook(testHooks.beforeWalletUpdate, { deposit });
            await creditWalletDirect({ userId: user._id, amount: credit, reference: deposit._id,
                description: `Deposit #${String(deposit._id).slice(-6)} (${amount} ${currency})`, session, testHooks: testHooks.wallet });
            await runDepositTestHook(testHooks.afterWalletCreditBeforeCommission, { deposit });
            const commissionOutcome = await require('../referrals/referralCommission.service').processDepositReferralCommission({
                deposit, sourceAmount: amount, sourceCurrency: currency, sourceCompletedAt: deposit.reviewedAt, session, testHooks: testHooks.commission,
            });
            committed = { referralCommissionOutcome: commissionOutcome?.outcome ?? null, referralCommissionId: commissionOutcome?.commission?._id?.toString() ?? null, userId: user._id, walletCreditAmount: credit, walletCurrency, finalAmount: amount, finalCurrency: currency,
                appliedFromRate, appliedToRate, originalRequestedAmount, originalCurrency, adminOverrideApplied: Boolean(adminOverrides.amount || adminOverrides.currency), reviewedBy: adminId };
            await require('../../shared/security/securityEvent').write('DEPOSIT_APPROVED', 'SUCCESS', { ...committed, depositId }, session);
            require('../../shared/security/emergency').assertExecutionAllowed();
        });
    } finally { await session.endSession(); }
    const actorId = auditContext?.actorId ?? adminId;
    const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.ADMIN;
    createAuditLog({ actorId, actorRole, action: DEPOSIT_ACTIONS.APPROVED, entityType: ENTITY_TYPES.DEPOSIT, entityId: depositId, metadata: committed });
    createAuditLog({ actorId, actorRole, action: WALLET_ACTIONS.CREDIT, entityType: ENTITY_TYPES.WALLET, entityId: committed.userId, metadata: { ...committed, depositId, reason: 'DEPOSIT_APPROVED' } });
    const populated = await DepositRequest.findById(depositId).populate('userId', 'name email avatar currency walletBalance').populate('reviewedBy', 'name email');
    notifyDepositApproved(populated);
    return populated;
};

// =============================================================================
// REJECT
// =============================================================================

/**
 * Admin rejects a deposit request.
 *
 * Only PENDING requests can be rejected.
 * No financial operation is performed — wallet is untouched.
 *
 * Audit: DEPOSIT_REJECTED — fire-and-forget after save.
 *
 * @param {string|ObjectId} depositId
 * @param {string|ObjectId} adminId
 * @param {string|null}     [adminNotes]      - optional reason for rejection
 * @param {Object|null}     [auditContext]
 *
 * @returns {Promise<DepositRequest>}
 */
const rejectDeposit = async (depositId, adminId, adminNotes = null, auditContext = null) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    const deposit = await DepositRequest.findById(depositId);
    if (!deposit) throw new NotFoundError('DepositRequest');

    if (deposit.status === DEPOSIT_STATUS.REJECTED) {
        throw new BusinessRuleError(
            'This deposit request has already been rejected.',
            'DEPOSIT_ALREADY_REJECTED'
        );
    }
    if (deposit.status === DEPOSIT_STATUS.APPROVED) {
        throw new BusinessRuleError(
            'An approved deposit cannot be rejected. It has already been credited.',
            'DEPOSIT_ALREADY_APPROVED'
        );
    }

    deposit.status = DEPOSIT_STATUS.REJECTED;
    deposit.reviewedBy = adminId;
    deposit.reviewedAt = new Date();
    if (adminNotes) deposit.adminNotes = adminNotes;
    await deposit.save();

    // Audit: fire-and-forget after save
    createAuditLog({
        actorId: auditContext?.actorId ?? adminId,
        actorRole: auditContext?.actorRole ?? ACTOR_ROLES.ADMIN,
        action: DEPOSIT_ACTIONS.REJECTED,
        entityType: ENTITY_TYPES.DEPOSIT,
        entityId: deposit._id,
        metadata: {
            userId: deposit.userId.toString(),
            requestedAmount: deposit.requestedAmount,
            currency: deposit.currency,
            amountUsd: deposit.amountUsd,
            adminNotes: adminNotes || null,
            reviewedBy: adminId.toString(),
        },
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null,
    });

    // Notification: fire-and-forget
    notifyDepositRejected(deposit, adminNotes);

    return deposit;
};

// =============================================================================
// QUERIES
// =============================================================================

/**
 * Admin: list deposit requests with optional status filter, paginated.
 * Sorted newest-first so the most recent requests appear on Page 1.
 */
const listDeposits = async ({ page = 1, limit = 20, status, search } = {}) => {
    const filter = {};
    // Enforce uppercase to match DEPOSIT_STATUS enum (PENDING, APPROVED, REJECTED)
    if (status) filter.status = String(status).toUpperCase();

    // Search by user name or email
    if (search && String(search).trim()) {
        const regex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const matchingUsers = await User.find({
            $or: [{ name: regex }, { email: regex }],
        }).select('_id').lean();
        filter.userId = { $in: matchingUsers.map((u) => u._id) };
    }

    const skip = (page - 1) * limit;

    const [deposits, total, summaryStats] = await Promise.all([
        DepositRequest.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('userId', 'name email walletBalance currency')
            .populate('reviewedBy', 'name email'),
        DepositRequest.countDocuments(filter),
        // Base stats — always unfiltered so dashboard cards remain stable
        DepositRequest.aggregate([
            {
                $group: {
                    _id: null,
                    total: { $sum: 1 },
                    pending: { $sum: { $cond: [{ $eq: ['$status', DEPOSIT_STATUS.PENDING] }, 1, 0] } },
                    approved: { $sum: { $cond: [{ $eq: ['$status', DEPOSIT_STATUS.APPROVED] }, 1, 0] } },
                },
            },
        ]).then((r) => r[0] || { total: 0, pending: 0, approved: 0 }),
    ]);

    return {
        deposits,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        summary: {
            totalDeposits: summaryStats.total,
            pendingCount: summaryStats.pending,
            approvedCount: summaryStats.approved,
        },
    };
};

/**
 * Customer: list their own deposit requests, paginated.
 * Sorted newest-first.
 */
const listMyDeposits = async (userId, { page = 1, limit = 20, status } = {}) => {
    const filter = { userId };
    if (status) filter.status = status;

    const skip = (page - 1) * limit;

    const [deposits, total] = await Promise.all([
        DepositRequest.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit),
        DepositRequest.countDocuments(filter),
    ]);

    return {
        deposits,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
};

/**
 * Get a single deposit request by ID.
 * Customers may only see their own; admins may see any.
 *
 * @param {string|ObjectId}      depositId
 * @param {string|ObjectId|null} [requestingUserId] - if set, enforces ownership
 */
const getDepositById = async (depositId, requestingUserId = null) => {
    const deposit = await DepositRequest.findById(depositId)
        .populate('userId', 'name email')
        .populate('reviewedBy', 'name email');

    if (!deposit) throw new NotFoundError('DepositRequest');

    if (requestingUserId && deposit.userId._id.toString() !== requestingUserId.toString()) {
        throw new AuthorizationError('You do not have permission to view this deposit request.');
    }

    return deposit;
};

// =============================================================================
// UPDATE PENDING DEPOSIT
// =============================================================================

/**
 * Update a PENDING deposit request (admin editing fields).
 *
 * Guard: strictly rejects updates if the deposit is NOT in PENDING status.
 *
 * @param {string}          depositId
 * @param {Object}          data
 * @param {number}          [data.requestedAmount]
 * @param {string|ObjectId} adminId
 *
 * @returns {Promise<DepositRequest>}
 */
const updatePendingDeposit = async (depositId, data, adminId) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    const deposit = await DepositRequest.findById(depositId);
    if (!deposit) throw new NotFoundError('Deposit request');

    if (deposit.status !== DEPOSIT_STATUS.PENDING) {
        throw new BusinessRuleError(
            `Cannot update a ${deposit.status.toLowerCase()} deposit. Only PENDING deposits can be edited.`,
            'DEPOSIT_NOT_PENDING'
        );
    }

    const before = {
        requestedAmount: deposit.requestedAmount,
    };

    if (data.requestedAmount !== undefined) {
        deposit.requestedAmount = Number(parseFloat(data.requestedAmount).toFixed(2));
        // Recalculate amountUsd with stored exchangeRate
        deposit.amountUsd = Number((deposit.requestedAmount / deposit.exchangeRate).toFixed(2));
    }

    await deposit.save();

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: DEPOSIT_ACTIONS.UPDATED,
        entityType: ENTITY_TYPES.DEPOSIT,
        entityId: deposit._id,
        metadata: {
            before,
            after: {
                requestedAmount: deposit.requestedAmount,
                amountUsd: deposit.amountUsd,
            },
        },
    });

    return deposit;
};

module.exports = {
    createDepositRequest,
    approveDeposit,
    rejectDeposit,
    listDeposits,
    listMyDeposits,
    getDepositById,
    updatePendingDeposit,
    normalizeSenderDetails,
};

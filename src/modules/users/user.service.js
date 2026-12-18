'use strict';

const { User, ROLES, USER_STATUS } = require('./user.model');
const Group = require('../groups/group.model');
const { NotFoundError, ConflictError, BusinessRuleError } = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { USER_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { notifyAccountApproved } = require('../notifications/notification.service');

/** Shared populate projection for group fields shown in user responses. */
const GROUP_PROJECTION = 'name percentage isActive';

// Atomic optional configuration during approval; currency conversion is never
// performed here. All financial and group permissions remain independent.
const approveWithConfiguration = async (targetUserId, adminId, configuration, auditContext = null) => {
    const mongoose = require('mongoose');
    const allowed = ['currency', 'groupId', 'creditLimit'];
    if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration) || Object.keys(configuration).some(key => !allowed.includes(key))) throw new BusinessRuleError('Unsupported approval configuration.', 'APPROVAL_CONFIGURATION_FORBIDDEN');
    if (!mongoose.isValidObjectId(targetUserId)) throw new BusinessRuleError('Invalid account identifier.', 'INVALID_ID');
    if (configuration.currency !== undefined && (typeof configuration.currency !== 'string' || !/^[A-Z]{3}$/.test(configuration.currency))) throw new BusinessRuleError('Invalid selected currency.', 'APPROVAL_CURRENCY_INVALID');
    if (configuration.groupId !== undefined && !mongoose.isValidObjectId(configuration.groupId)) throw new BusinessRuleError('Invalid selected group.', 'APPROVAL_DATA_INCOMPLETE');
    if (configuration.creditLimit !== undefined && (typeof configuration.creditLimit !== 'number' || !Number.isFinite(configuration.creditLimit) || configuration.creditLimit < 0)) throw new BusinessRuleError('Invalid credit limit.', 'APPROVAL_DATA_INCOMPLETE');
    const operationId = auditContext?.operationId;
    if (operationId !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) throw new BusinessRuleError('Invalid approval operation ID.', 'APPROVAL_OPERATION_INVALID');
    const fingerprint = require('node:crypto').createHash('sha256').update(JSON.stringify([configuration.currency ?? null, configuration.groupId ?? null, configuration.creditLimit ?? null])).digest('hex');
    const security = require('../../shared/security/accountAuthorization');
    await security.authorizeMutation(adminId, targetUserId, 'CONFIRM_ACCOUNTS', { status: 'ACTIVE' });
    if (configuration.groupId !== undefined) await security.authorizeMutation(adminId, targetUserId, 'MANAGE_USERS', { groupId: configuration.groupId });
    if (configuration.creditLimit !== undefined) await security.authorizeMutation(adminId, targetUserId, 'MANAGE_USERS', { creditLimit: configuration.creditLimit });
    const actor = await User.findById(adminId).select('role status deletedAt');
    if (!actor || actor.status !== USER_STATUS.ACTIVE || actor.deletedAt || !['ADMIN', 'SUPERVISOR'].includes(actor.role)) throw new (require('../../shared/errors/AppError').AuthorizationError)();
    const session = await mongoose.startSession(); let updatedUser; let previousStatus; let replay = false;
    try {
        await session.withTransaction(async () => {
            replay = false;
            const id = new mongoose.Types.ObjectId(String(targetUserId));
            let user = await User.collection.findOne({ _id: id }, { session });
            if (!user) throw new NotFoundError('User');
            const liveActor = await User.collection.findOne({ _id: actor._id }, { session });
            const permissions = Array.isArray(liveActor?.permissions) ? liveActor.permissions : [];
            if (!liveActor || liveActor.status !== USER_STATUS.ACTIVE || liveActor.deletedAt || !['ADMIN', 'SUPERVISOR'].includes(liveActor.role) ||
                (liveActor.role === 'SUPERVISOR' && (user.role !== 'CUSTOMER' || !permissions.includes('CONFIRM_ACCOUNTS') ||
                    (configuration.groupId !== undefined && !permissions.includes('MANAGE_USERS')) ||
                    (configuration.creditLimit !== undefined && (!permissions.includes('MANAGE_USERS') || !permissions.includes('MANAGE_WALLET')))))) {
                throw new (require('../../shared/errors/AppError').AuthorizationError)();
            }
            const actorLock = await User.collection.updateOne({ _id: liveActor._id, status: liveActor.status, role: liveActor.role, permissions: liveActor.permissions, deletedAt: liveActor.deletedAt ?? null }, { $inc: { approvalAuthRevision: 1 } }, { session });
            if (actorLock.matchedCount !== 1) throw new ConflictError('Administrator permissions changed; retry.');
            if (user.status === USER_STATUS.ACTIVE) {
                if (operationId && user.approvalOperationId === operationId && String(user.approvalOperationActor) === String(actor._id) && user.approvalOperationFingerprint === fingerprint) {
                    updatedUser = await User.findById(id).select('-password').session(session); replay = true; return;
                }
                if (operationId && user.approvalOperationId === operationId) throw new ConflictError('Approval operation ID already used.');
                throw new BusinessRuleError('This account is already active.', 'ALREADY_ACTIVE');
            }
            if (operationId && user.approvalOperationId === operationId) throw new ConflictError('Approval operation ID already used.');
            if (![USER_STATUS.PENDING, USER_STATUS.REJECTED].includes(user.status) || user.deletedAt) throw new BusinessRuleError('Account requires manual review.', 'APPROVAL_STATE_INVALID');
            previousStatus = user.status;
            if (typeof user.currency !== 'string' || !/^[A-Z]{3}$/.test(user.currency)) throw new BusinessRuleError('Account currency requires reconciliation.', 'APPROVAL_CURRENCY_INVALID');
            if (configuration.currency !== undefined && configuration.currency !== user.currency) {
                const isolated = process.env.NODE_ENV === 'test' && process.env.SAFE_LOCAL_PRODUCTION_MODE === 'true' && process.env.CURRENCY_CONVERSION_ISOLATED_TEST === 'true' && Boolean(process.env.MONGO_TEST_URI) && process.env.MONGO_URI === process.env.MONGO_TEST_URI && /^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//.test(process.env.MONGO_TEST_URI);
                const explicitlyEnabled = process.env.NODE_ENV === 'production' && process.env.CURRENCY_CONVERSION_ENABLED === 'true';
                if (!(isolated || explicitlyEnabled)) throw new BusinessRuleError('Currency conversion requires reconciliation.', 'CURRENCY_CONVERSION_RECONCILIATION_REQUIRED');
                await require('../../shared/security/atomicCurrencyConversion').convert({ accountId: id, targetCurrency: configuration.currency, operationId: auditContext?.operationId, accessToken: auditContext?.accessToken }, { session });
                user = await User.collection.findOne({ _id: id }, { session });
            }
            if (!['walletBalance', 'creditLimit', 'creditUsed'].every(field => typeof user[field] === 'number' && Number.isFinite(user[field])) || user.creditLimit < 0 || user.creditUsed < 0 || !user.groupId || !mongoose.isValidObjectId(user.groupId)) throw new BusinessRuleError('Account data requires reconciliation.', 'APPROVAL_DATA_INCOMPLETE');
            const { Currency } = require('../currency/currency.model');
            // A write to each referenced configuration document makes an
            // overlapping deactivation/delete conflict with this transaction.
            // Native collection writes deliberately avoid timestamps and model
            // save hooks; the additive internal counter is not business data.
            const currencyLock = await Currency.collection.updateOne({ code: user.currency, isActive: true }, { $inc: { approvalRevision: 1 } }, { session });
            if (currencyLock.matchedCount !== 1) throw new BusinessRuleError('Account currency is unavailable.', 'APPROVAL_CURRENCY_UNAVAILABLE');
            const groupId = configuration.groupId ? new mongoose.Types.ObjectId(String(configuration.groupId)) : user.groupId;
            const groupLock = await Group.collection.updateOne({ _id: groupId, isActive: true, deletedAt: null }, { $inc: { approvalRevision: 1 } }, { session });
            if (groupLock.matchedCount !== 1) throw new BusinessRuleError('Selected group is unavailable.', 'APPROVAL_DATA_INCOMPLETE');
            const update = { status: USER_STATUS.ACTIVE, verified: true, approvedBy: adminId, approvedAt: new Date() };
            if (operationId) Object.assign(update, { approvalOperationId: operationId, approvalOperationActor: actor._id, approvalOperationFingerprint: fingerprint });
            if (configuration.groupId !== undefined) update.groupId = groupId;
            if (configuration.creditLimit !== undefined) update.creditLimit = configuration.creditLimit;
            updatedUser = await User.findOneAndUpdate({ _id: id, status: user.status, currency: user.currency, groupId: user.groupId, walletBalance: user.walletBalance, creditLimit: user.creditLimit, creditUsed: user.creditUsed, deletedAt: user.deletedAt ?? null }, { $set: update, $unset: { emailVerificationToken: '', emailVerificationExpires: '', rejectedBy: '', rejectedAt: '' } }, { new: true, session, runValidators: true }).select('-password');
            if (!updatedUser) throw new ConflictError('Account changed during approval; reload and retry.');
            await require('../../shared/security/securityEvent').write('ACCOUNT_APPROVED_CONFIGURATION', 'SUCCESS', { targetId: String(id), previousGroupId: String(user.groupId), groupId: String(groupId), previousCreditLimit: user.creditLimit, creditLimit: configuration.creditLimit ?? user.creditLimit, currency: user.currency }, session, actor);
            if (configuration.creditLimit !== undefined) require('../../shared/security/emergency').assertExecutionAllowed();
        });
    } finally { await session.endSession(); }
    if (!replay) createAuditLog({ actorId: auditContext?.actorId ?? adminId, actorRole: auditContext?.actorRole ?? ACTOR_ROLES.ADMIN,
        action: USER_ACTIONS.APPROVED, entityType: ENTITY_TYPES.USER, entityId: targetUserId,
        metadata: { previousStatus, approvedBy: adminId }, ipAddress: auditContext?.ipAddress ?? null, userAgent: auditContext?.userAgent ?? null });
    if (!replay) notifyAccountApproved(targetUserId);
    return updatedUser.toSafeObject ? updatedUser.toSafeObject() : updatedUser.toObject();
};

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN: QUERIES
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Admin: List all users with optional filters.
 * Supports filtering by role, status, groupId.
 */
const listUsers = async ({ page = 1, limit = 20, role, status, groupId } = {}) => {
    const filter = {};
    if (role) filter.role = role;
    if (status) filter.status = status;
    if (groupId) filter.groupId = groupId;

    const skip = (page - 1) * limit;

    const [users, total] = await Promise.all([
        User.find(filter)
            .select('-password')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('groupId', GROUP_PROJECTION),
        User.countDocuments(filter),
    ]);

    return {
        users,
        pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
};

/**
 * Admin: Get a user by ID.
 */
const getUserById = async (id) => {
    const user = await User.findById(id)
        .select('-password')
        .populate('groupId', GROUP_PROJECTION);
    if (!user) throw new NotFoundError('User');
    return user;
};

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN: ACTIVATION LIFECYCLE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Admin: Approve a user account.
 *
 * @param {string|ObjectId} targetUserId
 * @param {string|ObjectId} adminId
 * @param {Object|null}     [auditContext] - from req.auditContext (optional)
 */
const approveUser = async (targetUserId, adminId, auditContext = null, configuration = {}) => {
    return approveWithConfiguration(targetUserId, adminId, configuration, auditContext);
};

/**
 * Admin: Reject a user account.
 *
 * @param {string|ObjectId} targetUserId
 * @param {string|ObjectId} adminId
 * @param {Object|null}     [auditContext] - from req.auditContext (optional)
 */
const rejectUser = async (targetUserId, adminId, auditContext = null) => {
    const user = await User.findById(targetUserId).select('-password');
    if (!user) throw new NotFoundError('User');

    if (user.status === USER_STATUS.REJECTED) {
        throw new BusinessRuleError(
            'This account is already rejected.',
            'ALREADY_REJECTED'
        );
    }

    const previousStatus = user.status;

    user.status = USER_STATUS.REJECTED;
    user.rejectedBy = adminId;
    user.rejectedAt = new Date();
    user.approvedBy = null;
    user.approvedAt = null;

    await user.save();

    // ── Audit: fire-and-forget, after successful save ──────────────────────────
    createAuditLog({
        actorId: auditContext?.actorId ?? adminId,
        actorRole: auditContext?.actorRole ?? ACTOR_ROLES.ADMIN,
        action: USER_ACTIONS.REJECTED,
        entityType: ENTITY_TYPES.USER,
        entityId: targetUserId,
        metadata: { previousStatus, rejectedBy: adminId },
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null,
    });

    return user.toSafeObject();
};

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN: GENERAL UPDATE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Admin: Update user fields (credit limit, name, groupId).
 * Activation lifecycle is intentionally handled via approveUser/rejectUser
 * so that all audit fields (approvedBy/At, rejectedBy/At) are always set correctly.
 */
const updateUser = async (id, { groupId, creditLimit, name }, actorId) => {
    await require('../../shared/security/accountAuthorization').authorizeMutation(actorId, id, 'MANAGE_USERS',
        creditLimit === undefined ? {} : { creditLimit });
    const user = await User.findById(id);
    if (!user) throw new NotFoundError('User');

    if (groupId !== undefined) {
        if (groupId !== null) {
            const group = await Group.findById(groupId);
            if (!group) throw new NotFoundError('Group');
            if (!group.isActive) {
                throw new BusinessRuleError(
                    `Group '${group.name}' is inactive and cannot be assigned.`,
                    'GROUP_INACTIVE'
                );
            }
        }
        user.groupId = groupId;
    }

    if (creditLimit !== undefined) {
        if (creditLimit < 0) throw new BusinessRuleError('Credit limit cannot be negative.', 'INVALID_CREDIT_LIMIT');
        user.creditLimit = creditLimit;
    }

    if (name !== undefined) user.name = name;

    await user.save();
    return user.toSafeObject();
};

// ─────────────────────────────────────────────────────────────────────────────
// CUSTOMER: SELF-SERVICE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Customer: Get own profile.
 */
const getMyProfile = async (userId) => {
    const user = await User.findById(userId)
        .select('-password')
        .populate('groupId', GROUP_PROJECTION);
    if (!user) throw new NotFoundError('User');
    return user;
};

/**
 * Customer: Update own profile (self-service).
 * Only allows safe fields: name, email, phone, username, password.
 */
const updateMyProfile = async (userId, { name, email, phone, username, password, currentPassword }) => {
    const user = await User.findById(userId);
    if (!user) throw new NotFoundError('User');

    // A profile edit must never change the denomination of an existing wallet.
    if (email !== undefined && String(email).trim().toLowerCase() !== user.email) {
        throw new BusinessRuleError('Email changes require verified account recovery.', 'EMAIL_CHANGE_REQUIRES_VERIFICATION');
    }
    if (password !== undefined) {
        const credentials = await User.findById(userId).select('+password');
        if (typeof password !== 'string' || password.length < 12 || Buffer.byteLength(password) > 72) {
            throw new BusinessRuleError('Password must contain 12 to 72 bytes.', 'WEAK_PASSWORD');
        }
        if (typeof currentPassword !== 'string' || !credentials.password || !await credentials.comparePassword(currentPassword)) {
            throw new BusinessRuleError('A valid current password is required.', 'CURRENT_PASSWORD_REQUIRED');
        }
    }



    if (password || (email !== undefined && email !== user.email)) {
        const credentialUser = await User.findById(userId).select('+password');
        if (typeof currentPassword !== 'string' || !credentialUser.password || !await credentialUser.comparePassword(currentPassword)) throw new (require('../../shared/errors/AppError').AuthenticationError)('Current password required.');
        if (password && (typeof password !== 'string' || password.length < 12 || password.length > 128)) throw new BusinessRuleError('Password must contain 12 to 128 characters.');
        if (email !== undefined && email !== user.email) user.verified = false;
    }
    if (name !== undefined) user.name = name;
    if (email !== undefined) user.email = email;
    if (phone !== undefined) user.phone = phone;
    if (username !== undefined) user.username = username;

    if (password) {
        // The User model's pre-save hook should hash the password
        user.password = password;
    }

    await user.save();
    return user.toSafeObject ? user.toSafeObject() : user.toObject();
};

/**
 * Customer: Update own avatar (self-service).
 * Accepts a URL string or null/empty to clear.
 */
const updateMyAvatar = async (userId, avatar) => {
    const user = await User.findById(userId);
    if (!user) throw new NotFoundError('User');

    user.avatar = avatar || null;
    await user.save();
    return user.toSafeObject ? user.toSafeObject() : user.toObject();
};

module.exports = {
    listUsers,
    getUserById,
    approveUser,
    rejectUser,
    updateUser,
    getMyProfile,
    updateMyProfile,
    updateMyAvatar,
};

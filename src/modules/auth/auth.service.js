'use strict';

/**
 * auth.service.js
 *
 * Authentication business logic:
 *   - register          : email+password registration with email verification
 *   - login             : credential check + status + verification gate + 2FA gate
 *   - verifyEmail       : consume email token, mark verified
 *   - resendVerification: re-issue + re-send the verification email
 *   - loginWithGoogle   : called after successful passport OAuth callback
 *   - generate2FASecret : send email OTP before enabling 2FA
 *   - enable2FA         : confirm setup OTP and activate email OTP 2FA
 *   - disable2FA        : deactivate 2FA
 *   - verify2FA         : consume temp token + email OTP code to issue full JWT
 *
 * Security design:
 *   - Email verification tokens are stored as SHA-256 hashes (never raw)
 *   - Tokens expire in 24 hours
 *   - Password is never stored in raw form (bcrypt via model pre-save hook)
 *   - JWT is only issued when account is ACTIVE (approved by admin)
 *   - If 2FA is enabled, login issues a short-lived temp token (5 min)
 *     that must be exchanged via /verify-2fa for the full JWT
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../../config/config');
const { User, ROLES, USER_STATUS } = require('../users/user.model');
const { getHighestPercentageGroup } = require('../groups/group.service');
const emailService = require('../../services/email.service');
const {
    normalizeIncomingReferralCode,
    resolveReferralOwnerForNewUser,
    buildReferralAssignment,
    createUserWithReferralCodeRetry,
} = require('../referrals/referral.service');
const {
    AppError,
    AuthenticationError,
    ConflictError,
    BusinessRuleError,
    NotFoundError,
} = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { USER_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');

// ─── Private Helpers ──────────────────────────────────────────────────────────

const TWO_FACTOR_OTP_EXPIRY_MS = 5 * 60 * 1000;
const recordMfaEvent = async (user, outcome) => {
    const context = require('../../shared/security/requestContext').current();
    if (context) context.actor = user;
    await require('../../shared/security/securityEvent').write('MFA_CHALLENGE', outcome, { userId: user._id });
};

/** Sign full-session JWT for a user. */
const signToken = async (user, mfaVerified = false, absoluteExp = null, sid = null) => require('../../shared/security/tokens').sign(user, 'access', { mfaVerified, absoluteExp, sid });

/**
 * Sign a short-lived temporary JWT for 2FA-pending sessions.
 * This token CANNOT be used to access authenticated routes —
 * the authenticate middleware rejects tokens with purpose '2fa-pending'.
 */
const signTempToken = async (user, absoluteExp = null, sessionJti = null) => require('../../shared/security/tokens').sign(user, '2fa-pending', { absoluteExp, sessionJti });
const signStepUpToken = async (user, absoluteExp, sessionJti) => require('../../shared/security/tokens').sign(user, 'step-up-pending', { absoluteExp, sessionJti });

/**
 * Generate a cryptographically random token and its SHA-256 hash.
 *
 * @returns {{ rawToken: string, hashedToken: string }}
 */
const _generateVerificationToken = () => {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto
        .createHash('sha256')
        .update(rawToken)
        .digest('hex');
    return { rawToken, hashedToken };
};

/** Hash an incoming raw token for DB lookup. */
const _hashToken = (raw) =>
    crypto.createHash('sha256').update(raw).digest('hex');

const _hashOtp = (raw) =>
    crypto.createHmac('sha256', config.jwt.secret).update(raw).digest('hex');

const _generateTwoFactorOtp = () =>
    crypto.randomInt(0, 1000000).toString().padStart(6, '0');

const _safeCompareHash = (candidateHash, storedHash) => {
    if (!candidateHash || !storedHash) return false;

    const candidateBuffer = Buffer.from(candidateHash, 'hex');
    const storedBuffer = Buffer.from(storedHash, 'hex');

    return (
        candidateBuffer.length === storedBuffer.length &&
        crypto.timingSafeEqual(candidateBuffer, storedBuffer)
    );
};

// ─── register ─────────────────────────────────────────────────────────────────

/**
 * Register a new customer account.
 *
 * Business rules:
 *  1. Email must be unique.
 *  2. Assigned to the group with the highest markup percentage.
 *  3. Status starts as ACTIVE — no admin approval required.
 *  4. verified = false — user must click email link before login is allowed.
 *  5. A verification email is dispatched (fire-and-forget safe).
 */
const register = async ({ name, email, password, currency, country, phone, username, referralCode, refCode, ref, inviteCode }) => {
    // ── 1. Prevent duplicate accounts ─────────────────────────────────────────
    const normalizedReferralCode = normalizeIncomingReferralCode(referralCode, refCode, ref, inviteCode);
    const existing = await User.findOne({ email: email.toLowerCase() });
    if (existing) {
        if (normalizedReferralCode && existing.referralCode === normalizedReferralCode) {
            throw new AppError('You cannot use your own invitation code.', 400, 'SELF_REFERRAL_NOT_ALLOWED');
        }
        throw new ConflictError('email already exists');
    }

    if (username) {
        const existingUsername = await User.findOne({ username: username.toLowerCase() });
        if (existingUsername) {
            throw new ConflictError('username already exists');
        }
    }

    // ── 2. Pricing group ──────────────────────────────────────────────────────
    const group = await getHighestPercentageGroup();
    const referralOwner = normalizedReferralCode
        ? await resolveReferralOwnerForNewUser(normalizedReferralCode, email)
        : null;

    // ── 3. Verification token ─────────────────────────────────────────────────
    const { rawToken, hashedToken } = _generateVerificationToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);  // +24 h

    // ── 4. Create user ────────────────────────────────────────────────────────
    const user = await createUserWithReferralCodeRetry({
        name,
        email,
        password,
        role: ROLES.CUSTOMER,
        groupId: group._id,
        status: USER_STATUS.ACTIVE,
        verified: false,
        emailVerificationToken: hashedToken,
        emailVerificationExpires: expiresAt,
        currency: currency || 'USD',
        ...(country ? { country } : {}),
        ...(phone ? { phone } : {}),
        ...(username ? { username } : {}),
        ...buildReferralAssignment(referralOwner),
    });

    // ── 5. Audit (fire-and-forget) ────────────────────────────────────────────
    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES.CUSTOMER,
        action: USER_ACTIONS.REGISTERED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email, name: user.name, groupId: user.groupId },
    });

    // ── 6. Send verification email (fire-and-forget — never block registration) ──
    const baseUrl = process.env.APP_URL || 'http://localhost:5000';
    const verificationUrl = `${baseUrl}/api/auth/verify-email?token=${encodeURIComponent(rawToken)}`;

    emailService.sendVerificationEmail(user, rawToken).catch((err) => {
        console.error('[Auth] Failed to send verification email:', err.message);
    });

    return {
        user: user.toSafeObject(),
        message:
            'Registration successful! Please check your email to verify your account. ' +
            'Once verified, you can start using the platform immediately.',
    };
};

// ─── login ────────────────────────────────────────────────────────────────────

/**
 * Authenticate an existing user and issue a JWT.
 *
 * Gate order:
 *   1. User must exist
 *   2. Email must be verified
 *   3. Status must be ACTIVE (not PENDING / REJECTED)
 *   4. Password must match
 */
const login = async ({ email, password }) => {
    const user = await User.findOne({ email: email.toLowerCase() })
        .select('+password +verified');

    if (!user) {
        throw new AuthenticationError('Invalid email or password.');
    }

    // ── Gate 1: Email verification ────────────────────────────────────────────
    if (!user.verified) {
        throw new AuthenticationError(
            'Please verify your email address before logging in. ' +
            'Check your inbox for the verification link.'
        );
    }

    // ── Gate 2: Admin approval status ─────────────────────────────────────────
    if (user.status === USER_STATUS.PENDING) {
        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_BLOCKED,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { reason: 'PENDING', email: user.email },
        });

        throw new AuthenticationError(
            'Your account is awaiting admin approval. Please check back later.'
        );
    }

    if (user.status === USER_STATUS.REJECTED) {
        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_BLOCKED,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { reason: 'REJECTED', email: user.email },
        });

        throw new AuthenticationError(
            'Your account was rejected by an administrator. Please contact support.'
        );
    }

    // ── Gate 3: Password match ────────────────────────────────────────────────
    // Google OAuth users have no password — block password login for them
    if (!user.password) {
        throw new AuthenticationError(
            'This account uses Google Sign-In. Please log in with Google.'
        );
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
        throw new AuthenticationError('Invalid email or password.');
    }

    // ── Gate 4: Two-Factor Authentication ─────────────────────────────────────
    if (require('../../shared/security/tokens').requiresMfa(user)) {
        const plainOtp = _generateTwoFactorOtp();
        const tempToken = await signTempToken(user);

        user.twoFactorAttempts = 0;
    user.twoFactorOtp = _hashOtp(plainOtp);
        user.twoFactorOtpExpires = new Date(Date.now() + TWO_FACTOR_OTP_EXPIRY_MS);
        await user.save();

        await emailService.sendTwoFactorOtpEmail(user, plainOtp);

        createAuditLog({
            actorId: user._id,
            actorRole: ACTOR_ROLES[user.role] ?? user.role,
            action: USER_ACTIONS.LOGIN_SUCCESS,
            entityType: ENTITY_TYPES.USER,
            entityId: user._id,
            metadata: { email: user.email, twoFactorPending: true },
        });

        await recordMfaEvent(user, 'ISSUED');
        return { requires2FA: true, tempToken, email: user.email };
    }

    // ── 5. Issue full JWT ──────────────────────────────────────────────────────
    const context = require('../../shared/security/requestContext').current();
    if (context) context.actor = user;
    const token = await signToken(user);

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.LOGIN_SUCCESS,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    return { token, user: user.toSafeObject() };
};

// ─── verifyEmail ──────────────────────────────────────────────────────────────

/**
 * Consume an email verification token.
 *
 * @param {string} rawToken  — token from query string (un-hashed)
 * @returns {{ redirectUrl: string }}
 */
const verifyEmail = async (rawToken) => {
    if (!rawToken) {
        throw new BusinessRuleError('Verification token is required.', 'MISSING_TOKEN');
    }

    const hashedToken = _hashToken(rawToken);

    const user = await User.findOne({
        emailVerificationToken: hashedToken,
        emailVerificationExpires: { $gt: new Date() },
    }).select('+emailVerificationToken +emailVerificationExpires');

    if (!user) {
        throw new BusinessRuleError(
            'Verification link is invalid or has expired. Please request a new one.',
            'INVALID_OR_EXPIRED_TOKEN'
        );
    }

    // Mark as verified and clear token fields
    user.verified = true;
    user.emailVerificationToken = undefined;
    user.emailVerificationExpires = undefined;
    await user.save();

    return { redirectUrl: config.frontend.verifyRedirectUrl };
};

// ─── resendVerification ───────────────────────────────────────────────────────

/**
 * Re-issue and re-send a verification email.
 * Rate-limit is applied at the route level (express-rate-limit).
 *
 * @param {string} email
 */
const resendVerification = async (email) => {
    const user = await User.findOne({ email: email.toLowerCase() })
        .select('+emailVerificationToken +emailVerificationExpires +verified');

    if (!user) {
        // Avoid user enumeration — return same message as success
        return { message: 'If that email exists, a verification link has been sent.' };
    }

    if (user.verified) {
        throw new BusinessRuleError(
            'This account is already verified.',
            'ALREADY_VERIFIED'
        );
    }

    const { rawToken, hashedToken } = _generateVerificationToken();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    user.emailVerificationToken = hashedToken;
    user.emailVerificationExpires = expiresAt;
    await user.save();

    emailService.sendVerificationEmail(user, rawToken).catch((err) => {
        console.error('[Auth] Failed to resend verification email:', err.message);
    });

    return { message: 'If that email exists, a verification link has been sent.' };
};

// ─── loginWithGoogle ──────────────────────────────────────────────────────────

/**
 * Called by the Google OAuth callback route after Passport succeeds.
 * Issues a JWT for the authenticated user.
 *
 * Note: Google OAuth users bypass the email verification gate
 * because Google has already verified the email. They still need
 * admin approval (PENDING → ACTIVE) before accessing the platform.
 *
 * @param {Object} user  — User document from Passport strategy
 * @returns {{ token: string, user: Object, message?: string }}
 */
const loginWithGoogle = async (user) => {
    if (user.deletedAt) throw new AuthenticationError('Account is not available.');
    if (user.status === USER_STATUS.PENDING) {
        // Return a token-less response so the frontend can show the approval message.
        // Some frontends prefer a token even for pending users; adjust as needed.
        return {
            token: null,
            user: user.toSafeObject(),
            message: 'Your account is awaiting admin approval. You will be notified once activated.',
        };
    }

    if (user.status === USER_STATUS.REJECTED) {
        throw new AuthenticationError(
            'Your account was rejected by an administrator. Please contact support.'
        );
    }

    if (require('../../shared/security/tokens').requiresMfa(user)) {
        const plainOtp = _generateTwoFactorOtp();
        user.twoFactorAttempts = 0;
    user.twoFactorOtp = _hashOtp(plainOtp);
        user.twoFactorOtpExpires = new Date(Date.now() + TWO_FACTOR_OTP_EXPIRY_MS);
        await user.save();
        await emailService.sendTwoFactorOtpEmail(user, plainOtp);
        await recordMfaEvent(user, 'ISSUED');
        return { requires2FA: true, tempToken: await signTempToken(user), email: user.email };
    }
    const context = require('../../shared/security/requestContext').current();
    if (context) context.actor = user;
    const token = await signToken(user);

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.LOGIN_SUCCESS,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email, method: 'google-oauth' },
    });

    return { token, user: user.toSafeObject() };
};

// ─── generate2FASecret ────────────────────────────────────────────────────────

/**
 * Request email OTP verification before enabling 2FA.
 *
 * @param {string|ObjectId} userId
 * @returns {{ message: string }}
 */
const generate2FASecret = async (userId) => {
    const user = await User.findById(userId);
    if (!user) throw new NotFoundError('User');

    if (user.isTwoFactorEnabled) {
        throw new BusinessRuleError(
            '2FA is already enabled on this account.',
            'ALREADY_2FA_ENABLED'
        );
    }

    const plainOtp = _generateTwoFactorOtp();
    user.twoFactorAttempts = 0;
    user.twoFactorOtp = _hashOtp(plainOtp);
    user.twoFactorOtpExpires = new Date(Date.now() + TWO_FACTOR_OTP_EXPIRY_MS);
    await user.save();

    await emailService.sendTwoFactorOtpEmail(user, plainOtp);

    return { message: 'Verification code sent to email' };
};

// ─── enable2FA ────────────────────────────────────────────────────────────────

/**
 * Confirm email OTP and activate 2FA for a user.
 *
 * @param {string|ObjectId} userId
 * @param {string} code
 */
const enable2FA = async (userId, code) => {
    const user = await User.findById(userId).select('+twoFactorOtp +twoFactorOtpExpires');
    if (!user) throw new NotFoundError('User');

    if (user.isTwoFactorEnabled) {
        throw new BusinessRuleError(
            '2FA is already enabled on this account.',
            'ALREADY_2FA_ENABLED'
        );
    }

    if (
        !user.twoFactorOtp ||
        !user.twoFactorOtpExpires ||
        user.twoFactorOtpExpires.getTime() <= Date.now()
    ) {
        user.twoFactorOtp = null;
        user.twoFactorOtpExpires = null;
        await user.save();

        throw new AuthenticationError(
            '2FA setup verification has expired. Please request a new code.'
        );
    }

    // Reserve a bounded attempt before checking the submitted value.  The
    // conditional increment is the budget authority; a stale document cannot
    // allow concurrent requests to overspend it.
    const attempted = await User.findOneAndUpdate(
        { _id: user._id, sessionVersion: user.sessionVersion, isTwoFactorEnabled: false,
            twoFactorOtp: user.twoFactorOtp, twoFactorOtpExpires: { $gt: new Date() }, twoFactorAttempts: { $lt: 5 } },
        { $inc: { twoFactorAttempts: 1 } },
        { new: true }
    ).select('+twoFactorOtp +twoFactorOtpExpires');
    if (!attempted) throw new AuthenticationError('2FA setup challenge already consumed, expired, or locked. Please request a new code.');
    const isValid = _safeCompareHash(_hashOtp(String(code).trim()), attempted.twoFactorOtp);
    if (!isValid) throw new AuthenticationError('Invalid 2FA setup code. Please try again.');

    const enabled = await User.findOneAndUpdate({ _id: user._id, status: USER_STATUS.ACTIVE,
        sessionVersion: user.sessionVersion, isTwoFactorEnabled: false, twoFactorOtp: attempted.twoFactorOtp,
        twoFactorOtpExpires: { $gt: new Date() }, twoFactorAttempts: { $lte: 5 } },
        { $set: { isTwoFactorEnabled: true, twoFactorOtp: null, twoFactorOtpExpires: null } }, { new: true });
    if (!enabled) throw new AuthenticationError('2FA setup challenge already consumed or revoked.');

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.TWO_FACTOR_ENABLED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    return { message: '2FA has been successfully enabled.' };
};

// ─── disable2FA ───────────────────────────────────────────────────────────────

/**
 * Disable 2FA for a user. Requires a valid password to prevent unauthorized disabling.
 *
 * @param {string|ObjectId} userId
 * @param {{ password?: string }} credentials
 */
const disable2FA = async (userId, { password } = {}) => {
    const user = await User.findById(userId).select('+password');
    if (!user) throw new NotFoundError('User');

    if (['ADMIN', 'SUPERVISOR'].includes(user.role)) throw new BusinessRuleError('MFA is mandatory for privileged accounts.', 'MFA_REQUIRED');

    if (!user.isTwoFactorEnabled) {
        throw new BusinessRuleError(
            '2FA is not currently enabled on this account.',
            'NOT_2FA_ENABLED'
        );
    }

    // Require at least one proof of identity
    let verified = false;

    if (password && user.password) {
        verified = await user.comparePassword(password);
    }

    if (!verified) {
        throw new AuthenticationError(
            'Invalid credentials. Provide a valid password to disable 2FA.'
        );
    }

    user.isTwoFactorEnabled = false;
    user.twoFactorOtp = null;
    user.twoFactorOtpExpires = null;
    await user.save();

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.TWO_FACTOR_DISABLED,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email },
    });

    return { message: '2FA has been successfully disabled.' };
};

// ─── same-session step-up ─────────────────────────────────────────────────────

// Starts a purpose-bound MFA challenge from a valid access session. The caller's
// verified JWT expiry is carried as an upper bound, so completing step-up cannot
// extend the original absolute session lifetime.
const requestStepUp = async (userId, accessExpiry, sessionJti) => {
    const user = await User.findById(userId).select('+twoFactorSessionJti');
    if (!user) throw new AuthenticationError('Session is no longer valid. Please log in.');
    if (!require('../../shared/security/tokens').requiresMfa(user)) throw new AuthenticationError('MFA is required for step-up verification.');
    const expiry = Number(accessExpiry);
    if (!Number.isSafeInteger(expiry) || expiry <= Math.floor(Date.now() / 1000)) throw new AuthenticationError('Session has expired. Please log in again.');
    const plainOtp = _generateTwoFactorOtp();
    user.twoFactorAttempts = 0;
    user.twoFactorOtp = _hashOtp(plainOtp);
    user.twoFactorSessionJti = String(sessionJti || '');
    user.twoFactorOtpExpires = new Date(Date.now() + TWO_FACTOR_OTP_EXPIRY_MS);
    await user.save();
    await emailService.sendTwoFactorOtpEmail(user, plainOtp);
    await recordMfaEvent(user, 'ISSUED');
    return { requires2FA: true, tempToken: await signStepUpToken(user, expiry, sessionJti), email: user.email };
};

// ─── verify2FA ────────────────────────────────────────────────────────────────

/**
 * Exchange a 2FA-pending temp token + email OTP code for a full auth JWT.
 *
 * @param {string} tempToken — short-lived JWT from login() when 2FA is enabled
 * @param {string} code      — 6-digit email OTP
 * @returns {{ token: string, user: Object }}
 */
const verify2FA = async (tempToken, code, sourceAuth = null) => {
    // 1. Verify the temp token
    let decoded;
    try {
        decoded = require('../../shared/security/tokens').verify(tempToken, sourceAuth ? 'step-up-pending' : '2fa-pending');
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            throw new AuthenticationError(
                '2FA verification has expired. Please log in again.'
            );
        }
        throw new AuthenticationError('Invalid temporary token.');
    }

    // Must be a 2FA-pending token
    if (decoded.purpose !== (sourceAuth ? 'step-up-pending' : '2fa-pending')) {
        throw new AuthenticationError('Invalid temporary token.');
    }

    // 2. Load user + pending email OTP
    const user = await User.findById(decoded.id).select('+twoFactorOtp +twoFactorOtpExpires +twoFactorSessionJti');
    if (!user) {
        throw new AuthenticationError('The user belonging to this token no longer exists.');
    }

    if (user.status !== USER_STATUS.ACTIVE) {
        throw new AuthenticationError('Your account is not active. Contact an administrator.');
    }

    require('../../shared/security/tokens').validateUser(decoded, user);
    if (sourceAuth && (String(sourceAuth.id) !== String(user._id) || sourceAuth.jti !== decoded.source_session_jti || sourceAuth.exp !== decoded.max_session_exp)) throw new AuthenticationError('Step-up challenge is not bound to this session.');
    if (decoded.source_session_jti && user.twoFactorSessionJti !== decoded.source_session_jti) throw new AuthenticationError('2FA challenge is no longer valid.');
    if (!require('../../shared/security/tokens').requiresMfa(user)) {
        throw new AuthenticationError('2FA is not enabled for this account.');
    }

    if (
        !user.twoFactorOtp ||
        !user.twoFactorOtpExpires ||
        user.twoFactorOtpExpires.getTime() <= Date.now()
    ) {
        user.twoFactorOtp = null;
        user.twoFactorOtpExpires = null;
        await user.save();

        throw new AuthenticationError(
            '2FA verification has expired. Please log in again.'
        );
    }

    // Reserve a submission atomically before comparison. This makes the five
    // attempt budget correct across concurrent requests and application workers.
    const attempted = await User.findOneAndUpdate(
        { _id: user._id, sessionVersion: user.sessionVersion, twoFactorOtp: user.twoFactorOtp,
            twoFactorOtpExpires: { $gt: new Date() }, twoFactorAttempts: { $lt: 5 }, status: 'ACTIVE' },
        { $inc: { twoFactorAttempts: 1 } },
        { new: true }
    ).select('+twoFactorOtp +twoFactorOtpExpires');
    if (!attempted) throw new AuthenticationError('2FA challenge already consumed, expired, or locked. Please log in again.');
    const isValid = _safeCompareHash(_hashOtp(String(code).trim()), attempted.twoFactorOtp);
    if (!isValid) {
        await recordMfaEvent(user, 'REJECTED');
        throw new AuthenticationError('Invalid 2FA code. Please try again.');
    }

    const consumed = await User.findOneAndUpdate({ _id: user._id, sessionVersion: user.sessionVersion,
        twoFactorOtp: attempted.twoFactorOtp, twoFactorOtpExpires: { $gt: new Date() }, twoFactorAttempts: { $lte: 5 }, status: 'ACTIVE' },
        { $set: { twoFactorOtp: null, twoFactorOtpExpires: null, twoFactorSessionJti: null, ...(!user.isTwoFactorEnabled ? { isTwoFactorEnabled: true } : {}) } }, { new: true });
    if (!consumed) throw new AuthenticationError('2FA challenge already consumed or revoked.');
    await recordMfaEvent(user, 'VERIFIED');

    // 4. Issue full JWT
    const context = require('../../shared/security/requestContext').current();
    if (context) context.actor = user;
    // Register this sign-in as a device session (a step-up keeps the session it came from).
    const { LoginSession } = require('./loginSession.model');
    let sid = sourceAuth?.sid && /^[a-f0-9]{24}$/.test(String(sourceAuth.sid)) ? String(sourceAuth.sid) : null;
    let createdSession = null;
    if (!sid) {
        createdSession = await LoginSession.create({
            userId: user._id, agent: String(context?.agent || '').slice(0, 512), ip: context?.ip || null,
            expiresAt: new Date((decoded.max_session_exp ? decoded.max_session_exp * 1000 : Date.now() + 30 * 86400000)),
        });
        sid = String(createdSession._id);
    }
    const fullToken = await signToken(consumed, true, decoded.max_session_exp ?? null, sid);
    if (createdSession) {
        const exp = require('jsonwebtoken').decode(fullToken)?.exp;
        if (exp) await LoginSession.updateOne({ _id: createdSession._id }, { $set: { expiresAt: new Date(exp * 1000) } });
    }

    createAuditLog({
        actorId: user._id,
        actorRole: ACTOR_ROLES[user.role] ?? user.role,
        action: USER_ACTIONS.LOGIN_SUCCESS,
        entityType: ENTITY_TYPES.USER,
        entityId: user._id,
        metadata: { email: user.email, twoFactorVerified: true },
    });

    return { token: fullToken, user: consumed.toSafeObject() };
};

module.exports = {
    register,
    login: require('../../shared/utils/accountLoginLimit').guard(login),
    verifyEmail,
    resendVerification,
    loginWithGoogle,
    generate2FASecret,
    requestStepUp,
    enable2FA,
    disable2FA,
    verify2FA,
};

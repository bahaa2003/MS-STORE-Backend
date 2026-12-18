'use strict';

const tokens = require('../security/tokens');
const config = require('../../config/config');
const { AuthenticationError } = require('../errors/AppError');
const catchAsync = require('../utils/catchAsync');
const { User, USER_STATUS } = require('../../modules/users/user.model');
const { ACTOR_ROLES } = require('../../modules/audit/audit.constants');
const sessionFailure = (error) => { error.sessionInvalid = true; throw error; };

/**
 * Verifies the JWT in the Authorization header.
 * Attaches the full user document to req.user.
 *
 * Status enforcement:
 *   Only ACTIVE users pass this middleware.
 *   PENDING and REJECTED users receive 401 Unauthorized.
 *   (Business routes additionally use requireActiveUser for defence-in-depth.)
 */
const authenticate = catchAsync(async (req, res, next) => {
    // 1. Extract token
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
        sessionFailure(new AuthenticationError('No token provided. Please log in.'));
    }

    // 2. Verify signature
    let decoded;
    try { decoded = tokens.verify(token); } catch (error) {
        if (error.statusCode === 401 || ['JsonWebTokenError', 'TokenExpiredError', 'NotBeforeError'].includes(error.name)) sessionFailure(error);
        throw error;
    }

    // 2b. Reject 2FA-pending tokens — these must be consumed via /verify-2fa only
    if (decoded.purpose === '2fa-pending') {
        sessionFailure(new AuthenticationError(
            '2FA verification required. Please complete login via the /verify-2fa endpoint.'
        ));
    }

    // 3. Confirm user still exists
    const currentUser = await User.findById(decoded.id);
    if (!currentUser) {
        sessionFailure(new AuthenticationError('The user belonging to this token no longer exists.'));
    }

    // 4. Status gate — only ACTIVE users can use authenticated routes
    if (currentUser.status !== USER_STATUS.ACTIVE) {
        // Use a generic message; do not expose the exact status to token holders
        sessionFailure(new AuthenticationError(
            'Your account is not active. Contact an administrator.'
        ));
    }

    try { tokens.validateUser(decoded, currentUser); } catch (error) {
        if (error.statusCode === 401) sessionFailure(error);
        throw error;
    }
    // 4b. Device session: a token bound to a revoked/expired device session is dead
    // even though the account-wide sessionVersion is unchanged. Tokens without sid
    // (issued before this feature) stay valid until their own expiry.
    if (decoded.sid) {
        const { LoginSession } = require('../../modules/auth/loginSession.model');
        const now = new Date();
        const live = await LoginSession.findOne({ _id: decoded.sid, userId: currentUser._id, revokedAt: null, expiresAt: { $gt: now } }).select('lastActive').lean();
        if (!live) sessionFailure(new AuthenticationError('This device session was ended. Please log in again.'));
        if (now - live.lastActive >= 60000) await LoginSession.updateOne({ _id: decoded.sid }, { $max: { lastActive: now } });
    }
    req.auth = decoded;
    // 5. Attach to request
    req.user = currentUser;
    const context = require('../security/requestContext').current();
    if (context) context.actor = currentUser;

    /**
     * Audit context — available to any controller or service that receives `req`.
     * Services accept this as an optional parameter so they remain testable
     * without an HTTP request object.
     *
     * actorRole maps the Mongoose role string to the ACTOR_ROLES enum so we
     * have a single source of truth in audit.constants.js.
     */
    req.auditContext = {
        actorId: currentUser._id,
        actorRole: ACTOR_ROLES[currentUser.role] ?? currentUser.role,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null,
    };

    return require('../security/privileged').guard(req, res, next);
});

module.exports = authenticate;

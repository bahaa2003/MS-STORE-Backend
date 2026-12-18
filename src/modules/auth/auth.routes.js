'use strict';

/**
 * auth.routes.js
 *
 * Public authentication routes:
 *   POST  /api/auth/register
 *   POST  /api/auth/login
 *   GET   /api/auth/verify-email?token=…
 *   POST  /api/auth/resend-verification
 *   GET   /api/auth/google                  → Passport redirect to Google
 *   GET   /api/auth/google/callback         → Passport OAuth callback
 *
 * 2FA routes:
 *   POST  /api/auth/2fa/generate            → Send email OTP before enabling 2FA (authenticated)
 *   POST  /api/auth/2fa/enable              → Confirm email OTP and activate 2FA (authenticated)
 *   POST  /api/auth/2fa/disable             → Deactivate 2FA (authenticated)
 *   POST  /api/auth/verify-2fa              → Exchange temp token + code for JWT (public)
 */

const { Router } = require('express');
const passport = require('../../config/google.strategy');
const authController = require('./auth.controller');
const {
    registerValidation,
    loginValidation,
    enable2FAValidation,
    disable2FAValidation,
    verify2FAValidation,
} = require('./auth.validation');
const validate = require('../../shared/middlewares/validate');
const authenticate = require('../../shared/middlewares/authenticate');
const { body } = require('express-validator');
const config = require('../../config/config');
const { authThrottle } = require('../../shared/middlewares/authThrottle');

const router = Router();
router.use(async (req, res, next) => {
    try {
        await require('../../shared/security/securityEvent').write('AUTH_REQUEST', 'INTENT', { path: req.path, method: req.method });
        res.once('finish', () => require('../../shared/security/securityEvent').write('AUTH_REQUEST', res.statusCode < 400 ? 'SUCCESS' : 'FAILURE', { path: req.path, status: res.statusCode }).catch(require('../../shared/security/securityEvent').failClosed));
        next();
    } catch (error) { next(error); }
});
const oauth = require('../../shared/security/oauthHandoff');
router.post('/oauth/exchange', authThrottle('oauth-exchange'), oauth.exchange);
router.post(['/logout', '/sessions/revoke'], authenticate, async (req, res, next) => {
    try {
        const fields = { sessionVersion: require('node:crypto').randomUUID(), twoFactorOtp: null, twoFactorOtpExpires: null, twoFactorSessionJti: null };
        const update = { $set: fields };
        if (req.path !== '/logout') { fields.apiToken = null; update.$unset = { apiTokenLookupHash: '' }; }
        await require('../users/user.model').User.updateOne({ _id: req.user._id }, update);
        await require('./loginSession.model').LoginSession.updateMany({ userId: req.user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
        await require('../../shared/security/securityEvent').write('AUTH_SESSIONS_REVOKED', 'SUCCESS', { logout: req.path === '/logout' });
        res.json({ success: true });
    } catch (error) { next(error); }
});

// ── Device sessions (privileged accounts) ─────────────────────────────────────
const { LoginSession, deviceLabel } = require('./loginSession.model');
router.get('/sessions', authenticate, async (req, res, next) => {
    try {
        const rows = await LoginSession.find({ userId: req.user._id, revokedAt: null, expiresAt: { $gt: new Date() } }).sort({ lastActive: -1 }).limit(50).lean();
        res.set('Cache-Control', 'no-store').json({ success: true, data: rows.map((row) => ({
            id: String(row._id), device: deviceLabel(row.agent), lastActive: row.lastActive, createdAt: row.createdAt,
            current: String(row._id) === String(req.auth?.sid || ''),
        })) });
    } catch (error) { next(error); }
});
router.delete('/sessions/:id', authenticate, async (req, res, next) => {
    try {
        const id = req.params.id === 'current' ? String(req.auth?.sid || '') : req.params.id;
        if (!/^[a-f0-9]{24}$/.test(id)) return res.status(404).json({ success: false, message: 'Session not found.' });
        const result = await LoginSession.updateOne({ _id: id, userId: req.user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
        await require('../../shared/security/securityEvent').write('AUTH_DEVICE_SESSION_REVOKED', 'SUCCESS', { sessionId: id });
        res.set('Cache-Control', 'no-store').json({ success: true, data: { revoked: result.modifiedCount === 1 } });
    } catch (error) { next(error); }
});

// ── Guard middleware: return 503 when Google credentials are not configured ───
const requireGoogleConfig = (req, res, next) => {
    if (!config.google.clientId || !config.google.clientSecret) {
        return res.status(503).json({
            success: false,
            message: 'Google OAuth is not configured on this server. ' +
                'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your .env.',
        });
    }
    next();
};

// ─── Email / Password ─────────────────────────────────────────────────────────

/**
 * @route  POST /api/auth/register
 * @desc   Create a new customer account + send verification email
 * @access Public
 */
router.post('/register', authThrottle('registration'), registerValidation, validate, authController.register);

/**
 * @route  POST /api/auth/login
 * @desc   Authenticate user and get JWT
 * @access Public
 */
router.post('/login', authThrottle('login'), loginValidation, validate, authController.login);

// ─── Email Verification ───────────────────────────────────────────────────────

/**
 * @route  GET /api/auth/verify-email?token=RAW_TOKEN
 * @desc   Verify email address via link in email
 * @access Public (token-gated)
 */
router.get('/verify-email', authController.verifyEmail);

/**
 * @route  POST /api/auth/resend-verification
 * @desc   Re-send verification email
 * @access Public
 * @note   Apply express-rate-limit in production (e.g. 3 requests / hour)
 */
router.post(
    '/resend-verification',
    authThrottle('recovery'),
    [
        body('email')
            .isEmail().withMessage('A valid email address is required.')
            .normalizeEmail(),
    ],
    validate,
    authController.resendVerification
);

// ─── Google OAuth ─────────────────────────────────────────────────────────────

/**
 * @route  GET /api/auth/google
 * @desc   Redirect user to Google consent screen
 * @access Public
 */
router.get(
    '/google',
    requireGoogleConfig,
    authThrottle('oauth-start'), oauth.start
);

/**
 * @route  GET /api/auth/google/callback
 * @desc   Google calls this after authentication
 * @access Public (OAuth callback)
 */
router.get(
    '/google/callback',
    requireGoogleConfig,
    authThrottle('oauth-callback'), oauth.validateState,
    passport.authenticate('google', {
        session: false,
        failureRedirect: '/api/auth/google/failure',
    }),
    oauth.callback
);

/**
 * @route  GET /api/auth/google/failure
 * @desc   Generic fallback when Google OAuth fails
 * @access Public
 */
router.get('/google/failure', (req, res) => {
    res.status(401).json({
        success: false,
        message: 'Google authentication failed. Please try again.',
    });
});

// ─── Two-Factor Authentication ─────────────────────────────────────────────────────

/**
 * @route  POST /api/auth/2fa/generate
 * @desc   Send email OTP before enabling 2FA
 * @access Private (requires valid JWT)
 */
router.post('/2fa/generate', authenticate, authThrottle('mfa-enroll'), authController.generate2FA);

/**
 * @route  POST /api/auth/2fa/enable
 * @desc   Confirm email OTP and activate 2FA for the authenticated user
 * @access Private (requires valid JWT)
 */
router.post('/2fa/enable', authenticate, authThrottle('mfa-enroll'), enable2FAValidation, validate, authController.enable2FA);

/**
 * @route  POST /api/auth/2fa/disable
 * @desc   Deactivate 2FA (requires password)
 * @access Private (requires valid JWT)
 */
router.post('/2fa/disable', authenticate, authThrottle('mfa-enroll'), disable2FAValidation, validate, authController.disable2FA);

/**
 * @route  POST /api/auth/verify-2fa
 * @desc   Exchange a 2FA temp token + email OTP code for a full auth JWT
 * @access Public (uses temp token in body, not Bearer header)
 */
router.post('/verify-2fa', authThrottle('mfa-verify'), verify2FAValidation, validate, authController.verify2FA);
router.post('/step-up/request', authenticate, authThrottle('stepup'), authController.requestStepUp);
router.post('/step-up/verify', authenticate, authThrottle('stepup'), verify2FAValidation, validate, authController.verifyStepUp);

router.post('/2fa/disable-google/request', authenticate, authThrottle('recovery'), require('../../shared/utils/googleMfaDisable').request);
router.post('/2fa/disable-google/confirm', authenticate, authThrottle('recovery'), require('../../shared/utils/googleMfaDisable').confirm);
module.exports = router;

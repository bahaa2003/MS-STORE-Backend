'use strict';
const { AppError, AuthorizationError } = require('../errors/AppError');
const { User } = require('../../modules/users/user.model');
// Distinct machine-readable code so clients can run a re-authentication flow
// instead of treating step-up as an ordinary expired session.
const recent = (req) => {
    if (!req.auth || Date.now() / 1000 - req.auth.auth_time > 300) throw new AppError('Recent authentication required. Please log in again.', 401, 'REAUTH_REQUIRED');
};
// Runs after authentication for all privileged routers, including legacy routes.
const guard = async (req, res, next) => {
    try {
        if (req.method === 'GET' || req.method === 'HEAD') return next();
        if (['/api/auth/logout', '/api/auth/sessions/revoke', '/api/auth/step-up/request', '/api/auth/step-up/verify'].includes(req.originalUrl.split('?')[0])) return next();
        if (!['ADMIN', 'SUPERVISOR'].includes(req.user?.role)) return next();
        // Owner decision: changing a user's currency needs no OTP/MFA/recent-login step.
        // Authentication, the ADMIN/SUPERVISOR role and MANAGE_USERS+MANAGE_WALLET permissions still apply.
        if (req.method === 'PATCH' && /^\/api\/admin\/users\/[a-fA-F0-9]{24}\/currency\/?$/.test(req.originalUrl.split('?')[0])) return next();
        const path = req.originalUrl.split('?')[0];

        const personalPurchase =
            req.method === 'POST' &&
            (
                /^\/api\/me\/orders\/?$/.test(path) ||
                /^\/api\/me\/products\/[a-fA-F0-9]{24}\/verify-target\/?$/.test(path)
            );

        if (!require('./routinePolicy').isRoutine(req)) recent(req);

        if (!req.user.isTwoFactorEnabled || req.auth?.mfa !== true) throw new AppError('MFA is mandatory for privileged accounts.', 403, 'MFA_REQUIRED');
        if (req.user.role === 'SUPERVISOR' && /\/users(?:\/|$)/.test(path)
            && ['walletBalance', 'creditLimit', 'creditUsed', 'balance', 'coins', 'currentBalance'].some(key => Object.prototype.hasOwnProperty.call(req.body, key))
            && !req.user.permissions?.includes('MANAGE_WALLET')) throw new AuthorizationError('Wallet permission is required to change financial account fields.');
        if (req.user.role === 'SUPERVISOR' && /\/users(?:\/|$)/.test(path)) {
            if (req.body.role || req.body.permissions || req.body.isApiEnabled !== undefined) throw new AuthorizationError('Only administrators can change access privileges.');
            const id = path.match(/\/users\/([a-f0-9]{24})(?:\/|$)/i)?.[1];
            if (id) {
                const target = await User.findById(id).select('role');
                if (target && target.role !== 'CUSTOMER') throw new AuthorizationError('Supervisors may modify customer accounts only.');
            }
        }
        if (/\/providers(?:\/|$)/.test(path) && ['baseUrl', 'apiToken', 'apiKey', 'adapterType'].some((key) => Object.prototype.hasOwnProperty.call(req.body, key)) && req.user.role !== 'ADMIN') throw new AuthorizationError('Supplier destinations and credentials require an administrator.');
        const credentialFields = ['apiToken', 'apiKey'].filter((key) => Object.prototype.hasOwnProperty.call(req.body, key));
        if (/\/providers(?:\/|$)/.test(path) && credentialFields.length) {
            const metadata = { target: path, fields: credentialFields };
            await require('./securityEvent').write('SUPPLIER_CREDENTIAL_CHANGE', 'INTENT', metadata);
            res.once('finish', () => require('./securityEvent').write('SUPPLIER_CREDENTIAL_CHANGE', res.statusCode < 400 ? 'SUCCESS' : 'FAILURE', metadata).catch(require('./securityEvent').failClosed));
        }
        await require('./securityEvent').write('PRIVILEGED_REQUEST', 'INTENT', { method: req.method });
        res.once('finish', () => { require('./securityEvent').write('PRIVILEGED_REQUEST', res.statusCode < 400 ? 'SUCCESS' : 'FAILURE', { status: res.statusCode }).catch(require('./securityEvent').failClosed); });
        next();
    } catch (error) { next(error); }
};
module.exports = { guard, recent };

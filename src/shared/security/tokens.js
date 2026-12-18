'use strict';
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const config = require('../../config/config');
const { AuthenticationError } = require('../errors/AppError');
const options = { algorithms: ['HS256'], issuer: 'ms-store', audience: 'ms-store-api' };
const requiresMfa = (user) => Boolean(user.isTwoFactorEnabled) || ['ADMIN', 'SUPERVISOR'].includes(user.role);
const sign = (user, purpose = 'access', proof = {}) => {
    if (purpose === 'access' && requiresMfa(user) && proof.mfaVerified !== true) throw new AuthenticationError('MFA completion proof is required.');
    const now = Math.floor(Date.now() / 1000);
    const absoluteExp = proof.absoluteExp == null ? null : Number(proof.absoluteExp);
    if (absoluteExp != null && (!Number.isSafeInteger(absoluteExp) || absoluteExp <= now)) throw new AuthenticationError('Session has expired. Please log in again.');
    const payload = {
    id: String(user._id), role: user.role, purpose, sv: String(user.sessionVersion || '0'),
    auth_time: now, mfa: purpose === 'access' && requiresMfa(user),
    ...(purpose === 'access' && /^[a-f0-9]{24}$/.test(String(proof.sid || '')) ? { sid: String(proof.sid) } : {}),
    ...(['2fa-pending', 'step-up-pending'].includes(purpose) && absoluteExp != null ? { max_session_exp: absoluteExp } : {}),
    ...(purpose === 'step-up-pending' && proof.sessionJti ? { source_session_jti: String(proof.sessionJti) } : {}),
    };
    return jwt.sign(payload, config.jwt.secret, { algorithm: 'HS256', issuer: options.issuer, audience: options.audience,
    jwtid: crypto.randomUUID(), expiresIn: absoluteExp != null ? (purpose === 'step-up-pending' ? Math.min(300, Math.max(1, absoluteExp - now)) : Math.max(1, absoluteExp - now)) : (purpose === 'access' ? config.jwt.expiresIn : '5m') });
};
const verify = (token, purpose = 'access') => {
    const payload = jwt.verify(token, config.jwt.secret, options);
    if (payload.purpose !== purpose || typeof payload.sv !== 'string' || !payload.exp || !payload.iat
        || !Number.isFinite(payload.auth_time) || payload.auth_time > Date.now() / 1000 + 5) throw new AuthenticationError('Invalid session.');
    return payload;
};
const validateUser = (payload, user) => {
    if (!user || user.deletedAt || user.status !== 'ACTIVE' || payload.sv !== String(user.sessionVersion || '0')
        || (requiresMfa(user) && payload.purpose === 'access' && payload.mfa !== true)) {
        throw new AuthenticationError('Session is no longer valid. Please log in.');
    }
};
module.exports = { sign, verify, validateUser, requiresMfa };

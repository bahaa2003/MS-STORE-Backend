'use strict';
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const config = require('../../config/config');
const { AuthenticationError } = require('../errors/AppError');
const options = { algorithms: ['HS256'], issuer: 'ms-store', audience: 'ms-store-api' };
const requiresMfa = (user) => Boolean(user.isTwoFactorEnabled) || ['ADMIN', 'SUPERVISOR'].includes(user.role);
const sign = (user, purpose = 'access', proof = {}) => {
    if (purpose === 'access' && requiresMfa(user) && proof.mfaVerified !== true) throw new AuthenticationError('MFA completion proof is required.');
    return jwt.sign({
    id: String(user._id), role: user.role, purpose, sv: String(user.sessionVersion || '0'),
    auth_time: Math.floor(Date.now() / 1000), mfa: purpose === 'access' && requiresMfa(user),
}, config.jwt.secret, { algorithm: 'HS256', issuer: options.issuer, audience: options.audience,
    jwtid: crypto.randomUUID(), expiresIn: purpose === 'access' ? config.jwt.expiresIn : '5m' });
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

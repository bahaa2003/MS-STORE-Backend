'use strict';

const mongoose = require('mongoose');

/**
 * One row per verified (MFA) sign-in. The access token carries the row id as `sid`,
 * so a single device can be revoked without ending the owner's other sessions.
 * It never extends a session: expiresAt mirrors the access token's own expiry.
 */
const schema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    agent: { type: String, default: '', maxlength: 512 },
    ip: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
    lastActive: { type: Date, default: Date.now },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, expires: 0 },
}, { versionKey: false });

const LoginSession = mongoose.model('LoginSession', schema);

const deviceLabel = (agent = '') => {
    const browser = /Edg/i.test(agent) ? 'Edge' : /Firefox|FxiOS/i.test(agent) ? 'Firefox'
        : /Chrome|CriOS/i.test(agent) ? 'Chrome' : /Safari/i.test(agent) ? 'Safari' : '';
    const system = /Android/i.test(agent) ? 'Android' : /iPhone|iPad/i.test(agent) ? 'iOS'
        : /Windows/i.test(agent) ? 'Windows' : /Macintosh/i.test(agent) ? 'macOS'
        : /Linux/i.test(agent) ? 'Linux' : '';
    return [browser, system].filter(Boolean).join(' · ') || 'Unknown device';
};

module.exports = { LoginSession, deviceLabel };

'use strict';
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const config = require('../../config/config');
const { AuthenticationError } = require('../errors/AppError');
const { User } = require('../../modules/users/user.model');
const grants = mongoose.model('OAuthGrant', new mongoose.Schema({
    digest: { type: String, unique: true }, browser: String, purpose: String,
    userId: mongoose.Schema.Types.ObjectId, sessionVersion: String,
    expiresAt: { type: Date, expires: 0 },
}));
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const random = () => crypto.randomBytes(32).toString('base64url');
const cookieName = () => config.env === 'production' ? '__Host-ms_oauth' : 'ms_oauth';
const cookieOptions = () => ({ httpOnly: true, secure: config.env === 'production', sameSite: 'lax', path: '/', maxAge: 5 * 60 * 1000 });
const cookie = (req) => {
    const prefix = cookieName() + '=';
    const matches = String(req.headers.cookie || '').split(';').map((s) => s.trim()).filter((s) => s.startsWith(prefix));
    return matches.length === 1 ? matches[0].slice(prefix.length) : '';
};
const start = async (req, res, next) => {
    try {
        const state = random(); const browser = random();
        await grants.create({ digest: hash(state), browser: hash(browser), purpose: 'state', expiresAt: new Date(Date.now() + 300000) });
        res.cookie(cookieName(), browser, cookieOptions());
        require('passport').authenticate('google', { scope: ['profile', 'email'], session: false, state })(req, res, next);
    } catch (error) { next(error); }
};
const validateState = async (req, res, next) => {
    try {
        if (typeof req.query.state !== 'string' || !cookie(req)) throw new AuthenticationError('Invalid OAuth state.');
        const grant = await grants.findOneAndDelete({ digest: hash(req.query.state), browser: hash(cookie(req)), purpose: 'state', expiresAt: { $gt: new Date() } });
        if (!grant) throw new AuthenticationError('Invalid or expired OAuth state.');
        next();
    } catch (error) { next(error); }
};
const callback = async (req, res, next) => {
    try {
        const code = random();
        await grants.create({ digest: hash(code), browser: hash(cookie(req)), purpose: 'handoff', userId: req.user._id, sessionVersion: String(req.user.sessionVersion || '0'), expiresAt: new Date(Date.now() + 60000) });
        res.set('Cache-Control', 'no-store');
        res.set('Referrer-Policy', 'no-referrer');
        res.redirect(`${config.frontend.url.replace(/\/$/, '')}/auth?code=${encodeURIComponent(code)}`);
    } catch (error) { next(error); }
};
const exchange = async (req, res, next) => {
    try {
        if (req.get('origin') !== new URL(config.frontend.url).origin || typeof req.body.code !== 'string' || !cookie(req)) throw new AuthenticationError('Invalid OAuth exchange.');
        const grant = await grants.findOneAndDelete({ digest: hash(req.body.code), browser: hash(cookie(req)), purpose: 'handoff', expiresAt: { $gt: new Date() } });
        if (!grant) throw new AuthenticationError('Invalid or expired OAuth exchange.');
        const user = await User.findById(grant.userId);
        if (!user || String(user.sessionVersion || '0') !== grant.sessionVersion) throw new AuthenticationError('Revoked OAuth exchange.');
        const result = await require('../../modules/auth/auth.service').loginWithGoogle(user);
        const { maxAge, ...clearOptions } = cookieOptions();
        res.clearCookie(cookieName(), clearOptions);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, data: result });
    } catch (error) { next(error); }
};
module.exports = { start, validateState, callback, exchange };

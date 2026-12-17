'use strict';
// Mongo-backed, TTL-bounded authentication throttle. It is intentionally
// fail-closed: an unavailable shared store rejects authentication rather than
// silently reverting to per-process limits.
const mongoose = require('mongoose');
const crypto = require('node:crypto');
const ipaddr = require('ipaddr.js');
const { AppError } = require('../errors/AppError');
const schema = new mongoose.Schema({ _id: String, count: { type: Number, default: 0 }, resetAt: { type: Date, required: true, expires: 0 } }, { versionKey: false });
const Bucket = mongoose.models.AuthThrottleBucket || mongoose.model('AuthThrottleBucket', schema);
const policy = { login: [20, 15 * 60_000], oauth: [20, 15 * 60_000], mfa: [12, 15 * 60_000], recovery: [6, 60 * 60_000], stepup: [8, 15 * 60_000], registration: [8, 60 * 60_000] };
// Express req.ip is only forwarded when app trust-proxy accepts the peer.
const clientIp = (req) => String(req.ip || req.socket?.remoteAddress || 'unknown').toLowerCase().replace(/^::ffff:/, '').slice(0, 128);
// Explicit opt-in only; no default production threshold. Invalid policy fails
// closed rather than silently removing protection.
const aggregatePolicy = (purpose) => {
  const raw = process.env.AUTH_AGGREGATE_SOURCE_POLICY;
  if (!raw) return null;
  const policies = JSON.parse(raw);
  if (!policies || Array.isArray(policies) || typeof policies !== 'object') throw new Error('Invalid aggregate policy');
  for (const [name, value] of Object.entries(policies)) {
    if (!/^[a-z-]{1,32}$/.test(name) || !value || !Number.isSafeInteger(value.max) || value.max < 1 || value.max > 1000000 || !Number.isSafeInteger(value.windowMs) || value.windowMs < 1000 || value.windowMs > 86400000) throw new Error('Invalid aggregate policy');
  }
  return policies[purpose] || null;
};
const canonicalIp = (req) => ipaddr.process(String(req.ip || req.socket?.remoteAddress || '')).toString();
const increment = (key, now, windowMs) => Bucket.findOneAndUpdate({ _id: key }, [{ $set: {
  count: { $cond: [{ $lte: [{ $ifNull: ['$resetAt', now] }, now] }, 1, { $add: [{ $ifNull: ['$count', 0] }, 1] }] },
  resetAt: { $cond: [{ $lte: [{ $ifNull: ['$resetAt', now] }, now] }, new Date(now.getTime() + windowMs), '$resetAt'] },
} }], { new: true, upsert: true });
const authThrottle = (purpose) => async (req, res, next) => {
  try {
    const [max, windowMs] = policy[purpose] || policy.login;
    const now = new Date(); const resetAt = new Date(now.getTime() + windowMs);
    const aggregate = aggregatePolicy(purpose);
    if (aggregate) {
      const source = crypto.createHash('sha256').update(canonicalIp(req)).digest('base64url');
      const bucket = await increment(`source:${purpose}:${source}`, now, aggregate.windowMs);
      if (bucket.count > aggregate.max) { res.set('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)))); throw new AppError('Authentication temporarily unavailable. Please try again later.', 429, 'AUTH_THROTTLED'); }
    }
    const accountRaw = String(req.body?.email || req.user?._id || 'anonymous').trim().toLowerCase();
    const account = crypto.createHash('sha256').update(accountRaw).digest('base64url');
    const key = `${purpose}:${clientIp(req)}:${account}`;
    // Pipeline update avoids an expired-but-not-yet-TTL-deleted document
    // causing a duplicate-key race, and resets the bounded window atomically.
    const row = await Bucket.findOneAndUpdate({ _id: key }, [{ $set: {
      count: { $cond: [{ $lte: [{ $ifNull: ['$resetAt', now] }, now] }, 1, { $add: [{ $ifNull: ['$count', 0] }, 1] }] },
      resetAt: { $cond: [{ $lte: [{ $ifNull: ['$resetAt', now] }, now] }, resetAt, '$resetAt'] },
    } }], { new: true, upsert: true });
    if (row.count > max) { const retry = Math.max(1, Math.ceil((row.resetAt - now) / 1000)); res.set('Retry-After', String(retry)); throw new AppError('Authentication temporarily unavailable. Please try again later.', 429, 'AUTH_THROTTLED'); }
    next();
  } catch (error) { next(error.statusCode ? error : new AppError('Authentication temporarily unavailable. Please try again later.', 503, 'AUTH_THROTTLE_UNAVAILABLE')); }
};
module.exports = { authThrottle, Bucket };

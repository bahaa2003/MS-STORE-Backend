'use strict';
const mongoose = require('mongoose');
const { _sanitize } = require('../../modules/audit/audit.service');
const { current } = require('./requestContext');
const Event = mongoose.model('SecurityEvent', new mongoose.Schema({
    actorId: mongoose.Schema.Types.ObjectId, actorRole: String, target: String,
    correlationId: String, ip: String, action: String, outcome: String, metadata: mongoose.Schema.Types.Mixed,
}, { timestamps: { createdAt: true, updatedAt: false } }));
const write = async (action, outcome, metadata = {}, session = null, actor = null) => {
    const context = current();
    const record = { action, outcome, metadata: _sanitize(metadata), actorId: context?.actor?._id || actor?._id,
        actorRole: context?.actor?.role || actor?.role || 'SYSTEM', correlationId: context?.id || require('node:crypto').randomUUID(), ip: context?.ip, target: context?.target };
    try {
        await Event.create([record], session ? { session } : {});
    } catch (error) {
        failClosed();
        throw error;
    }
};
const failClosed = () => {
    require('./emergency').activate();
    console.error('[SECURITY] Audit persistence failed. Execution frozen; operator intervention required.');
};
module.exports = { Event, write, failClosed };

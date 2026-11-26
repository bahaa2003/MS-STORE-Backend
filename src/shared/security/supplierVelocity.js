'use strict';
const mongoose = require('mongoose');
const Decimal = require('decimal.js');
const { AppError } = require('../errors/AppError');
const { Order } = require('../../modules/orders/order.model');
const { assertExecutionAllowed } = require('./emergency');

// A shared transactional write serializes reservations across every worker.
// Keep reservations after failures/timeouts: an uncertain sale still spends budget.
const Counter = mongoose.model('SupplierVelocityLock', new mongoose.Schema({ _id: String, sequence: Number }));
const reservationSchema = new mongoose.Schema({
    orderId: { type: mongoose.Schema.Types.ObjectId, unique: true, required: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true },
    cents: { type: Number, required: true },
    attemptedAt: { type: Date, required: true },
});
reservationSchema.index({ attemptedAt: 1, userId: 1 });
const Reservation = mongoose.model('SupplierVelocityReservation', reservationSchema);
const fail = (message, code = 'SUPPLIER_VELOCITY_LIMIT') => new AppError(message, 503, code);
const limitCents = (name, fallback) => {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(value * 100)) throw fail('Invalid supplier limit configuration.', 'SUPPLIER_LIMIT_CONFIG');
    return value * 100;
};
const reserveDispatch = async (order, lockOwner, reference) => {
    const userLimit = limitCents('SUPPLIER_USER_HOURLY_USD_LIMIT', 5000);
    const globalLimit = limitCents('SUPPLIER_GLOBAL_HOURLY_USD_LIMIT', 25000);
    // Use the greater of frozen USD sale value and frozen base cost; never
    // substitute wallet currency or trust a current mutable product price.
    let cents;
    try {
        const sale = new Decimal(order.usdAmount);
        const cost = new Decimal(order.basePriceSnapshot).times(order.quantity);
        if (!sale.isFinite() || !cost.isFinite() || sale.lte(0) || cost.lt(0)) throw new Error();
        cents = Decimal.max(sale, cost).times(100).ceil().toNumber();
        if (!Number.isSafeInteger(cents) || cents <= 0) throw new Error();
    } catch { throw fail('Order requires a valid frozen USD value.', 'SUPPLIER_LIMIT_AMOUNT'); }
    await Promise.all([Counter.init(), Reservation.init()]);
    try { await Counter.updateOne({ _id: 'dispatch' }, { $setOnInsert: { sequence: 0 } }, { upsert: true, writeConcern: { w: 'majority' } }); }
    catch (error) { if (error.code !== 11000) throw error; }
    const session = await mongoose.startSession();
    try {
        let fenced;
        await session.withTransaction(async () => {
            assertExecutionAllowed();
            await Counter.findOneAndUpdate({ _id: 'dispatch' }, { $inc: { sequence: 1 } }, { session });
            const now = new Date();
            const totals = await Reservation.aggregate([
                { $match: { attemptedAt: { $gt: new Date(now.getTime() - 3600000) } } },
                { $group: { _id: null, platform: { $sum: '$cents' }, user: { $sum: { $cond: [{ $eq: ['$userId', order.userId] }, '$cents', 0] } } } },
            ]).session(session);
            const total = totals[0] || { platform: 0, user: 0 };
            if (total.platform + cents > globalLimit || total.user + cents > userLimit) throw fail('Hourly supplier spending limit reached. Manual review required.');
            fenced = await Order.findOneAndUpdate({ _id: order._id, fulfillmentLockOwner: lockOwner, providerDispatchStartedAt: null, status: 'PROCESSING' }, { $set: {
                providerDispatchStartedAt: now, providerDispatchReference: reference, providerOutcome: 'uncertain',
            } }, { new: true, session });
            if (!fenced) return;
            await Reservation.create([{ orderId: order._id, userId: order.userId, cents, attemptedAt: now }], { session });
            await require('./securityEvent').write('SUPPLIER_DISPATCH_RESERVED', 'SUCCESS', { orderId: String(order._id), cents }, session);
            assertExecutionAllowed();
        }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        return fenced;
    } finally { await session.endSession(); }
};
module.exports = { reserveDispatch, Reservation, Counter };

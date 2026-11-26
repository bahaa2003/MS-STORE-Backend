'use strict';
require('../securityNetworkGuard');
const mongoose = require('mongoose');
const emergency = require('../../shared/security/emergency');
const wait = () => new Promise(() => {});
let resumable = false;
const checkpoint = async (name) => {
    const resumed = resumable ? new Promise(resolve => process.once('message', resolve)) : wait();
    process.send({ checkpoint: name }); await resumed;
};
process.on('message', async (job) => {
    if (job.action === 'resume') return;
    resumable = job.pause === 'resume';
    try {
        if (job.action === 'freeze') {
            const security = require('../../shared/security/securityEvent');
            security.Event.create = async () => { throw new Error('Synthetic audit persistence failure'); };
            try { await security.write('FIXTURE', 'INTENT'); } catch { /* real fail-closed path */ }
            process.send({ frozen: emergency.isFrozen() }); return;
        }
        if (job.action === 'check') { process.send({ frozen: emergency.isFrozen() }); return; }
        if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\//.test(process.env.MONGO_TEST_URI) || !/^security_test_/.test(job.db)) throw new Error('Disposable DB required');
        await mongoose.connect(process.env.MONGO_TEST_URI, { dbName: job.db });
        const { WalletTransaction } = require('../../modules/wallet/walletTransaction.model');
        if (job.pause !== false && (job.action === 'wallet' || job.action === 'refund' || job.action === 'order')) {
            const original = WalletTransaction.create.bind(WalletTransaction);
            WalletTransaction.create = async (...args) => { const result = await original(...args); await checkpoint('ledger-written-uncommitted'); return result; };
        }
        if (job.action === 'wallet') await require('../../shared/security/adminWalletAdjustment').adjust('ADD', job.user, 10, 'kill fixture', job.admin, 'worker-wallet-key');
        if (job.action === 'refund') {
            const { Order } = require('../../modules/orders/order.model');
            await require('../../modules/orders/orderFulfillment.service').refundFailedOrder(await Order.findById(job.order));
        }
        if (job.action === 'order') await require('../../modules/orders/order.service').createOrder({ userId: job.user, productId: job.product, quantity: 1, idempotencyKey: 'kill-order-key' });
        if (job.action === 'deposit') {
            const security = require('../../shared/security/securityEvent');
            const original = security.write;
            if (job.pause !== false) security.write = async (...args) => { await original(...args); await checkpoint('audit-written-uncommitted'); };
            await require('../../modules/deposits/deposit.service').approveDeposit(job.deposit, job.admin);
        }
        if (job.action === 'dispatch') {
            await require('../../modules/orders/orderFulfillment.service').executeOrder(job.order, { placeOrder: async () => { await checkpoint('supplier-received'); } });
        }
        process.send({ completed: true });
    } catch (error) { process.send({ error: error.message, stack: error.stack }); }
});

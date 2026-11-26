'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const mongoose = require('mongoose');
const helpers = require('./testHelpers');
const { User } = require('../modules/users/user.model');
const { Order } = require('../modules/orders/order.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { Adjustment, Intent, adjust } = require('../shared/security/adminWalletAdjustment');
const { Event } = require('../shared/security/securityEvent');
const emergency = require('../shared/security/emergency');
const workers = new Set();
let dir, marker;
const worker = () => {
    const child = fork(path.join(__dirname, 'fixtures/securityWorker.cjs'), [], { env: { ...process.env, FINANCIAL_EMERGENCY_FILE: marker }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    workers.add(child); return child;
};
const ask = (child, job) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Worker checkpoint timeout')), 20000);
    child.once('message', message => { clearTimeout(timer); message.error ? reject(new Error(message.stack || message.error)) : resolve(message); });
    child.send({ ...job, db: mongoose.connection.name });
});
const kill = child => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGKILL'); });
beforeAll(async () => {
    await helpers.connectTestDB();
    // Only the disposable mongod: expire abandoned transactions quickly rather
    // than leaving their locks alive for the production default of 60 seconds.
    await mongoose.connection.db.admin().command({ setParameter: 1, transactionLifetimeLimitSeconds: 2 });
});
beforeEach(async () => {
    process.env.FINANCIAL_EMERGENCY_MODE = 'false';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-review-freeze-')); marker = path.join(dir, 'FREEZE');
    await helpers.clearCollections();
});
afterEach(async () => {
    await Promise.all([...workers].filter(child => child.exitCode === null && !child.killed).map(kill)); workers.clear();
    // Only disposable test-owned files; equivalent to an explicit operator thaw.
    fs.rmSync(dir, { recursive: true, force: true }); delete process.env.FINANCIAL_EMERGENCY_FILE; process.env.FINANCIAL_EMERGENCY_MODE = 'false';
});
afterAll(async () => {
    await mongoose.connection.db.admin().command({ setParameter: 1, transactionLifetimeLimitSeconds: 60 });
    await helpers.disconnectTestDB();
});
const fixture = async () => {
    const { customer: user, group } = await helpers.createCustomerWithGroup({ walletBalance: 90 });
    const admin = await helpers.createAdmin(); const product = await helpers.createProduct();
    const order = await Order.create({ userId: user._id, productId: product._id, orderNumber: 990000 + Math.floor(Math.random()*10000), quantity: 1, unitPrice: '10', totalPrice: '10', usdAmount: '10', basePriceSnapshot: '10', markupPercentageSnapshot: 0, finalPriceCharged: '10', groupIdSnapshot: group._id, walletDeducted: 10, chargedAmount: 10, currency: 'USD', status: 'FAILED' });
    return { user, admin, product, order };
};
test('audit failure freezes independent workers and survives worker restart', async () => {
    const first = worker(), second = worker();
    expect((await ask(second, { action: 'check' })).frozen).toBe(false);
    expect((await ask(first, { action: 'freeze' })).frozen).toBe(true);
    expect((await ask(second, { action: 'check' })).frozen).toBe(true);
    await kill(first);
    expect((await ask(worker(), { action: 'check' })).frozen).toBe(true);
    expect(JSON.parse(fs.readFileSync(marker)).reason).toBe('AUDIT_PERSISTENCE_FAILURE');
});
test('missing and inaccessible shared freeze configuration fail closed', () => {
    process.env.FINANCIAL_EMERGENCY_FILE = path.join(dir, 'missing', 'FREEZE'); expect(emergency.isFrozen()).toBe(true);
    process.env.FINANCIAL_EMERGENCY_FILE = path.join(dir, 'not-directory', 'FREEZE'); fs.writeFileSync(path.join(dir, 'not-directory'), 'x'); expect(emergency.isFrozen()).toBe(true);
    process.env.FINANCIAL_EMERGENCY_FILE = 'relative'; expect(emergency.isFrozen()).toBe(true);
});
test('freeze blocks concurrent new wallet mutations and preserves database state', async () => {
    const { user, admin } = await fixture(); process.env.FINANCIAL_EMERGENCY_FILE = marker;
    emergency.activate();
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => adjust('ADD', user._id, 10, 'frozen', admin._id, `freeze-${index}`)));
    expect(results.every(result => result.status === 'rejected' && result.reason.code === 'EMERGENCY_FREEZE')).toBe(true);
    expect((await User.findById(user._id)).walletBalance).toBe(90); expect(await WalletTransaction.countDocuments()).toBe(0);
});
test('audit failure during an in-flight wallet transaction rolls back before commit', async () => {
    const { user, admin } = await fixture(); const financial = worker();
    expect((await ask(financial, { action: 'wallet', pause: 'resume', user: String(user._id), admin: String(admin._id) })).checkpoint).toBe('ledger-written-uncommitted');
    expect((await ask(worker(), { action: 'freeze' })).frozen).toBe(true);
    await expect(ask(financial, { action: 'resume' })).rejects.toThrow('suspended');
    expect((await User.findById(user._id)).walletBalance).toBe(90); expect(await WalletTransaction.countDocuments()).toBe(0); expect(await Adjustment.countDocuments()).toBe(0);
});
test.each(['wallet', 'refund', 'deposit', 'order'])('killed %s transaction rolls back balances ledger and markers before restart', async action => {
    const { user, admin, order, product } = await fixture();
    const { DepositRequest } = require('../modules/deposits/deposit.model');
    const deposit = await DepositRequest.create({ userId: user._id, paymentMethodId: 'fixture', requestedAmount: 10, currency: 'USD', exchangeRate: 1, amountUsd: 10, receiptImage: '/uploads/deposits/fixture.png' });
    const child = worker();
    expect((await ask(child, { action, user: String(user._id), admin: String(admin._id), order: String(order._id), product: String(product._id), deposit: String(deposit._id) })).checkpoint).toMatch(/uncommitted/);
    await kill(child);
    expect((await User.findById(user._id)).walletBalance).toBe(90);
    expect(await WalletTransaction.countDocuments()).toBe(0); expect(await Adjustment.countDocuments()).toBe(0);
    if (action === 'wallet') expect((await Intent.findOne({ actor: admin._id, key: 'worker-wallet-key' })).state).toBe('UNKNOWN');
    expect((await Order.findById(order._id)).refunded).toBe(false);
    expect(await Order.countDocuments()).toBe(1); expect((await DepositRequest.findById(deposit._id)).status).toBe('PENDING');
    expect(await Event.countDocuments({ action: 'DEPOSIT_APPROVED' })).toBe(0);
    await new Promise(resolve => setTimeout(resolve, 3000));
    // A fresh process must be able to finish once the abandoned transaction
    // expires. Actual writes verify rollback, rather than only snapshot reads.
    const restarted = worker();
    expect((await ask(restarted, { action, pause: false, user: String(user._id), admin: String(admin._id), order: String(order._id), product: String(product._id), deposit: String(deposit._id) })).completed).toBe(true);
    expect(await WalletTransaction.countDocuments()).toBe(1);
    if (action === 'order') {
        const placed = await Order.findOne({ idempotencyKey: 'kill-order-key' });
        expect(placed).toBeTruthy(); expect((await User.findById(user._id)).walletBalance).toBe(90 - Number(placed.chargedAmount));
    } else expect((await User.findById(user._id)).walletBalance).toBe(100);
    if (action === 'wallet') expect(await Adjustment.countDocuments()).toBe(1);
    const actionName = { wallet: 'ADMIN_WALLET_ADJUSTMENT', refund: 'ORDER_REFUNDED', deposit: 'DEPOSIT_APPROVED', order: 'ORDER_PLACED' }[action];
    expect(await Event.countDocuments({ action: actionName })).toBe(1);
    if (action === 'wallet') {
        const journal = await Event.findOne({ action: actionName });
        expect(String(journal.actorId)).toBe(String(admin._id)); expect(journal.actorRole).toBe('ADMIN');
        expect(journal.metadata.operationKey).toBe('worker-wallet-key');
    }
    if (action === 'deposit') expect((await DepositRequest.findById(deposit._id)).status).toBe('APPROVED');
    if (action === 'refund') expect((await Order.findById(order._id)).refunded).toBe(true);
    process.env.FINANCIAL_EMERGENCY_FILE = marker; emergency.activate();
    expect((await ask(worker(), { action: 'check' })).frozen).toBe(true);
});
test('killed supplier dispatch retains durable uncertainty and cannot place or refund again', async () => {
    const { user, order } = await fixture(); await Order.updateOne({ _id: order._id }, { $set: { status: 'PROCESSING' } });
    const child = worker(); expect((await ask(child, { action: 'dispatch', order: String(order._id) })).checkpoint).toBe('supplier-received'); await kill(child);
    let persisted = await Order.findById(order._id); expect(persisted.providerOutcome).toBe('uncertain'); expect(persisted.providerDispatchReference).toBe(String(order.orderNumber));
    // Expire lease to reproduce restart after the old worker's lock expires.
    await Order.updateOne({ _id: order._id }, { $set: { fulfillmentLockUntil: new Date(0) } });
    const placeOrder = jest.fn(); const svc = require('../modules/orders/orderFulfillment.service');
    expect((await svc.executeOrder(order._id, { placeOrder })).reconciliationRequired).toBe(true); expect(placeOrder).not.toHaveBeenCalled();
    await expect(svc.refundFailedOrder(persisted)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    await expect(require('../modules/orders/order.service').markOrderAsFailed(order._id)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    await expect(require('../modules/orders/order.service').processOrderRefund(order._id)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    await expect(require('../modules/admin/admin.orders.service').refundOrder(order._id, user._id)).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    expect((await User.findById(user._id)).walletBalance).toBe(90); expect(await WalletTransaction.countDocuments()).toBe(0);
});

'use strict';
jest.mock('../services/email.service', () => ({ sendTwoFactorOtpEmail: jest.fn().mockResolvedValue() }));
const mongoose = require('mongoose');
const helpers = require('./testHelpers');
const tokens = require('../shared/security/tokens');
const auth = require('../modules/auth/auth.service');
const { User } = require('../modules/users/user.model');
const { Order } = require('../modules/orders/order.model');
const { reserveDispatch, Reservation } = require('../shared/security/supplierVelocity');
const { executeOrder } = require('../modules/orders/orderFulfillment.service');
const { adjust } = require('../shared/security/adminWalletAdjustment');
beforeAll(helpers.connectTestDB);
afterAll(helpers.disconnectTestDB);
beforeEach(async () => {
    process.env.FINANCIAL_EMERGENCY_MODE = 'false';
    process.env.SUPPLIER_USER_HOURLY_USD_LIMIT = '100';
    process.env.SUPPLIER_GLOBAL_HOURLY_USD_LIMIT = '150';
    await helpers.clearCollections();
});
afterEach(() => { delete process.env.SUPPLIER_USER_HOURLY_USD_LIMIT; delete process.env.SUPPLIER_GLOBAL_HOURLY_USD_LIMIT; });
const makeOrder = async (userId, amount = 60) => {
    const product = await helpers.createProduct({ executionType: 'automatic' });
    return Order.create({ userId, productId: product._id, orderNumber: Math.floor(Math.random() * 1e12), quantity: 1,
        unitPrice: amount, totalPrice: amount, usdAmount: amount, basePriceSnapshot: amount,
        markupPercentageSnapshot: 0, finalPriceCharged: amount, groupIdSnapshot: new mongoose.Types.ObjectId(),
        status: 'PROCESSING', executionType: 'automatic', fulfillmentLockOwner: 'test-lock' });
};
test.each(['ADMIN', 'SUPERVISOR'])('mandatory MFA for %s even when legacy flag is false', async (role) => {
    const user = await helpers.createAdmin({ role, isTwoFactorEnabled: false });
    expect(() => tokens.sign(user)).toThrow('MFA completion proof');
    expect(() => tokens.validateUser({ sv: String(user.sessionVersion), purpose: 'access', mfa: false }, user)).toThrow();
    const challenge = await auth.login({ email: user.email, password: 'AdminPass@1' });
    expect(challenge.requires2FA).toBe(true); expect(challenge.token).toBeUndefined();
    const email = require('../services/email.service').sendTwoFactorOtpEmail;
    const code = email.mock.calls.at(-1)[1];
    const verified = await auth.verify2FA(challenge.tempToken, code);
    const stored = await User.findById(user._id);
    expect(stored.isTwoFactorEnabled).toBe(true);
    expect(() => tokens.validateUser(tokens.verify(verified.token), stored)).not.toThrow();
    await expect(auth.disable2FA(user._id, { password: 'AdminPass@1' })).rejects.toMatchObject({ code: 'MFA_REQUIRED' });
});
test('Google login also challenges privileged users with MFA disabled', async () => {
    const user = await helpers.createAdmin({ isTwoFactorEnabled: false });
    const challenge = await auth.loginWithGoogle(user);
    expect(challenge.requires2FA).toBe(true); expect(challenge.token).toBeUndefined();
});
test('wallet rejects missing MFA and all modes enforce a 5000 change cap', async () => {
    const { customer } = await helpers.createCustomerWithGroup();
    const admin = await helpers.createAdmin({ isTwoFactorEnabled: false });
    await expect(adjust('ADD', customer._id, 1, '', admin._id, 'no-mfa')).rejects.toThrow('MFA');
    admin.isTwoFactorEnabled = true; await admin.save();
    await expect(adjust('ADD', customer._id, 5001, '', admin._id, 'over-add')).rejects.toMatchObject({ code: 'INVALID_ADJUSTMENT_AMOUNT' });
    await expect(adjust('SET', customer._id, 5101, '', admin._id, 'over-set')).rejects.toMatchObject({ code: 'INVALID_ADJUSTMENT_AMOUNT' });
    await adjust('ADD', customer._id, 5000, '', admin._id, 'boundary');
    expect((await User.findById(customer._id)).walletBalance).toBe(5100);
});
test('concurrent reservations cannot exceed a user budget and rejected calls have no dispatch fence', async () => {
    const { customer } = await helpers.createCustomerWithGroup();
    const orders = await Promise.all([makeOrder(customer._id), makeOrder(customer._id)]);
    const results = await Promise.allSettled(orders.map(order => reserveDispatch(order, 'test-lock', String(order._id))));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected').reason.code).toBe('SUPPLIER_VELOCITY_LIMIT');
    expect(await Reservation.countDocuments()).toBe(1);
    expect(await Order.countDocuments({ providerDispatchStartedAt: { $ne: null } })).toBe(1);
});
test('global budget covers different users and reservations age out after a rolling hour', async () => {
    process.env.SUPPLIER_GLOBAL_HOURLY_USD_LIMIT = '100';
    const first = await makeOrder(new mongoose.Types.ObjectId());
    await reserveDispatch(first, 'test-lock', 'first');
    const second = await makeOrder(new mongoose.Types.ObjectId());
    await expect(reserveDispatch(second, 'test-lock', 'second')).rejects.toMatchObject({ code: 'SUPPLIER_VELOCITY_LIMIT' });
    await Reservation.updateMany({}, { $set: { attemptedAt: new Date(Date.now() - 3600001) } });
    expect(await reserveDispatch(second, 'test-lock', 'second')).toBeTruthy();
});
test('budget and fence roll back together if audit persistence fails', async () => {
    const order = await makeOrder(new mongoose.Types.ObjectId());
    const spy = jest.spyOn(require('../shared/security/securityEvent'), 'write').mockRejectedValueOnce(new Error('audit unavailable'));
    try { await expect(reserveDispatch(order, 'test-lock', 'audit')).rejects.toThrow('audit unavailable'); }
    finally { spy.mockRestore(); }
    expect(await Reservation.countDocuments()).toBe(0);
    expect((await Order.findById(order._id)).providerDispatchStartedAt).toBeNull();
});
test.each(['0', 'invalid'])('invalid limit %s blocks supplier calls and moves order to review', async (limit) => {
    process.env.SUPPLIER_USER_HOURLY_USD_LIMIT = limit;
    const order = await makeOrder(new mongoose.Types.ObjectId());
    await Order.updateOne({ _id: order._id }, { $set: { fulfillmentLockOwner: null } });
    const provider = { placeOrder: jest.fn() };
    const result = await executeOrder(order._id, provider);
    expect(provider.placeOrder).not.toHaveBeenCalled(); expect(result.manualReview).toBe(true);
    expect((await Order.findById(order._id)).status).toBe('MANUAL_REVIEW');
});
test('an over-budget order never calls the supplier or receives a dispatch fence', async () => {
    const order = await makeOrder(new mongoose.Types.ObjectId(), 101);
    await Order.updateOne({ _id: order._id }, { $set: { fulfillmentLockOwner: null } });
    const provider = { placeOrder: jest.fn() };
    const result = await executeOrder(order._id, provider);
    expect(provider.placeOrder).not.toHaveBeenCalled(); expect(result.manualReview).toBe(true);
    const saved = await Order.findById(order._id);
    expect(saved.providerErrorCode).toBe('SUPPLIER_VELOCITY_LIMIT');
    expect(saved.providerDispatchStartedAt).toBeNull(); expect(await Reservation.countDocuments()).toBe(0);
});
test('parallel different-account reservations share the platform cap', async () => {
    process.env.SUPPLIER_GLOBAL_HOURLY_USD_LIMIT = '100';
    const orders = await Promise.all([makeOrder(new mongoose.Types.ObjectId()), makeOrder(new mongoose.Types.ObjectId())]);
    const results = await Promise.allSettled(orders.map(order => reserveDispatch(order, 'test-lock', String(order._id))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await Reservation.countDocuments()).toBe(1);
});

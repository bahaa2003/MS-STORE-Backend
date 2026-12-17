'use strict';

/**
 * admin.test.js — Admin Dashboard API Test Suite
 *
 * Covers:
 *  [1] Admin Users Service — list + filter, get, update, soft-delete
 *  [2] Admin Wallet Service — add funds, deduct funds, balance guards
 *  [3] Admin Settings Service — list, get, update
 *  [4] Admin validation — Joi schema guards
 */

const mongoose = require('mongoose');
const { User, USER_STATUS } = require('../modules/users/user.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { Setting, seedDefaultSettings } = require('../modules/admin/setting.model');
const { Order, ORDER_STATUS, ORDER_EXECUTION_TYPES } = require('../modules/orders/order.model');

const adminUsersService = require('../modules/admin/admin.users.service');
const adminWalletService = require('../modules/admin/admin.wallet.service');
const adminSettingService = require('../modules/admin/admin.settings.service');
const adminOrdersService = require('../modules/admin/admin.orders.service');
const { validateBody, schemas } = require('../modules/admin/admin.validation');

const {
    connectTestDB,
    disconnectTestDB,
    clearCollections,
    createGroup,
    createCustomer,
    createAdmin,
    createProduct,
    USER_STATUS: _STATUS,
} = require('./testHelpers');

// ─── Lifecycle ────────────────────────────────────────────────────────────────

beforeAll(async () => { await connectTestDB(); });
afterAll(async () => { await disconnectTestDB(); });
beforeEach(async () => { await clearCollections(); });

// ─── Helpers ─────────────────────────────────────────────────────────────────

const setup = async () => {
    const group = await createGroup({ name: 'Standard', percentage: 10 });
    const admin = await createAdmin({ groupId: group._id });
    const customer = await createCustomer({ groupId: group._id });
    return { group, admin, customer };
};

const createCoinRechargeManualReviewOrder = async (customer, group) => {
    const product = await createProduct({ executionType: ORDER_EXECUTION_TYPES.AUTOMATIC });
    return Order.create({
        orderNumber: 800000000 + Math.floor(Math.random() * 100000000),
        userId: customer._id,
        productId: product._id,
        quantity: 1,
        unitPrice: '50',
        totalPrice: '50',
        basePriceSnapshot: '50',
        markupPercentageSnapshot: 0,
        finalPriceCharged: '50',
        groupIdSnapshot: group._id,
        walletDeducted: 50,
        creditUsedAmount: '0',
        chargedAmount: 50,
        currency: 'USD',
        status: ORDER_STATUS.MANUAL_REVIEW,
        executionType: ORDER_EXECUTION_TYPES.AUTOMATIC,
        providerCode: 'coin-recharge',
    });
};

// ═══════════════════════════════════════════════════════════════════════════════
// [1] Admin Users Service
// ═══════════════════════════════════════════════════════════════════════════════

describe('[1] Admin Users Service', () => {

    it('listUsers returns all users with pagination', async () => {
        const { group } = await setup();
        await createCustomer({ groupId: group._id });
        await createCustomer({ groupId: group._id });

        const result = await adminUsersService.listUsers({ page: 1, limit: 10 });
        // admin + 2 customers created in beforeEach + 2 here = at least 4
        expect(result.users.length).toBeGreaterThanOrEqual(2);
        expect(result.pagination).toMatchObject({ page: 1, limit: 10 });
        expect(typeof result.pagination.total).toBe('number');
    });

    it('listUsers filters by status=PENDING', async () => {
        const { group, admin } = await setup();
        const pending = await createCustomer({
            groupId: group._id,
            status: USER_STATUS.PENDING,
        });

        const result = await adminUsersService.listUsers({ status: 'PENDING' });
        const ids = result.users.map((u) => u._id.toString());
        expect(ids).toContain(pending._id.toString());
        // admin is ACTIVE — should not appear
        expect(ids).not.toContain(admin._id.toString());
    });

    it('listUsers filters by email (partial match)', async () => {
        const { group } = await setup();
        const unique = await createCustomer({
            groupId: group._id,
            email: `xyzUnique-${Date.now()}@example.com`,
        });

        const result = await adminUsersService.listUsers({ email: 'xyzUnique' });
        expect(result.users.map((u) => u._id.toString())).toContain(unique._id.toString());
    });

    it('listUsers excludes soft-deleted users', async () => {
        const { group, admin, customer } = await setup();
        await adminUsersService.deleteUser(customer._id, admin._id);

        const result = await adminUsersService.listUsers({});
        const ids = result.users.map((u) => u._id.toString());
        expect(ids).not.toContain(customer._id.toString());
    });

    it('getUserById returns full user with groupId populated', async () => {
        const { customer } = await setup();
        const user = await adminUsersService.getUserById(customer._id);
        expect(user._id.toString()).toBe(customer._id.toString());
        expect(user.groupId).toBeDefined();
    });

    it('getUserById throws NotFoundError for unknown id', async () => {
        const fakeId = new mongoose.Types.ObjectId();
        await expect(adminUsersService.getUserById(fakeId))
            .rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('updateUser changes name and status', async () => {
        const { customer, admin } = await setup();
        const updated = await adminUsersService.updateUser(
            customer._id,
            { name: 'Updated Name', status: USER_STATUS.ACTIVE },
            admin._id
        );
        expect(updated.name).toBe('Updated Name');
        expect(updated.status).toBe(USER_STATUS.ACTIVE);
    });

    it('updateUser rejects duplicate email', async () => {
        const { group, admin, customer } = await setup();
        const other = await createCustomer({ groupId: group._id });
        await expect(
            adminUsersService.updateUser(customer._id, { email: other.email }, admin._id)
        ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('deleteUser soft-deletes: sets deletedAt and blocks from list', async () => {
        const { customer, admin } = await setup();
        await adminUsersService.deleteUser(customer._id, admin._id);

        const fresh = await User.findById(customer._id);
        expect(fresh.deletedAt).not.toBeNull();
        expect(fresh.status).toBe(USER_STATUS.REJECTED);
    });

    it('deleteUser throws if already deleted', async () => {
        const { customer, admin } = await setup();
        await adminUsersService.deleteUser(customer._id, admin._id);
        await expect(adminUsersService.deleteUser(customer._id, admin._id))
            .rejects.toMatchObject({ code: 'ALREADY_DELETED' });
    });

    it('deleteUser throws CANNOT_DELETE_ADMIN for admin accounts', async () => {
        const { admin } = await setup();
        await expect(adminUsersService.deleteUser(admin._id, admin._id))
            .rejects.toMatchObject({ code: 'CANNOT_DELETE_ADMIN' });
    });

    it('approveUser transitions PENDING → ACTIVE', async () => {
        await require('../modules/currency/currency.model')
            .Currency.create({
                code: 'USD',
                name: 'US Dollar',
                symbol: '$',
                platformRate: 1,
                isActive: true
            });

        const { group, admin } = await setup();
        const pending = await createCustomer({
            groupId: group._id,
            status: USER_STATUS.PENDING,
        });
        const result = await adminUsersService.approveUser(pending._id, admin._id);
        expect(result.status).toBe(USER_STATUS.ACTIVE);
    });

    it('rejectUser transitions ACTIVE → REJECTED', async () => {
        const { customer, admin } = await setup();
        const result = await adminUsersService.rejectUser(customer._id, admin._id);
        expect(result.status).toBe(USER_STATUS.REJECTED);
    });
});

// ═══════════════════════════════════════════════════════════════════════════════
// [2] Admin Wallet Service
// ═══════════════════════════════════════════════════════════════════════════════

describe('[2] Admin Wallet Service', () => {

    it('addFunds credits the user wallet and creates a CREDIT transaction', async () => {
        const { customer, admin } = await setup();
        const before = customer.walletBalance;

        await adminWalletService.addFunds(customer._id, 50, 'Test credit', admin._id, require('node:crypto').randomUUID());

        const updated = await User.findById(customer._id);
        expect(updated.walletBalance).toBeCloseTo(before + 50, 2);

        const txn = await WalletTransaction.findOne({ userId: customer._id, type: 'CREDIT' });
        expect(txn).not.toBeNull();
        expect(txn.amount).toBe(50);
    });

    it('addFunds rejects amount = 0', async () => {
        const { customer, admin } = await setup();
        await expect(adminWalletService.addFunds(customer._id, 0, 'bad', admin._id, require('node:crypto').randomUUID()))
            .rejects.toMatchObject({ code: 'INVALID_ADJUSTMENT_AMOUNT' });
    });

    it('addFunds rejects amount > 5000', async () => {
        const { customer, admin } = await setup();
        await expect(adminWalletService.addFunds(customer._id, 5_001, 'too big', admin._id, require('node:crypto').randomUUID()))
            .rejects.toMatchObject({ code: 'INVALID_ADJUSTMENT_AMOUNT' });
    });

    it('deductFunds reduces wallet and creates a DEBIT transaction', async () => {
        const { customer, admin } = await setup();
        const before = customer.walletBalance;   // 100 from helper

        await adminWalletService.deductFunds(customer._id, 30, 'Test debit', admin._id, require('node:crypto').randomUUID());

        const updated = await User.findById(customer._id);
        expect(updated.walletBalance).toBeCloseTo(before - 30, 2);

        const txn = await WalletTransaction.findOne({ userId: customer._id, type: 'DEBIT' });
        expect(txn).not.toBeNull();
        expect(txn.amount).toBe(30);
    });

    it('deductFunds throws INSUFFICIENT_BALANCE when wallet is too low', async () => {
        const { customer, admin } = await setup();
        // customer has 100 — try to deduct 200
        await expect(adminWalletService.deductFunds(customer._id, 200, 'overdraft', admin._id, require('node:crypto').randomUUID()))
            .rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });

        // Wallet must be unchanged
        const after = await User.findById(customer._id);
        expect(after.walletBalance).toBe(customer.walletBalance);
    });

    it('getWallet returns user with balance fields', async () => {
        const { customer } = await setup();
        const wallet = await adminWalletService.getWallet(customer._id);
        expect(wallet.user.walletBalance).toBeDefined();
        expect(wallet.user.creditLimit).toBeDefined();
        expect(wallet.recentTransactions).toEqual(expect.any(Array));
    });

    it('getTransactionHistory returns paginated transactions', async () => {
        const { customer, admin } = await setup();
        await adminWalletService.addFunds(customer._id, 10, 'r1', admin._id, require('node:crypto').randomUUID());
        await adminWalletService.addFunds(customer._id, 20, 'r2', admin._id, require('node:crypto').randomUUID());

        const result = await adminWalletService.getTransactionHistory(customer._id, { page: 1, limit: 5 });
        expect(result.transactions.length).toBeGreaterThanOrEqual(2);
        expect(result.pagination.total).toBeGreaterThanOrEqual(2);
    });

    it('listWallets returns paginated users summary', async () => {
        await setup();
        const result = await adminWalletService.listWallets({ page: 1, limit: 10 });
        expect(Array.isArray(result.wallets)).toBe(true);
        expect(result.pagination).toBeDefined();
    });
});

// ═══════════════════════════════════════════════════════════════════════════════
// [3] Admin Settings Service
// ═══════════════════════════════════════════════════════════════════════════════

describe('[3] Admin Settings Service', () => {
    beforeEach(async () => {
        adminSettingService.invalidateSettingsCache();
        await seedDefaultSettings();
    });

    it('listSettings returns all seeded settings', async () => {
        const settings = await adminSettingService.listSettings();
        expect(settings.length).toBeGreaterThanOrEqual(5);
        const keys = settings.map((s) => s.key);
        expect(keys).toContain('maintenanceMode');
        expect(keys).toContain('orderTimeoutMinutes');
    });

    it('getSettingByKey retrieves a known setting', async () => {
        const s = await adminSettingService.getSettingByKey('maintenanceMode');
        expect(s.key).toBe('maintenanceMode');
        expect(typeof s.value).toBe('boolean');
    });

    it('getSettingByKey throws NOT_FOUND for unknown key', async () => {
        await expect(adminSettingService.getSettingByKey('nonExistentKey99'))
            .rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('updateSetting changes the value and records updatedBy', async () => {
        const { admin } = await setup();
        const updated = await adminSettingService.updateSetting('maintenanceMode', true, admin._id);
        expect(updated.value).toBe(true);
        expect(updated.updatedBy.toString()).toBe(admin._id.toString());

        // Verify persisted
        const fresh = await adminSettingService.getSettingByKey('maintenanceMode');
        expect(fresh.value).toBe(true);
    });

    it('updateSetting invalidates cached payment settings', async () => {
        const { admin } = await setup();
        const cached = await adminSettingService.getPaymentSettings();
        expect(cached.paymentGroups).toEqual([]);

        const paymentGroups = [
            {
                id: 'bank-transfer',
                name: 'Bank Transfer',
                isActive: true,
                methods: [
                    {
                        id: 'bank-egp',
                        name: 'EGP Bank',
                        isActive: true,
                    },
                ],
            },
        ];

        await adminSettingService.updateSetting('paymentGroups', paymentGroups, admin._id);

        const fresh = await adminSettingService.getPaymentSettings();
        expect(fresh.paymentGroups).toEqual(paymentGroups);
    });

    it('updateSetting throws NOT_FOUND for unknown key', async () => {
        const { admin } = await setup();
        await expect(
            adminSettingService.updateSetting('unknownSetting', 999, admin._id)
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('seedDefaultSettings is idempotent — re-seeding does NOT overwrite admin changes', async () => {
        const { admin } = await setup();
        await adminSettingService.updateSetting('orderTimeoutMinutes', 999, admin._id);
        await seedDefaultSettings();   // re-seed
        const s = await adminSettingService.getSettingByKey('orderTimeoutMinutes');
        expect(s.value).toBe(999);    // admin value preserved
    });
});

// ═══════════════════════════════════════════════════════════════════════════════
// [4] Coin-recharge manual-review safety
// ═══════════════════════════════════════════════════════════════════════════════

describe('[4] Coin-recharge manual-review safety', () => {
    it('blocks every generic state-changing service path while coin recharge is in MANUAL_REVIEW', async () => {
        const { group, admin, customer } = await setup();
        const order = await createCoinRechargeManualReviewOrder(customer, group);
        const expectBlocked = { code: 'COIN_RECHARGE_MANUAL_REVIEW_REQUIRES_RESOLUTION' };

        await expect(adminOrdersService.refundOrder(order._id, admin._id)).rejects.toMatchObject(expectBlocked);
        await expect(adminOrdersService.completeOrder(order._id, admin._id)).rejects.toMatchObject(expectBlocked);
        await expect(adminOrdersService.updateOrderStatus(order._id, 'completed', admin._id)).rejects.toMatchObject(expectBlocked);
        await expect(adminOrdersService.retryOrder(order._id, admin._id)).rejects.toMatchObject(expectBlocked);
        await expect(adminOrdersService.syncOrderProviderStatus(order._id, admin._id)).rejects.toMatchObject(expectBlocked);
    });

    it('dedicated delivered resolution atomically completes without a wallet mutation', async () => {
        const { group, admin, customer } = await setup();
        const order = await createCoinRechargeManualReviewOrder(customer, group);
        const walletBefore = (await User.findById(customer._id)).walletBalance;

        const updated = await adminOrdersService.resolveCoinRechargeManualReview(order._id, admin._id, {
            resolution: 'delivered', reason: 'Supplier evidence confirmed delivery',
        });

        expect(updated.status).toBe(ORDER_STATUS.COMPLETED);
        expect(updated.refunded).toBe(false);
        expect((await User.findById(customer._id)).walletBalance).toBe(walletBefore);
        expect(await WalletTransaction.countDocuments({ userId: customer._id, type: 'REFUND' })).toBe(0);
    });

    it('dedicated refund resolution refunds once and cannot be resolved again', async () => {
        const { group, admin, customer } = await setup();
        const order = await createCoinRechargeManualReviewOrder(customer, group);
        const walletBefore = (await User.findById(customer._id)).walletBalance;

        const updated = await adminOrdersService.resolveCoinRechargeManualReview(order._id, admin._id, {
            resolution: 'refund', reason: 'Supplier evidence confirmed no delivery',
        });

        expect(updated.status).toBe(ORDER_STATUS.FAILED);
        expect(updated.refunded).toBe(true);
        expect((await User.findById(customer._id)).walletBalance).toBe(walletBefore + 50);
        expect(await WalletTransaction.countDocuments({ userId: customer._id, type: 'REFUND' })).toBe(1);
        await expect(adminOrdersService.resolveCoinRechargeManualReview(order._id, admin._id, {
            resolution: 'refund', reason: 'Attempt a second refund',
        })).rejects.toMatchObject({ code: 'COIN_RECHARGE_MANUAL_REVIEW_ALREADY_RESOLVED' });
    });

    it('concurrent delivered and refund resolutions have exactly one winner and no contradictory financial state', async () => {
        const { group, admin, customer } = await setup();
        const order = await createCoinRechargeManualReviewOrder(customer, group);
        const walletBefore = (await User.findById(customer._id)).walletBalance;

        const outcomes = await Promise.allSettled([
            adminOrdersService.resolveCoinRechargeManualReview(order._id, admin._id, {
                resolution: 'delivered', reason: 'Delivered according to evidence',
            }),
            adminOrdersService.resolveCoinRechargeManualReview(order._id, admin._id, {
                resolution: 'refund', reason: 'Refund according to evidence',
            }),
        ]);

        expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
        expect(outcomes.filter(({ status }) => status === 'rejected')[0].reason).toMatchObject({
            code: 'COIN_RECHARGE_MANUAL_REVIEW_ALREADY_RESOLVED',
        });

        const fresh = await Order.findById(order._id);
        const refunds = await WalletTransaction.countDocuments({ userId: customer._id, type: 'REFUND' });
        if (fresh.status === ORDER_STATUS.COMPLETED) {
            expect(fresh.refunded).toBe(false);
            expect(refunds).toBe(0);
            expect((await User.findById(customer._id)).walletBalance).toBe(walletBefore);
        } else {
            expect(fresh.status).toBe(ORDER_STATUS.FAILED);
            expect(fresh.refunded).toBe(true);
            expect(refunds).toBe(1);
            expect((await User.findById(customer._id)).walletBalance).toBe(walletBefore + 50);
        }
    });
});

// ═══════════════════════════════════════════════════════════════════════════════
// [5] Validation Schemas
// ═══════════════════════════════════════════════════════════════════════════════

describe('[4] Joi Validation Schemas', () => {

    const runBodyValidation = (schema, body) => {
        const mw = validateBody(schema);
        const req = { body };
        const res = {};
        let caught = undefined;   // undefined = next not yet called
        mw(req, res, (err) => { caught = err ?? null; });
        return caught;  // null = valid, Error instance = invalid
    };

    it('updateUser: rejects empty body', () => {
        const err = runBodyValidation(schemas.updateUser, {});
        expect(err).not.toBeNull();
        expect(err.code).toBe('VALIDATION_ERROR');
    });

    it('updateUser: accepts valid name + status', () => {
        const err = runBodyValidation(schemas.updateUser, { name: 'Alice', status: 'ACTIVE' });
        expect(err).toBeNull();
    });

    it('updateUser: rejects invalid status', () => {
        const err = runBodyValidation(schemas.updateUser, { status: 'BANNED' });
        expect(err).not.toBeNull();
    });

    it('walletAdjustment: requires positive amount', () => {
        const err = runBodyValidation(schemas.walletAdjustment, { amount: -5, reason: 'x' });
        expect(err).not.toBeNull();
    });

    it('walletAdjustment: rejects amounts above 5000', () => {
        const err = runBodyValidation(schemas.walletAdjustment, { amount: 5001, reason: 'Admin top-up' });
        expect(err).toBeTruthy();
    });

    it('walletAdjustment: requires reason', () => {
        const err = runBodyValidation(schemas.walletAdjustment, { amount: 10 });
        expect(err).not.toBeNull();
    });

    it('walletAdjustment: accepts valid payload', () => {
        const err = runBodyValidation(schemas.walletAdjustment, { amount: 100, reason: 'Admin top-up' });
        expect(err).toBeNull();
    });

    it('createProvider: requires name and baseUrl', () => {
        const err = runBodyValidation(schemas.createProvider, { name: 'X' });
        expect(err).not.toBeNull();
    });

    it('createProvider: rejects invalid baseUrl', () => {
        const err = runBodyValidation(schemas.createProvider, { name: 'My Provider', baseUrl: 'not-a-url' });
        expect(err).not.toBeNull();
    });

    it('updateSetting: requires value', () => {
        const err = runBodyValidation(schemas.updateSetting, {});
        expect(err).not.toBeNull();
    });

    it('updateSetting: accepts boolean, number, or string', () => {
        expect(runBodyValidation(schemas.updateSetting, { value: false })).toBeNull();
        expect(runBodyValidation(schemas.updateSetting, { value: 42 })).toBeNull();
        expect(runBodyValidation(schemas.updateSetting, { value: 'text' })).toBeNull();
    });
});

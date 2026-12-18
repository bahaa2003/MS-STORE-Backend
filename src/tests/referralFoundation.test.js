'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');
const { Currency } = require('../modules/currency/currency.model');
const { User, USER_STATUS } = require('../modules/users/user.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { register } = require('../modules/auth/auth.service');
const { createUserWithReferralCodeRetry } = require('../modules/referrals/referral.service');
const { backfillReferralCodes } = require('../modules/referrals/referralBackfill.service');
const userService = require('../modules/users/user.service');
const {
    connectTestDB,
    disconnectTestDB,
    clearCollections,
    createGroup,
    createCustomer,
} = require('./testHelpers');

beforeAll(async () => {
    await connectTestDB();
});

afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    await disconnectTestDB();
});

beforeEach(async () => {
    await clearCollections();
});

afterEach(() => {
    jest.restoreAllMocks();
});

const seedCurrency = (overrides = {}) => Currency.create({
    code: overrides.code || 'USD',
    name: overrides.name || 'US Dollar',
    symbol: overrides.symbol || '$',
    platformRate: overrides.platformRate || 1,
    isActive: overrides.isActive !== false,
});

describe('referral identity', () => {
    it('assigns a stable referral code to a new email user', async () => {
        await seedCurrency();
        await createGroup({ name: 'Default', percentage: 0 });

        const result = await register({ phone: '+12025550101',
            name: 'Alice',
            email: `alice-${Date.now()}@example.com`,
            password: 'SecurePass@1',
            currency: 'USD',
            country: 'us',
        });

        const dbUser = await User.findById(result.user._id);
        expect(dbUser.referralCode).toMatch(/^[A-Z0-9]{10}$/);

        const originalCode = dbUser.referralCode;
        await userService.updateMyProfile(dbUser._id, { name: 'Alice Updated' });
        const updated = await User.findById(dbUser._id);
        expect(updated.referralCode).toBe(originalCode);
    });


    it('retries referral-code collisions during generated user creation', async () => {
        const group = await createGroup({ name: 'CollisionGroup', percentage: 0 });
        await User.create({
            name: 'Existing',
            email: `existing-${Date.now()}@example.com`,
            groupId: group._id,
            role: 'CUSTOMER',
            status: USER_STATUS.ACTIVE,
            verified: true,
            referralCode: 'AAAAAAAAAA',
        });

        let calls = 0;
        jest.spyOn(crypto, 'randomInt').mockImplementation(() => {
            calls += 1;
            return calls <= 10 ? 0 : 1;
        });

        const user = await createUserWithReferralCodeRetry({
            name: 'Retry User',
            email: `retry-${Date.now()}@example.com`,
            groupId: group._id,
            role: 'CUSTOMER',
            status: USER_STATUS.ACTIVE,
            verified: true,
        });

        expect(user.referralCode).toBe('BBBBBBBBBB');
    });

    it('backfill skips existing codes and dry-run performs no writes', async () => {
        const group = await createGroup({ name: 'BackfillGroup', percentage: 0 });
        const now = new Date();
        await User.collection.insertOne({
            name: 'Legacy User',
            email: `legacy-${Date.now()}@example.com`,
            groupId: group._id,
            role: 'CUSTOMER',
            status: USER_STATUS.ACTIVE,
            verified: true,
            currency: 'USD',
            walletBalance: 0,
            creditLimit: 0,
            creditUsed: 0,
            deletedAt: null,
            createdAt: now,
            updatedAt: now,
        });

        const dryRun = await backfillReferralCodes({ dryRun: true, batchSize: 2 });
        expect(dryRun.missing).toBe(1);
        expect(dryRun.updated).toBe(0);
        expect(await User.countDocuments({ referralCode: { $exists: true } })).toBe(0);

        const writeRun = await backfillReferralCodes({ dryRun: false, batchSize: 2 });
        expect(writeRun.updated).toBe(1);
        const legacy = await User.findOne({ email: /^legacy-/ });
        expect(legacy.referralCode).toMatch(/^[A-Z0-9]{10}$/);
    });
});

describe('email signup referral relationship', () => {
    it('signs up without referral', async () => {
        await seedCurrency();
        await createGroup({ name: 'NoReferralGroup', percentage: 0 });

        const result = await register({ phone: '+12025550101',
            name: 'No Referral',
            email: `no-referral-${Date.now()}@example.com`,
            password: 'SecurePass@1',
            currency: 'USD',
            country: 'EG',
        });

        const user = await User.findById(result.user._id);
        expect(user.referralCode).toMatch(/^[A-Z0-9]{10}$/);
        expect(user.referredBy).toBeNull();
        expect(user.referredAt).toBeNull();
    });

    it('links a valid referral without changing default group or creating commissions', async () => {
        await seedCurrency();
        const defaultGroup = await createGroup({ name: 'DefaultPricing', percentage: 10 });
        const referrerGroup = await createGroup({ name: 'ReferrerPricing', percentage: 1 });
        const referrer = await createCustomer({ referralEnabled: true,
            groupId: referrerGroup._id,
            email: `referrer-${Date.now()}@example.com`,
        });

        const result = await register({ phone: '+12025550101',
            name: 'Referred User',
            email: `referred-${Date.now()}@example.com`,
            password: 'SecurePass@1',
            currency: 'USD',
            country: 'SA',
            referralCode: referrer.referralCode,
        });

        const user = await User.findById(result.user._id);
        expect(String(user.referredBy)).toBe(String(referrer._id));
        expect(user.referredAt).toBeInstanceOf(Date);
        expect(String(user.groupId)).toBe(String(defaultGroup._id));
        expect(await WalletTransaction.countDocuments({ userId: user._id })).toBe(0);
    });

    it('rejects invalid, inactive, deleted, and self referral codes', async () => {
        await seedCurrency();
        const group = await createGroup({ name: 'RejectReferralGroup', percentage: 0 });
        const inactive = await createCustomer({ referralEnabled: true,
            groupId: group._id,
            status: USER_STATUS.PENDING,
            email: `inactive-${Date.now()}@example.com`,
        });
        const deleted = await createCustomer({ referralEnabled: true,
            groupId: group._id,
            deletedAt: new Date(),
            email: `deleted-${Date.now()}@example.com`,
        });
        const self = await createCustomer({ referralEnabled: true,
            groupId: group._id,
            email: `self-${Date.now()}@example.com`,
        });

        await expect(register({ phone: '+12025550101',
            name: 'Invalid',
            email: `invalid-${Date.now()}@example.com`,
            password: 'SecurePass@1',
            currency: 'USD',
            referralCode: 'BADCODE',
        })).rejects.toMatchObject({ code: 'REFERRAL_CODE_INVALID' });

        await expect(register({ phone: '+12025550101',
            name: 'Inactive',
            email: `inactive-target-${Date.now()}@example.com`,
            password: 'SecurePass@1',
            currency: 'USD',
            referralCode: inactive.referralCode,
        })).rejects.toMatchObject({ code: 'REFERRAL_OWNER_INACTIVE' });

        await expect(register({ phone: '+12025550101',
            name: 'Deleted',
            email: `deleted-target-${Date.now()}@example.com`,
            password: 'SecurePass@1',
            currency: 'USD',
            referralCode: deleted.referralCode,
        })).rejects.toMatchObject({ code: 'REFERRAL_CODE_INVALID' });

        await expect(register({ phone: '+12025550101',
            name: 'Self',
            email: self.email,
            password: 'SecurePass@1',
            currency: 'USD',
            referralCode: self.referralCode,
        })).rejects.toMatchObject({ code: 'SELF_REFERRAL_NOT_ALLOWED' });
    });
});

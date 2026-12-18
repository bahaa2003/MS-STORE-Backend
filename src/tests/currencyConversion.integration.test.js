'use strict';
// End-to-end check of PATCH /api/admin/users/:id/currency with every security
// control active (MFA, recent auth, idempotency, journal indexes, transactions).
process.env.CURRENCY_CONVERSION_ISOLATED_TEST = 'true';
jest.mock('../services/email.service', () => ({ sendTwoFactorOtpEmail: jest.fn().mockResolvedValue(), sendVerificationEmail: jest.fn().mockResolvedValue() }));
const http = require('node:http');
const jwt = require('jsonwebtoken');
const config = require('../config/config');
const tokens = require('../shared/security/tokens');
const { User } = require('../modules/users/user.model');
const { Currency } = require('../modules/currency/currency.model');
const { Journal } = require('../shared/security/currencyConversionJournal');
const { Event } = require('../shared/security/securityEvent');
const helpers = require('./testHelpers');
const app = require('../app');

let server; let origin;
const request = (method, path, token, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(`${origin}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => { let value; try { value = JSON.parse(Buffer.concat(chunks).toString()); } catch { value = Buffer.concat(chunks).toString(); } resolve({ status: res.statusCode, body: value }); });
    }); req.on('error', reject); if (data) req.write(data); req.end();
});

beforeAll(async () => {
    await helpers.connectTestDB(); await Journal.init(); await Event.init();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
    process.env.FINANCIAL_EMERGENCY_MODE = 'false';
    await helpers.clearCollections();
    await Currency.create([{ code: 'USD', name: 'US Dollar', symbol: '$', platformRate: 1, marketRate: 1, isActive: true }, { code: 'SAR', name: 'Saudi Riyal', symbol: 'SR', platformRate: 3.75, marketRate: 3.75, isActive: true }]);
});
afterEach(async () => { process.env.FINANCIAL_EMERGENCY_MODE = 'false'; await new Promise((resolve) => setTimeout(resolve, 50)); });
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); await helpers.disconnectTestDB(); });

const adminToken = (admin, overrides = {}) => jwt.sign({ id: String(admin._id), purpose: 'access', mfa: true, sv: String(admin.sessionVersion), auth_time: Math.floor(Date.now() / 1000), ...overrides }, config.jwt.secret, { issuer: 'ms-store', audience: 'ms-store-api', expiresIn: '15m' });

test('admin with MFA and recent login converts a customer currency and balances atomically', async () => {
    const admin = await helpers.createAdmin(); const { customer } = await helpers.createCustomerWithGroup({ walletBalance: 100, currency: 'USD' });
    const res = await request('PATCH', `/api/admin/users/${customer._id}/currency`, tokens.sign(admin, 'access', { mfaVerified: true }), { currency: 'SAR' }, { 'Idempotency-Key': 'conv-op-0001' });
    expect(res.status).toBe(200);
    const after = await User.findById(customer._id);
    expect(after.currency).toBe('SAR'); expect(after.walletBalance).toBe(375);
    expect(await Journal.countDocuments({ accountId: customer._id })).toBe(1);
    // Replay with the same key must not convert twice.
    const replay = await request('PATCH', `/api/admin/users/${customer._id}/currency`, tokens.sign(admin, 'access', { mfaVerified: true }), { currency: 'SAR' }, { 'Idempotency-Key': 'conv-op-0001' });
    expect(replay.status).toBe(200);
    expect((await User.findById(customer._id)).walletBalance).toBe(375);
    expect(await Journal.countDocuments({ accountId: customer._id })).toBe(1);
});

test('conversion is refused without MFA and without recent authentication', async () => {
    const admin = await helpers.createAdmin(); const { customer } = await helpers.createCustomerWithGroup({ walletBalance: 100, currency: 'USD' });
    const noMfa = await request('PATCH', `/api/admin/users/${customer._id}/currency`, adminToken(admin, { mfa: false }), { currency: 'SAR' }, { 'Idempotency-Key': 'conv-op-0002' });
    const stale = await request('PATCH', `/api/admin/users/${customer._id}/currency`, adminToken(admin, { auth_time: Math.floor(Date.now() / 1000) - 600 }), { currency: 'SAR' }, { 'Idempotency-Key': 'conv-op-0003' });
    expect(noMfa.status).toBe(401); expect(noMfa.body.code).toBe('AUTHENTICATION_ERROR');
    expect(stale.status).toBe(401); expect(stale.body.code).toBe('REAUTH_REQUIRED');
    expect((await User.findById(customer._id)).currency).toBe('USD');
});

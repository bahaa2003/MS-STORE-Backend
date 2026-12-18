'use strict';
jest.mock('../services/email.service', () => ({ sendTwoFactorOtpEmail: jest.fn().mockResolvedValue(), sendVerificationEmail: jest.fn().mockResolvedValue() }));
const http = require('node:http');
const tokens = require('../shared/security/tokens');
const { Setting } = require('../modules/admin/setting.model');
const { Event } = require('../shared/security/securityEvent');
const helpers = require('./testHelpers');
const app = require('../app');

let server; let origin;
const request = (method, path, token, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(`${origin}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => { let value; try { value = JSON.parse(Buffer.concat(chunks).toString()); } catch { value = null; } resolve({ status: res.statusCode, body: value }); });
    }); req.on('error', reject); if (data) req.write(data); req.end();
});
beforeAll(async () => { await helpers.connectTestDB(); await Event.init(); await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); origin = `http://127.0.0.1:${server.address().port}`; });
beforeEach(async () => { process.env.FINANCIAL_EMERGENCY_MODE = 'false'; await helpers.clearCollections(); });
afterAll(async () => { await new Promise((r) => server.close(r)); await helpers.disconnectTestDB(); });

const setup = async () => {
    const admin = await helpers.createAdmin();
    const { customer } = await helpers.createCustomerWithGroup({ walletBalance: 1000, currency: 'USD' }, { percentage: 10 });
    const product = await helpers.createProduct({ basePrice: 10 });
    return { admin, customer, product, adminToken: tokens.sign(admin, 'access', { mfaVerified: true }), customerToken: tokens.sign(customer, 'access', {}) };
};

test('hiding a product removes it from that customer only and blocks ordering it', async () => {
    const { customer, product, adminToken, customerToken } = await setup();
    const other = (await helpers.createCustomerWithGroup({ walletBalance: 1000 }, { percentage: 10 })).customer;
    const before = await request('GET', '/api/me/products', customerToken);
    expect(before.status).toBe(200); expect(JSON.stringify(before.body)).toContain(String(product._id));
    const hide = await request('PATCH', `/api/admin/users/${customer._id}/product-visibility/${product._id}`, adminToken, { hidden: true });
    expect(hide.status).toBe(200);
    const after = await request('GET', '/api/me/products', customerToken);
    expect(JSON.stringify(after.body)).not.toContain(String(product._id));
    const detail = await request('GET', `/api/me/products/${product._id}`, customerToken);
    expect(detail.status).toBe(404);
    const otherList = await request('GET', '/api/me/products', tokens.sign(other, 'access', {}));
    expect(JSON.stringify(otherList.body)).toContain(String(product._id));
    const admin = await request('GET', `/api/admin/users/${customer._id}/product-visibility`, adminToken);
    expect(admin.body.data.find((p) => p.id === String(product._id)).hidden).toBe(true);
});

test('customers cannot change visibility or prices', async () => {
    const { customer, product, customerToken } = await setup();
    const res = await request('PATCH', `/api/admin/users/${customer._id}/product-visibility/${product._id}`, customerToken, { hidden: true });
    expect([401, 403]).toContain(res.status);
    const price = await request('PATCH', `/api/admin/users/${customer._id}/product-price/${product._id}`, customerToken, { priceOverride: '1' });
    expect([401, 403]).toContain(price.status);
});

test('custom price validation: positive decimal only; manual product accepts it and customer sees it', async () => {
    const { customer, product, adminToken, customerToken } = await setup();
    const bad = await request('PATCH', `/api/admin/users/${customer._id}/product-price/${product._id}`, adminToken, { priceOverride: '-3' });
    expect(bad.status).toBe(400);
    const zero = await request('PATCH', `/api/admin/users/${customer._id}/product-price/${product._id}`, adminToken, { priceOverride: '0' });
    expect(zero.status).toBe(400);
    const ok = await request('PATCH', `/api/admin/users/${customer._id}/product-price/${product._id}`, adminToken, { priceOverride: '9.5' });
    expect(ok.status).toBe(200); expect(ok.body.data.priceOverride).toBe('9.5');
    const list = await request('GET', '/api/me/products', customerToken);
    const row = (list.body.data.products || list.body.data).find((p) => String(p.id || p._id) === String(product._id));
    expect(String(row.markedUpPriceUSD)).toMatch(/^9\.5/);
    const clear = await request('PATCH', `/api/admin/users/${customer._id}/product-price/${product._id}`, adminToken, { priceOverride: null });
    expect(clear.status).toBe(200);
});

test('pricing engine charges the custom price and never goes below supplier cost', async () => {
    const { calculateUserPrice } = require('../modules/orders/pricing.service');
    const Visibility = require('../modules/users/userProductVisibility.model');
    const { customer } = await helpers.createCustomerWithGroup({ walletBalance: 1000 }, { percentage: 10 });
    const manual = await helpers.createProduct({ basePrice: 10 });
    expect((await calculateUserPrice(customer._id, manual.basePrice, null, manual._id, manual)).finalPrice).toMatch(/^11/); // 10 + 10% group markup
    await Visibility.create({ userId: customer._id, productId: manual._id, priceOverride: '9.5' });
    const custom = await calculateUserPrice(customer._id, manual.basePrice, null, manual._id, manual);
    expect(custom.finalPrice).toBe('9.5'); expect(custom.markupPercentage).toBe(0);
    // supplier-linked product whose cost rose above the saved custom price: price follows supplier + markup
    const supplierLinked = { provider: manual._id, providerPrice: '12' };
    await Visibility.updateOne({ userId: customer._id, productId: manual._id }, { priceOverride: '9.5' });
    const followed = await calculateUserPrice(customer._id, manual.basePrice, null, manual._id, supplierLinked);
    expect(Number(followed.finalPrice)).toBeCloseTo(13.2, 5);
});

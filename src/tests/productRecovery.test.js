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

test('product recovery requires an administrator with MANAGE_PRODUCTS', async () => {
    const { customer } = await helpers.createCustomerWithGroup({});
    expect((await request('GET', '/api/admin/product-recovery/providers')).status).toBe(401);
    expect([401, 403]).toContain((await request('GET', '/api/admin/product-recovery/providers', tokens.sign(customer, 'access', {}))).status);
});

test('admin can list providers and search; invalid parameters are rejected', async () => {
    const admin = await helpers.createAdmin(); const token = tokens.sign(admin, 'access', { mfaVerified: true });
    const providers = await request('GET', '/api/admin/product-recovery/providers', token);
    expect(providers.status).toBe(200);
    const search = await request('GET', '/api/admin/product-recovery/search?search=abc', token);
    expect(search.status).toBe(200); expect(search.body.data.total).toBe(0);
    const bad = await request('GET', '/api/admin/product-recovery/search?sort=sideways', token);
    expect(bad.status).toBeGreaterThanOrEqual(400); expect(bad.status).toBeLessThan(500);
});

test('publish validates every item before touching anything', async () => {
    const admin = await helpers.createAdmin(); const token = tokens.sign(admin, 'access', { mfaVerified: true });
    const empty = await request('POST', '/api/admin/product-recovery/publish', token, { products: [] });
    expect(empty.status).toBeGreaterThanOrEqual(400); expect(empty.status).toBeLessThan(500);
    const bad = await request('POST', '/api/admin/product-recovery/publish', token, { products: [{ providerId: 'x', name: 'a' }] });
    expect(bad.status).toBeGreaterThanOrEqual(400); expect(bad.status).toBeLessThan(500);
});

'use strict';
jest.mock('../services/email.service', () => ({ sendTwoFactorOtpEmail: jest.fn().mockResolvedValue(), sendVerificationEmail: jest.fn().mockResolvedValue() }));
const http = require('node:http');
const tokens = require('../shared/security/tokens');
const { Setting } = require('../modules/admin/setting.model');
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
beforeAll(async () => { await helpers.connectTestDB(); await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); origin = `http://127.0.0.1:${server.address().port}`; });
beforeEach(async () => { await helpers.clearCollections(); });
afterAll(async () => { await new Promise((r) => server.close(r)); await helpers.disconnectTestDB(); });

test('status is public and defaults to off', async () => {
    const res = await request('GET', '/api/maintenance/status');
    expect(res.status).toBe(200); expect(res.body.data.enabled).toBe(false); expect(res.body.data.canBypass).toBe(false);
});

test('only an administrator can toggle; customers get 403/401', async () => {
    const { customer } = await helpers.createCustomerWithGroup({});
    const denied = await request('PATCH', '/api/maintenance/status', tokens.sign(customer, 'access', {}), { enabled: true });
    expect([401, 403]).toContain(denied.status);
    const anonymous = await request('PATCH', '/api/maintenance/status', null, { enabled: true });
    expect(anonymous.status).toBe(401);
});

test('when ON: customer API is 503 MAINTENANCE_MODE, admin keeps working, auth stays reachable', async () => {
    const admin = await helpers.createAdmin(); const { customer } = await helpers.createCustomerWithGroup({});
    const adminToken = tokens.sign(admin, 'access', { mfaVerified: true });
    const on = await request('PATCH', '/api/maintenance/status', adminToken, { enabled: true });
    expect(on.status).toBe(200); expect(on.body.data.enabled).toBe(true);
    const blocked = await request('GET', '/api/categories');
    expect(blocked.status).toBe(503); expect(blocked.body.code).toBe('MAINTENANCE_MODE');
    const adminOk = await request('GET', '/api/maintenance/status', adminToken);
    expect(adminOk.body.data.canBypass).toBe(true);
    const adminApi = await request('GET', '/api/categories', adminToken);
    expect(adminApi.status).toBe(200);
    const authRoute = await request('POST', '/api/auth/login', null, { email: 'x@y.z', password: 'nope' });
    expect(authRoute.status).not.toBe(503);
    const customerBlocked = await request('GET', '/api/categories', tokens.sign(customer, 'access', {}));
    expect(customerBlocked.status).toBe(503);
    const off = await request('PATCH', '/api/maintenance/status', adminToken, { enabled: false });
    expect(off.body.data.enabled).toBe(false);
    expect((await request('GET', '/api/categories')).status).toBe(200);
});

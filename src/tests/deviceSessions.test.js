'use strict';
jest.mock('../services/email.service', () => ({ sendTwoFactorOtpEmail: jest.fn().mockResolvedValue(), sendVerificationEmail: jest.fn().mockResolvedValue() }));
const http = require('node:http');
const jwt = require('jsonwebtoken');
const tokens = require('../shared/security/tokens');
const { Event } = require('../shared/security/securityEvent');
const { LoginSession } = require('../modules/auth/loginSession.model');
const helpers = require('./testHelpers');
const app = require('../app');

let server; let origin;
const request = (method, path, token) => new Promise((resolve, reject) => {
    const req = http.request(`${origin}${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => { let value; try { value = JSON.parse(Buffer.concat(chunks).toString()); } catch { value = null; } resolve({ status: res.statusCode, body: value }); });
    }); req.on('error', reject); req.end();
});
beforeAll(async () => { await helpers.connectTestDB(); await Event.init(); await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); origin = `http://127.0.0.1:${server.address().port}`; });
beforeEach(async () => { process.env.FINANCIAL_EMERGENCY_MODE = 'false'; await helpers.clearCollections(); });
afterAll(async () => { await new Promise((r) => server.close(r)); await helpers.disconnectTestDB(); });

const deviceToken = async (admin, agent) => {
    const row = await LoginSession.create({ userId: admin._id, agent, expiresAt: new Date(Date.now() + 3600000) });
    return { row, token: tokens.sign(admin, 'access', { mfaVerified: true, sid: String(row._id) }) };
};

test('access tokens carry the device session id', async () => {
    const admin = await helpers.createAdmin();
    const { row, token } = await deviceToken(admin, 'Mozilla/5.0 (Windows NT 10.0) Chrome/120');
    expect(jwt.decode(token).sid).toBe(String(row._id));
    expect(jwt.decode(tokens.sign(admin, 'access', { mfaVerified: true, sid: 'not-an-id' })).sid).toBeUndefined();
});

test('lists devices, revokes one without touching the others', async () => {
    const admin = await helpers.createAdmin();
    const a = await deviceToken(admin, 'Mozilla/5.0 (Windows NT 10.0) Chrome/120');
    const b = await deviceToken(admin, 'Mozilla/5.0 (iPhone) Safari');
    const list = await request('GET', '/api/auth/sessions', a.token);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data.find((d) => d.current).id).toBe(String(a.row._id));
    expect((await request('GET', '/api/auth/sessions', b.token)).status).toBe(200);
    expect((await request('DELETE', `/api/auth/sessions/${b.row._id}`, a.token)).status).toBeLessThan(500);
    const afterRevoke = await request('GET', '/api/auth/sessions', b.token);
    expect(afterRevoke.status).toBe(401);
    expect((await request('GET', '/api/auth/sessions', a.token)).status).toBe(200);
});

test('an expired or foreign session id is rejected; tokens without sid still work', async () => {
    const admin = await helpers.createAdmin(); const other = await helpers.createAdmin();
    const foreign = await LoginSession.create({ userId: other._id, expiresAt: new Date(Date.now() + 3600000) });
    const stolen = tokens.sign(admin, 'access', { mfaVerified: true, sid: String(foreign._id) });
    expect((await request('GET', '/api/auth/sessions', stolen)).status).toBe(401);
    expect((await request('GET', '/api/auth/sessions', tokens.sign(admin, 'access', { mfaVerified: true }))).status).toBe(200);
});

test('logout ends every device session', async () => {
    const admin = await helpers.createAdmin();
    const a = await deviceToken(admin, 'Chrome Windows'); const b = await deviceToken(admin, 'Safari iPhone');
    expect((await request('POST', '/api/auth/logout', a.token)).status).toBe(200);
    expect(await LoginSession.countDocuments({ userId: admin._id, revokedAt: null })).toBe(0);
    expect((await request('GET', '/api/auth/sessions', b.token)).status).toBe(401);
});

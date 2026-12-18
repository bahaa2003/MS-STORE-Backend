'use strict';
jest.mock('../services/email.service', () => ({ sendTwoFactorOtpEmail: jest.fn().mockResolvedValue(), sendVerificationEmail: jest.fn().mockResolvedValue() }));
const http = require('node:http');
const tokens = require('../shared/security/tokens');
const { Event } = require('../shared/security/securityEvent');
const service = require('../modules/theme/theme.service');
const { ThemeSettings, ThemeHistory } = require('../modules/theme/theme.model');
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

test('stores, publishes and resets a theme; history is kept', async () => {
    const admin = await helpers.createAdmin();
    const theme = service.presets()[0].configuration;
    theme.brand.logoPath = '/uploads/themes/1234567890123-1234567890abcdef.png';
    for (const count of [2, 3, 4]) {
        theme.layout.productsPerRowMobile = count;
        await service.saveDraft(admin._id, theme);
        expect((await service.settings()).draft.layout.productsPerRowMobile).toBe(count);
    }
    await service.publish(admin._id, theme);
    expect((await service.published()).published.brand.logoPath).toBe(theme.brand.logoPath);
    expect(await ThemeHistory.countDocuments()).toBe(1);
    await service.resetToDefault();
    expect((await service.published()).published).toBeNull();
    expect((await ThemeSettings.findOne({ scopeKey: 'main' })).draft).toBeNull();
});

test('theme admin API needs an administrator; the published theme is public', async () => {
    const { customer } = await helpers.createCustomerWithGroup({});
    expect((await request('GET', '/api/admin/theme/settings')).status).toBe(401);
    expect([401, 403]).toContain((await request('GET', '/api/admin/theme/settings', tokens.sign(customer, 'access', {}))).status);
    const pub = await request('GET', '/api/theme/published');
    expect(pub.status).toBe(200); expect(pub.body.data.published).toBeNull();
    const admin = await helpers.createAdmin(); const token = tokens.sign(admin, 'access', { mfaVerified: true });
    expect((await request('GET', '/api/admin/theme/settings', token)).status).toBe(200);
    const bad = await request('POST', '/api/admin/theme/draft', token, { nonsense: true });
    expect(bad.status).toBeGreaterThanOrEqual(400); expect(bad.status).toBeLessThan(500);
    const presets = await request('GET', '/api/admin/theme/presets', token);
    expect(presets.status).toBe(200);
    const body = presets.body.data.presets[0].configuration;
    expect((await request('POST', '/api/admin/theme/draft', token, body)).status).toBe(200);
});

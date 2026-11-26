'use strict';
// Offline full-stack browser verification. Never initializes a WhatsApp session,
// calls Google, or permits external supplier/application HTTP traffic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const puppeteer = require('puppeteer');
const root = path.resolve(__dirname, '..');
const frontend = path.resolve(root, '../MS-STORE-Frontend');
const results = [];
const reportFile = path.join(root, process.env.SECURITY_BROWSER_REPORT || 'security-browser-results.json');
const failedRequests = [];
const apiResponses = [];
let currentCheck = '';
let repl, browser, server, vite, fixtureFile, mongoose;
const check = async (name, fn) => { currentCheck = name; await fn(); results.push({ name, passed: true }); console.log(`PASS: ${name}`); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const main = async () => {
  require('../src/tests/securityNetworkGuard');
  const binary = path.join(root, 'node_modules/.cache/security-mongodb/mongod.exe');
  repl = await MongoMemoryReplSet.create({ binary: { systemBinary: binary, version: '7.0.14' }, replSet: { count: 1, storageEngine: 'wiredTiger' } });
  const webPort = 45000 + crypto.randomInt(0, 1000);
  const webOrigin = `http://127.0.0.1:${webPort}`;
  Object.assign(process.env, { NODE_ENV: 'test', MONGO_URI: repl.getUri(), JWT_SECRET: crypto.randomBytes(64).toString('hex'),
    PROVIDER_CREDENTIAL_KEY_ID: 'browser', PROVIDER_CREDENTIAL_KEYS: JSON.stringify({ browser: crypto.randomBytes(32).toString('hex') }),
    SAFE_LOCAL_PRODUCTION_MODE: 'true', FINANCIAL_EMERGENCY_MODE: 'false', BCRYPT_ROUNDS: '1',
    GOOGLE_CLIENT_ID: 'offline-fixture', GOOGLE_CLIENT_SECRET: 'offline-fixture', FRONTEND_URL: webOrigin, ALLOWED_ORIGINS: webOrigin });
  mongoose = require('mongoose'); await mongoose.connect(repl.getUri(), { dbName: `browser_${crypto.randomUUID().replaceAll('-', '')}` });
  const { User } = require('../src/modules/users/user.model');
  const Group = require('../src/modules/groups/group.model');
  const group = await Group.create({ name: 'Browser fixture', percentage: 0 });
  const customer = await User.create({ name: 'Local Security Customer', email: 'browser-customer@example.test', password: 'FixturePassword@123',
    role: 'CUSTOMER', status: 'ACTIVE', verified: true, isTwoFactorEnabled: true, groupId: group._id, walletBalance: 100 });
  const admin = await User.create({ name: 'Local Security Admin', email: 'browser-admin@example.test', password: 'FixturePassword@123',
    role: 'ADMIN', isTwoFactorEnabled: true, status: 'ACTIVE', verified: true, groupId: group._id });
  let lastOtp = '';
  require('../src/services/email.service').sendTwoFactorOtpEmail = async (_user, otp) => { lastOtp = otp; };
  let apiOrigin;
  const passport = require('passport');
  passport.authenticate = (strategy, options) => {
    assert.equal(strategy, 'google');
    return async (req, res, next) => {
      if (options.state) return res.redirect(`${apiOrigin}/api/auth/google/callback?state=${encodeURIComponent(options.state)}`);
      req.user = await User.findById(customer._id); next();
    };
  };
  const express = require('express'); const host = express(); let dropNextWalletResponse = false;
  host.use((req, res, next) => {
    if (dropNextWalletResponse && req.method === 'POST' && req.path.endsWith('/add')) {
      res.end = () => { req.socket.destroy(); return res; };
    }
    next();
  });
  host.use(require('../src/app'));
  server = await new Promise(resolve => { const instance = host.listen(0, '127.0.0.1', () => resolve(instance)); });
  apiOrigin = `http://127.0.0.1:${server.address().port}`;
  const { Adjustment } = require('../src/shared/security/adminWalletAdjustment');
  await Adjustment.syncIndexes();
  vite = spawn(process.execPath, [path.join(frontend, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    { cwd: frontend, env: { ...process.env, VITE_API_BASE_URL: `${apiOrigin}/api`, VITE_DATA_PROVIDER: 'real', DISABLE_HMR: 'true' }, stdio: 'ignore', windowsHide: true });
  for (let attempt = 0; ; attempt++) {
    try { await new Promise((resolve, reject) => http.get(webOrigin, res => { res.resume(); resolve(); }).on('error', reject)); break; }
    catch { if (attempt >= 100 || vite.exitCode !== null) throw new Error('Local frontend failed to start.'); await wait(100); }
  }
  const executablePath = process.env.SECURITY_CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(file => fs.existsSync(file));
  assert.ok(executablePath, 'A local Chrome/Edge executable is required.');
  browser = await puppeteer.launch({ executablePath, headless: true, args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'] });
  const page = await browser.newPage(); await page.setRequestInterception(true);
  page.on('requestfailed', request => { const url = new URL(request.url()); failedRequests.push({ origin: url.origin, path: url.pathname, error: request.failure()?.errorText }); });
  page.on('response', response => { const url = new URL(response.url()); if (url.origin === apiOrigin) apiResponses.push({ path: url.pathname, status: response.status(), cors: response.headers()['access-control-allow-origin'] }); });
  let blockedExternal = 0;
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.protocol === 'data:' || url.protocol === 'blob:') return request.continue();
    if (![webOrigin, apiOrigin].includes(url.origin)) { blockedExternal++; return request.abort(); }
    if (url.origin === webOrigin && url.pathname === '/security-fixture') return request.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div></body></html>' });
    return request.continue();
  });
  const tokens = require('../src/shared/security/tokens');
  const modulePath = '/src/services/realApi.js';
  const setSession = async (user, token) => page.evaluate(async ({ user, token }) => {
    const store = (await import('/src/store/useAuthStore.js')).default;
    store.setState({ user, token, isAuthenticated: true });
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user, token, isAuthenticated: true }, version: 0 }));
  }, { user: { id: String(user._id), role: user.role.toLowerCase(), status: 'active', email: user.email }, token });
  await check('Puppeteer upgrade launches a sandboxed local browser and WhatsApp API loads', async () => {
    const { Client } = require('whatsapp-web.js'); assert.equal(typeof Client, 'function');
    assert.equal(typeof puppeteer.launch, 'function'); assert.ok(!browser.process().spawnargs.includes('--no-sandbox'));
  });
  await check('real Google handoff reaches MFA without a bearer token in the browser URL', async () => {
    await page.goto(`${apiOrigin}/api/auth/google`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('input[inputmode="numeric"]', { timeout: 20000 });
    assert.ok(!/[?&](token|code)=/.test(page.url())); assert.ok(lastOtp.length === 6);
    const state = await page.evaluate(() => JSON.parse(localStorage.getItem('auth-storage') || '{}').state);
    assert.ok(!state?.token && !state?.isAuthenticated);
  });
  await check('real MFA verification establishes a usable scoped application session', async () => {
    const inputs = await page.$$('input[inputmode="numeric"]');
    for (let index = 0; index < inputs.length; index++) await inputs[index].type(lastOtp[index] || '');
    await page.evaluate(() => document.querySelector('input[inputmode="numeric"]').closest('form').requestSubmit());
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('auth-storage') || '{}').state?.isAuthenticated === true);
    await page.waitForNetworkIdle({ idleTime: 500 });
    const profile = await page.evaluate(async modulePath => { const api = (await import(modulePath)).default; return api.auth.getProfile(); }, modulePath);
    assert.equal(profile.email, customer.email);
  });
  await check('concurrent browser wallet submissions create a single local financial effect', async () => {
    await setSession(admin, tokens.sign(admin, 'access', { mfaVerified: true }));
    await page.evaluate(async ({ modulePath, id }) => {
      const api = (await import(modulePath)).default;
      await Promise.all(Array.from({ length: 6 }, () => api.users.addCoins(id, 10)));
    }, { modulePath, id: String(customer._id) });
    assert.equal((await User.findById(customer._id)).walletBalance, 110);
  });
  await check('lost wallet response and tab reload retain the same idempotency key', async () => {
    dropNextWalletResponse = true;
    const failed = await page.evaluate(async ({ modulePath, id }) => { try { await (await import(modulePath)).default.users.addCoins(id, 10); return false; } catch { return true; } }, { modulePath, id: String(customer._id) });
    dropNextWalletResponse = false;
    assert.ok(failed); assert.equal((await User.findById(customer._id)).walletBalance, 120);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.evaluate(async ({ modulePath, id }) => (await import(modulePath)).default.users.addCoins(id, 10), { modulePath, id: String(customer._id) });
    assert.equal((await User.findById(customer._id)).walletBalance, 120);
  });
  await check('recent-authentication retry updates the token and retains the request key', async () => {
    const stale = require('jsonwebtoken').sign({ id: String(admin._id), purpose: 'access', mfa: true, sv: String(admin.sessionVersion), auth_time: Math.floor(Date.now()/1000)-301 }, process.env.JWT_SECRET, { algorithm: 'HS256', issuer: 'ms-store', audience: 'ms-store-api', expiresIn: '15m' });
    await setSession(admin, stale);
    await page.evaluate(async ({ modulePath, id, fresh }) => {
      const module = await import(modulePath); const cleanup = module.setReauthHandler(async () => fresh);
      try { await module.default.users.addCoins(id, 5); } finally { cleanup(); }
    }, { modulePath, id: String(customer._id), fresh: tokens.sign(admin, 'access', { mfaVerified: true }) });
    assert.equal((await User.findById(customer._id)).walletBalance, 125);
  });
  await check('emergency freeze blocks the browser financial action without changing balance', async () => {
    process.env.FINANCIAL_EMERGENCY_MODE = 'true';
    try {
      const code = await page.evaluate(async ({ modulePath, id }) => { try { await (await import(modulePath)).default.users.addCoins(id, 7); return ''; } catch (error) { return error.code; } }, { modulePath, id: String(customer._id) });
      assert.equal(code, 'EMERGENCY_FREEZE'); assert.equal((await User.findById(customer._id)).walletBalance, 125);
      await page.waitForFunction(() => document.body.textContent.includes('An earlier operation may have completed; verify its status before repeating it.'));
      assert.equal(await page.evaluate(() => document.body.textContent.includes('Nothing was executed.')), false);
    } finally { process.env.FINANCIAL_EMERGENCY_MODE = 'false'; }
  });
  await check('private receipt renders as an authenticated Blob and cross-account access fails', async () => {
    const filename = `security-browser-${crypto.randomUUID()}.png`; fixtureFile = path.join(root, 'uploads/deposits', filename);
    await require('sharp')({ create: { width: 2, height: 2, channels: 4, background: '#123456' } }).png().toFile(fixtureFile);
    await require('../src/modules/deposits/deposit.model').DepositRequest.create({ userId: customer._id, paymentMethodId: 'fixture', requestedAmount: 10, currency: 'USD', exchangeRate: 1, amountUsd: 10, receiptImage: `/uploads/deposits/${filename}` });
    await setSession(customer, tokens.sign(customer, 'access', { mfaVerified: true }));
    const url = `${apiOrigin}/uploads/deposits/${filename}`;
    await page.evaluate(async url => {
      const { mountPrivateReceipt } = await import('/tests/browser-fixture.jsx');
      mountPrivateReceipt(url);
    }, url);
    await page.waitForFunction(() => { const img = document.querySelector('#security-private-receipt img'); return img?.src.startsWith('blob:') && img.naturalWidth === 2; });
    assert.equal(await page.evaluate(async ({ modulePath, url }) => (await import(modulePath)).toPrivateUploadPath(url), { modulePath, url: 'https://evil.example/uploads/deposits/fixture.png' }), null);
    const stranger = await User.create({ name: 'Other Local User', email: 'other@example.test', password: 'FixturePassword@123', role: 'CUSTOMER', status: 'ACTIVE', verified: true, groupId: group._id });
    await setSession(stranger, tokens.sign(stranger));
    const status = await page.evaluate(async ({ modulePath, url }) => { try { await (await import(modulePath)).fetchPrivateUploadBlob(url); return 200; } catch(error) { return error.status; } }, { modulePath, url });
    assert.equal(status, 403);
    await page.waitForFunction(() => !document.querySelector('#security-private-receipt img'));
  });
  await check('frontend password request supplies current proof and revokes the old session', async () => {
    const user = await User.findOne({ email: 'other@example.test' }); const oldToken = tokens.sign(user);
    await setSession(user, oldToken);
    await page.evaluate(async ({ modulePath, id }) => (await import(modulePath)).default.users.updateProfile(id,
      { currentPassword: 'FixturePassword@123', password: 'ReplacementPassword@456' }, { id }), { modulePath, id: String(user._id) });
    assert.notEqual((await User.findById(user._id)).sessionVersion, user.sessionVersion);
  });
  await check('browser logout keeps proof until server revocation completes', async () => {
    await setSession(admin, tokens.sign(admin, 'access', { mfaVerified: true }));
    const version=(await User.findById(admin._id)).sessionVersion;
    const revoked=await page.evaluate(async modulePath=>(await import(modulePath)).default.auth.logout(),modulePath);
    assert.equal(revoked.serverRevoked,true);assert.notEqual((await User.findById(admin._id)).sessionVersion,version);
  });
  await check('another tab reconciles a lost response and equal settled payments remain distinct', async () => {
    const freshAdmin = await User.findById(admin._id); await setSession(freshAdmin, tokens.sign(freshAdmin));
    const before = (await User.findById(customer._id)).walletBalance;
    dropNextWalletResponse = true;
    try {
      assert.equal(await page.evaluate(async ({ modulePath, id }) => { try { await (await import(modulePath)).default.users.addCoins(id, 3); return false; } catch { return true; } }, { modulePath, id: String(customer._id) }), true);
    } finally { dropNextWalletResponse = false; }
    assert.equal((await User.findById(customer._id)).walletBalance, before + 3);
    const tab = await browser.newPage();
    tab.on('requestfailed', request => { const url = new URL(request.url()); failedRequests.push({ tab: 2, origin: url.origin, path: url.pathname, error: request.failure()?.errorText }); });
    tab.on('response', response => { const url = new URL(response.url()); if (url.origin === apiOrigin) apiResponses.push({ tab: 2, path: url.pathname, status: response.status(), cors: response.headers()['access-control-allow-origin'] }); });
    try {
      await tab.setRequestInterception(true);
      tab.on('request', request => {
        const url = new URL(request.url());
        if (![webOrigin, apiOrigin].includes(url.origin)) return request.abort();
        return request.continue();
      });
      await tab.goto(webOrigin, { waitUntil: 'networkidle0' });
      const perform = () => tab.evaluate(async ({ modulePath, id }) => (await import(modulePath)).default.users.addCoins(id, 3), { modulePath, id: String(customer._id) });
      await perform(); assert.equal((await User.findById(customer._id)).walletBalance, before + 3);
      await perform(); assert.equal((await User.findById(customer._id)).walletBalance, before + 6);
    } finally { await tab.close(); }
  });
  await check('step-up cannot replay a financial request under another administrator', async () => {
    const freshAdmin = await User.findById(admin._id);
    const other = await User.create({ name: 'Other Admin', email: 'other-admin@example.test', password: 'FixturePassword@123', role: 'ADMIN', isTwoFactorEnabled: true, status: 'ACTIVE', verified: true, groupId: group._id });
    const stale = require('jsonwebtoken').sign({ id: String(freshAdmin._id), purpose: 'access', mfa: true, sv: String(freshAdmin.sessionVersion), auth_time: Math.floor(Date.now()/1000)-301 }, process.env.JWT_SECRET, { issuer: 'ms-store', audience: 'ms-store-api', expiresIn: '15m' });
    await setSession(freshAdmin, stale); const before = (await User.findById(customer._id)).walletBalance;
    const code = await page.evaluate(async ({ modulePath, id, fresh }) => {
      const module = await import(modulePath); const cleanup = module.setReauthHandler(async () => fresh);
      try { await module.default.users.addCoins(id, 4); return 'UNEXPECTED_SUCCESS'; } catch(error) { return error.code; } finally { cleanup(); }
    }, { modulePath, id: String(customer._id), fresh: tokens.sign(other) });
    assert.equal(code, 'REAUTH_REQUIRED'); assert.equal((await User.findById(customer._id)).walletBalance, before);
  });
  fs.writeFileSync(reportFile, JSON.stringify({ success: true, passed: results.length, failed: 0, blockedExternalRequests: blockedExternal, tests: results }, null, 2));
};
main().catch(error => {
  fs.writeFileSync(reportFile, JSON.stringify({ success: false, passed: results.length, failed: 1, currentCheck, failedRequests, apiResponses, tests: results, error: String(error.message).replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]') }, null, 2));
  console.error('Browser verification failed:', error.name, String(error.message).slice(0, 250).replace(/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]')); process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close();
  if (vite) vite.kill();
  if (server) await new Promise(resolve => server.close(resolve));
  if (mongoose) await mongoose.disconnect();
  if (repl) await repl.stop();
  if (fixtureFile && fs.existsSync(fixtureFile)) fs.unlinkSync(fixtureFile);
});

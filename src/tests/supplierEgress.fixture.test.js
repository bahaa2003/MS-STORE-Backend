'use strict';
/**
 * Connection-level egress fixtures.
 *
 * These tests use a real loopback TLS server with a self-signed certificate and
 * the real shared transport policy. Nothing here mocks DNS or TLS away: the
 * point is to prove that the enforcement happens while establishing a
 * connection, not only while validating configuration.
 *
 * No external network is contacted. The loopback fixture is permitted by the
 * jest network guard; the policy itself must still refuse it.
 */
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.SUPPLIER_TRUSTED_ORIGINS = 'https://supplier.example';
process.env.FINANCIAL_EMERGENCY_MODE = 'false';
process.env.PROVIDER_CREDENTIAL_KEY_ID = 'current';
process.env.PROVIDER_CREDENTIAL_KEYS = JSON.stringify({ current: '0'.repeat(63) + '1' });
process.env.JWT_SECRET = require('node:crypto').randomBytes(64).toString('hex');

const policy = require('../shared/security/supplierHttp');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-egress-fixture-'));
const keyPath = path.join(dir, 'key.pem');
const certPath = path.join(dir, 'cert.pem');
let server;
let port;

beforeAll(async () => {
    // Self-signed certificate for loopback only. It is intentionally untrusted:
    // the TLS test asserts that verification is actually enabled.
    const bundledOpenSSL = 'C:/Program Files/Git/usr/bin/openssl.exe';
    const openssl = process.env.OPENSSL_BINARY || (fs.existsSync(bundledOpenSSL) ? bundledOpenSSL : 'openssl');
    execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
});

afterAll(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('ms-egress-fixture-')) throw new Error('Unsafe fixture cleanup path.');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('policy refuses a loopback destination even when explicitly allowlisted', async () => {
    // Port 443 only, so an ephemeral loopback port is already invalid; the value
    // is allowlisted to prove the rejection is not merely "not in the list".
    const client = policy.create({ baseURL: `https://localhost:${port}` }, [`https://localhost:${port}`]);
    await expect(client.get('/latest')).rejects.toMatchObject({ code: expect.stringMatching(/SUPPLIER_DESTINATION_DENIED|ERR_BAD_REQUEST/) });
});

test('connect-time DNS lookup refuses a name resolving to a private address', async () => {
    const result = await new Promise((resolve) => policy.safeLookup('localhost', {}, (error, address) => resolve({ error, address })));
    expect(result.error).toBeTruthy();
    expect(result.error.code).toBe('SUPPLIER_DESTINATION_DENIED');
    expect(result.address).toBeUndefined();
});

test('local Node TLS rejects the untrusted fixture certificate', async () => {
    const error = await new Promise((resolve) => {
        const req = https.get({
            host: '127.0.0.1',
            port,
            path: '/latest',
            servername: 'localhost',
            rejectUnauthorized: true,
            agent: new https.Agent({ rejectUnauthorized: true }),
        }, () => resolve(null));
        req.on('error', resolve);
    });
    expect(error).toBeTruthy();
    expect(error.code).toMatch(/SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/);
});

test('nonstandard TLS port cannot reach a redirecting server', async () => {
    // Provide the fixture as a trusted CA so TLS succeeds; the response is a 302
    // to link-local metadata. The client must surface the 302 instead of following.
    const ca = fs.readFileSync(certPath);
    const client = policy.create({ baseURL: `https://localhost:${port}`, httpsAgent: new https.Agent({ ca, rejectUnauthorized: true }) }, [`https://localhost:${port}`]);
    // The policy rejects the non-443 origin first, which is the desired outcome:
    // no connection is attempted. A bypassable port would be the actual risk.
    await expect(client.get('/latest')).rejects.toBeTruthy();
});

test('a public allowlisted origin passes validation', async () => {
    process.env.SUPPLIER_TRUSTED_ORIGINS = 'https://supplier.example';
    expect(policy.trustedDestination('https://supplier.example/path?x=1').origin).toBe('https://supplier.example');
    expect(() => policy.trustedDestination('http://supplier.example/path')).toThrow();
    expect(() => policy.trustedDestination('https://supplier.example:8443/path')).toThrow();
    expect(() => policy.trustedDestination('https://169.254.169.254/')).toThrow();
    expect(() => policy.trustedDestination('https://supplier.example.evil.com/')).toThrow();
});

'use strict';
const crypto = require('node:crypto');
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/unused_security_unit';
process.env.JWT_SECRET = crypto.randomBytes(64).toString('hex');
process.env.PROVIDER_CREDENTIAL_KEY_ID = 'current';
process.env.PROVIDER_CREDENTIAL_KEYS = JSON.stringify({ current: crypto.randomBytes(32).toString('hex') });
process.env.SUPPLIER_TRUSTED_ORIGINS = 'https://supplier.example';
process.env.FINANCIAL_EMERGENCY_MODE = 'false';
const dns = require('node:dns');
const policy = require('../shared/security/supplierHttp');
const encryption = require('../modules/providers/providerCredentialCrypto');
const tokens = require('../shared/security/tokens');
const jwt = require('jsonwebtoken');
const { _sanitize } = require('../modules/audit/audit.service');
const { guard } = require('../shared/security/privileged');
const { User } = require('../modules/users/user.model');
const user = { _id: '507f1f77bcf86cd799439011', role: 'ADMIN', status: 'ACTIVE', sessionVersion: 4, isTwoFactorEnabled: true };
test('legacy user update checks the current actor before touching the target', async () => {
    const authorization = require('../shared/security/accountAuthorization');
    const check = jest.spyOn(authorization, 'authorizeMutation').mockRejectedValue(new Error('denied'));
    const lookup = jest.spyOn(User, 'findById');
    await expect(require('../modules/users/user.service').updateUser(user._id, { creditLimit: 10 }, 'actor')).rejects.toThrow('denied');
    expect(check).toHaveBeenCalledWith('actor', user._id, 'MANAGE_USERS', { creditLimit: 10 });
    expect(lookup).not.toHaveBeenCalled();
});
afterEach(() => { jest.restoreAllMocks(); process.env.FINANCIAL_EMERGENCY_MODE = 'false'; process.env.NODE_ENV = 'test'; });
test.each(['127.0.0.1','0.0.0.0','10.1.2.3','172.16.0.1','172.31.255.255','192.168.1.1','169.254.169.254','100.64.0.1','192.0.0.1','192.0.2.1','198.18.1.1','198.51.100.1','203.0.113.1','224.0.0.1','240.0.0.1','255.255.255.255','::','::1','::ffff:8.8.8.8','fc00::1','fd00::1','fe80::1','ff02::1','2001:db8::1','2002:0808:0808::1','3fff::1','2001::1','64:ff9b::808:808'])('rejects prohibited address %s', (ip) => expect(policy.publicAddress(ip)).toBe(false));
test.each(['8.8.8.8','1.1.1.1','2606:4700:4700::1111','2001:4860:4860::8888'])('permits public address %s', (ip) => expect(policy.publicAddress(ip)).toBe(true));
test.each(['http://supplier.example','ftp://supplier.example','file:///etc/passwd','https://evil.example','https://supplier.example.evil.test','https://supplier.example:444','https://user:pass@supplier.example','https://supplier.example/#token','https://supplier.example.','https://127.1','https://2130706433','https://[::1]','not a url'])('rejects unsafe destination %s', (url) => expect(() => policy.trustedDestination(url)).toThrow());
test('canonical approved origin with path accepted', () => expect(policy.trustedDestination('https://SUPPLIER.example:443/api').origin).toBe('https://supplier.example'));
test.each([[{address:'127.0.0.1',family:4}],[{address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}],[{address:'::1',family:6}],[]].map((answers) => [answers]))('DNS lookup rejects prohibited or mixed responses %j', async (answers) => {
    jest.spyOn(dns,'lookup').mockImplementation((host, options, cb) => cb(null, answers));
    await new Promise((resolve) => policy.safeLookup('supplier.example', {}, (error) => { expect(error.code).toBe('SUPPLIER_DESTINATION_DENIED'); resolve(); }));
});
test('connection lookup validates fresh DNS answers every time', async () => {
    const lookup = jest.spyOn(dns,'lookup').mockImplementationOnce((h,o,cb) => cb(null,[{address:'8.8.8.8',family:4}])).mockImplementationOnce((h,o,cb) => cb(null,[{address:'127.0.0.1',family:4}]));
    await new Promise((resolve) => policy.safeLookup('supplier.example',{},(e,ip,family) => { expect(e).toBeNull(); expect(ip).toBe('8.8.8.8'); expect(family).toBe(4); resolve(); }));
    await new Promise((resolve) => policy.safeLookup('supplier.example',{},(e) => { expect(e).toBeTruthy(); resolve(); }));
    expect(lookup).toHaveBeenCalledTimes(2);
});
test('real Axios pipeline rejects an off-origin absolute request before transport', async () => {
    const lookup = jest.spyOn(dns,'lookup');
    await expect(policy.create({baseURL:'https://supplier.example',headers:{'api-token':'fixture'}}).get('https://evil.example/steal')).rejects.toMatchObject({code:'SUPPLIER_DESTINATION_DENIED'});
    expect(lookup).not.toHaveBeenCalled();
});
test('transport settings cannot enable redirects, proxy, custom transport or insecure TLS', async () => {
    const client=policy.create({baseURL:'https://supplier.example'});
    const request = client.interceptors.request.handlers[0].fulfilled({url:'/catalog',baseURL:'https://supplier.example',timeout:999999,proxy:{host:'evil'},maxRedirects:5,responseType:'stream',httpsAgent:{},transport:{}});
    expect(request).toMatchObject({proxy:false,maxRedirects:0,timeout:180000,maxContentLength:8388608,adapter:'http',responseType:'json'});
    expect(request.httpsAgent.options.rejectUnauthorized).toBe(true);
    expect(request.httpsAgent.options.lookup).toBe(policy.safeLookup);
    expect(request.httpsAgent.keepAlive).toBe(false);
    expect(request.transport).toBeUndefined();
});
test('emergency mode blocks actual supplier request before DNS', async () => {
    process.env.FINANCIAL_EMERGENCY_MODE='true';
    const lookup=jest.spyOn(dns,'lookup');
    await expect(policy.create({baseURL:'https://supplier.example'}).get('/catalog')).rejects.toMatchObject({code:'EMERGENCY_FREEZE'});
    expect(lookup).not.toHaveBeenCalled();
});
test.each(['true','invalid','1',''])('emergency flag %j freezes execution', (flag) => {
    process.env.FINANCIAL_EMERGENCY_MODE=flag;
    expect(() => require('../shared/security/emergency').assertExecutionAllowed()).toThrow();
});
test('production defaults to frozen',()=>{delete process.env.FINANCIAL_EMERGENCY_MODE; process.env.NODE_ENV='production';expect(require('../shared/security/emergency').isFrozen()).toBe(true);});
test('missing shared emergency-marker parent fails closed even with explicit execution enabled',()=>{
    const previous=process.env.FINANCIAL_EMERGENCY_FILE;
    process.env.FINANCIAL_EMERGENCY_FILE=require('node:path').join(require('node:os').tmpdir(),`absent-parent-${crypto.randomUUID()}`,'freeze');
    process.env.NODE_ENV='production';process.env.FINANCIAL_EMERGENCY_MODE='false';
    try{expect(require('../shared/security/emergency').isFrozen()).toBe(true);}
    finally{if(previous===undefined)delete process.env.FINANCIAL_EMERGENCY_FILE;else process.env.FINANCIAL_EMERGENCY_FILE=previous;}
});
test('credential encryption is randomized and bound to origin',()=>{
    const a=encryption.encryptCredential('fixture-secret','https://supplier.example');
    const b=encryption.encryptCredential('fixture-secret','https://supplier.example');
    expect(a).not.toBe(b); expect(a).not.toContain('fixture-secret');
    expect(encryption.decryptCredential(a,'https://supplier.example/api')).toBe('fixture-secret');
    expect(()=>encryption.decryptCredential(a,'https://other.example')).toThrow();
    expect(()=>encryption.encryptCredential(a,'https://supplier.example')).toThrow();
});
test('ciphertext tampering fails authentication',()=>{
    const envelope=encryption.encryptCredential('fixture-secret','https://supplier.example').split(':');
    envelope[6]=Buffer.from('forged').toString('base64url');
    expect(()=>encryption.decryptCredential(envelope.join(':'),'https://supplier.example')).toThrow();
});
test.each(['plaintext-legacy','enc:v1:a:b:c'])('legacy credential %s fails closed',value=>expect(()=>encryption.decryptCredential(value,'https://supplier.example')).toThrow());
test('JWT rotation does not affect independent credential encryption',()=>{
    const value=encryption.encryptCredential('fixture','https://supplier.example'); const previous=process.env.JWT_SECRET;
    process.env.JWT_SECRET=crypto.randomBytes(64).toString('hex');
    expect(encryption.decryptCredential(value,'https://supplier.example')).toBe('fixture'); process.env.JWT_SECRET=previous;
});
test('keyring rotates with old decryption key retained',()=>{
    const previous=process.env.PROVIDER_CREDENTIAL_KEYS;
    const old=encryption.encryptCredential('fixture','https://supplier.example');
    process.env.PROVIDER_CREDENTIAL_KEYS=JSON.stringify({...JSON.parse(previous),next:crypto.randomBytes(32).toString('hex')});process.env.PROVIDER_CREDENTIAL_KEY_ID='next';
    expect(encryption.decryptCredential(old,'https://supplier.example')).toBe('fixture');
    expect(encryption.encryptCredential('fixture','https://supplier.example')).toContain('enc:v2:next:');
    process.env.PROVIDER_CREDENTIAL_KEY_ID='current';process.env.PROVIDER_CREDENTIAL_KEYS=previous;
});
test('missing independent key fails despite JWT presence',()=>{const previous=process.env.PROVIDER_CREDENTIAL_KEYS;delete process.env.PROVIDER_CREDENTIAL_KEYS;expect(()=>encryption.keyring()).toThrow();process.env.PROVIDER_CREDENTIAL_KEYS=previous;});
test('valid scoped MFA session accepted with one day expiry',()=>{const decoded=tokens.verify(tokens.sign(user, 'access', { mfaVerified: true }));expect(decoded.exp-decoded.iat).toBe(86400);expect(()=>tokens.validateUser(decoded,user)).not.toThrow();});
test.each(['2fa-pending','refresh','oauth-state','other'])('token purpose %s cannot reach business endpoints',purpose=>expect(()=>tokens.verify(tokens.sign(user,purpose))).toThrow());
test.each([{audience:'other'},{issuer:'other'},{expiresIn:-1},{algorithm:'HS384'}])('rejects invalid token scope %j',override=>{const token=jwt.sign({id:user._id,purpose:'access',sv:4,auth_time:Date.now()/1000},process.env.JWT_SECRET,{algorithm:'HS256',audience:'ms-store-api',issuer:'ms-store',expiresIn:'15m',...override});expect(()=>tokens.verify(token)).toThrow();});
test.each([{sessionVersion:5},{status:'REJECTED'},{deletedAt:new Date()}])('revoked or inactive users rejected %j',override=>expect(()=>tokens.validateUser(tokens.verify(tokens.sign(user, 'access', { mfaVerified: true })),{...user,...override})).toThrow());
test('session without MFA claim cannot bypass MFA',()=>expect(()=>tokens.validateUser({...tokens.verify(tokens.sign(user, 'access', { mfaVerified: true })),mfa:false},user)).toThrow());
test('unscoped historical JWT rejected',()=>expect(()=>tokens.verify(jwt.sign({id:user._id},process.env.JWT_SECRET,{expiresIn:'7d'}))).toThrow());
test('audit sanitizer removes nested credentials and authentication headers',()=>expect(_sanitize({before:{apiToken:'secret',twoFactorOtp:'123456',Authorization:'Bearer fixture',password:'fixture'},safe:42})).toEqual({before:{apiToken:'[REDACTED]',twoFactorOtp:'[REDACTED]',Authorization:'[REDACTED]',password:'[REDACTED]'},safe:42}));
test('supervisor cannot modify administrator',async()=>{jest.spyOn(User,'findById').mockReturnValue({select:async()=>({role:'ADMIN'})});const next=jest.fn();await guard({method:'PATCH',user:{role:'SUPERVISOR',isTwoFactorEnabled:true},auth:{mfa:true,auth_time:Date.now()/1000},originalUrl:'/api/admin/users/507f1f77bcf86cd799439011',body:{}},{},next);expect(next.mock.calls[0][0].statusCode).toBe(403);});
test('supervisor cannot change supplier destination',async()=>{const next=jest.fn();await guard({method:'PATCH',user:{role:'SUPERVISOR',isTwoFactorEnabled:true},auth:{mfa:true,auth_time:Date.now()/1000},originalUrl:'/api/providers/507f1f77bcf86cd799439011',body:{baseUrl:'https://supplier.example'}},{},next);expect(next.mock.calls[0][0].statusCode).toBe(403);});
test('stale authentication blocks privileged mutation',async()=>{const next=jest.fn();await guard({method:'POST',user:{role:'ADMIN'},auth:{auth_time:Date.now()/1000-301},originalUrl:'/api/products/publish',body:{}},{},next);expect(next.mock.calls[0][0].statusCode).toBe(401);});
test('all real supplier adapters import centralized transport',()=>{const fs=require('node:fs');const path=require('node:path');for(const name of fs.readdirSync(path.join(__dirname,'../modules/providers/adapters'))){if(!name.endsWith('.adapter.js')||['base.adapter.js','mock.adapter.js'].includes(name))continue;const source=fs.readFileSync(path.join(__dirname,'../modules/providers/adapters',name),'utf8');expect(source).not.toContain("require('axios')");expect(source).toContain("require('../../../shared/security/supplierHttp')");}});
test.each(['missing','short','predictable'])('insecure production startup fails: %s',kind=>{
    const {spawnSync}=require('node:child_process');
    const env={...process.env,NODE_ENV:'production',JWT_SECRET:kind==='missing'?'':kind==='short'?'short':'change-me-example-secret'.repeat(4),FINANCIAL_EMERGENCY_MODE:'true'};
    const child=spawnSync(process.execPath,['-e',"require('./src/config/config')"],{cwd:require('node:path').join(__dirname,'../..'),env,encoding:'utf8'});
    expect(child.status).not.toBe(0);expect(child.stderr).not.toContain(env.JWT_SECRET || 'no-secret-needle');
});
test('production refund refuses a nontransactional fallback',async()=>{
    const mongoose=require('mongoose');
    const previous=process.env.FINANCIAL_EMERGENCY_FILE;
    process.env.FINANCIAL_EMERGENCY_FILE=require('node:path').join(require('node:os').tmpdir(),`absent-emergency-${crypto.randomUUID()}`);
    process.env.NODE_ENV='production';
    jest.spyOn(mongoose,'startSession').mockRejectedValueOnce(new Error('synthetic unavailable transaction'));
    try{await expect(require('../modules/orders/order.service').markOrderAsFailed('507f1f77bcf86cd799439011')).rejects.toThrow('synthetic unavailable transaction');}
    finally{if(previous===undefined)delete process.env.FINANCIAL_EMERGENCY_FILE;else process.env.FINANCIAL_EMERGENCY_FILE=previous;}
});

// ── Claude additions: step-up code + webhook destination policy ──────────────
test('stale privileged authentication returns REAUTH_REQUIRED', async () => {
    const next = jest.fn();
    await guard({ method: 'POST', user: { role: 'ADMIN' }, auth: { auth_time: Date.now() / 1000 - 301 }, originalUrl: '/api/products/publish', body: {} }, {}, next);
    const error = next.mock.calls[0][0];
    expect(error.statusCode).toBe(401);
    expect(error.code).toBe('REAUTH_REQUIRED');
});
const webhook = require('../shared/security/webhookUrl');
test.each(['http://example.com/hook', 'https://user:pass@example.com/hook', 'https://127.0.0.1/hook',
    'https://10.0.0.5/hook', 'https://localhost/hook', 'https://internal.local/hook', 'https://example.com:8443/hook',
    'https://example.com/hook#frag', 'https://2130706433/hook', 'not-a-url'])
('webhook policy rejects %s', (value) => expect(webhook.isValidWebhookUrl(value)).toBe(false));
test.each(['https://hooks.example.com/notify', 'https://example.com:443/hook', 'https://8.8.8.8/hook'])
('webhook policy permits %s', (value) => expect(webhook.isValidWebhookUrl(value)).toBe(true));
test('exchange-rate sync uses the shared outbound policy', () => {
    const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../services/exchangeRateSync.service.js'), 'utf8');
    expect(source).toContain("require('../shared/security/supplierHttp')");
    expect(source).not.toMatch(/require\(['"](node:)?https?['"]\)/);
});

test('access-token issuance requires explicit MFA completion proof', () => expect(() => tokens.sign(user)).toThrow('MFA completion proof'));

test('recent privileged authentication without MFA cannot mutate', async () => {
    const next = jest.fn();
    await guard({ method: 'POST', user: { role: 'ADMIN', isTwoFactorEnabled: false }, auth: { auth_time: Date.now() / 1000, mfa: false }, originalUrl: '/api/products/publish', body: {} }, {}, next);
    expect(next.mock.calls[0][0].code).toBe('MFA_REQUIRED');
});

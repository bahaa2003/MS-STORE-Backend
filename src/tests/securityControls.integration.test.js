'use strict';
jest.mock('../services/email.service', () => ({ sendTwoFactorOtpEmail: jest.fn().mockResolvedValue(), sendVerificationEmail: jest.fn().mockResolvedValue() }));
const http = require('node:http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const config = require('../config/config');
const tokens = require('../shared/security/tokens');
const { User } = require('../modules/users/user.model');
const { Provider } = require('../modules/providers/provider.model');
const { WalletTransaction } = require('../modules/wallet/walletTransaction.model');
const { Adjustment, Intent, adjust } = require('../shared/security/adminWalletAdjustment');
const { Event } = require('../shared/security/securityEvent');
const auth = require('../modules/auth/auth.service');
const helpers = require('./testHelpers');
const app = require('../app');
let server; let origin;
const request = (method, path, token, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(`${origin}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
        const chunks=[];res.on('data', chunk=>chunks.push(chunk));res.on('end',()=>{let value;try{value=JSON.parse(Buffer.concat(chunks).toString());}catch{value=Buffer.concat(chunks).toString();}resolve({status:res.statusCode,headers:res.headers,body:value});});
    });req.on('error',reject);if(data)req.write(data);req.end();
});
beforeAll(async()=>{await helpers.connectTestDB();await Adjustment.syncIndexes();await Event.init();await new Promise(resolve=>{server=app.listen(0,'127.0.0.1',resolve);});origin=`http://127.0.0.1:${server.address().port}`;});
beforeEach(async()=>{process.env.FINANCIAL_EMERGENCY_MODE='false';await helpers.clearCollections();});
afterEach(async()=>{process.env.FINANCIAL_EMERGENCY_MODE='false';await new Promise(resolve=>setTimeout(resolve,30));});
afterAll(async()=>{await new Promise(resolve=>server.close(resolve));await helpers.disconnectTestDB();});
const customer = async (overrides={}) => (await helpers.createCustomerWithGroup(overrides)).customer;
test('user-management permission alone cannot increase a customer credit limit through legacy routes',async()=>{
    const target=await customer();const supervisor=await helpers.createAdmin({role:'SUPERVISOR',permissions:['MANAGE_USERS']});
    const response=await request('PATCH',`/api/users/${target._id}`,tokens.sign(supervisor, 'access', { mfaVerified: true }),{creditLimit:10000});
    expect(response.status).toBe(403);expect((await User.findById(target._id)).creditLimit).toBe(0);
});
test('an administrator can log out an older session without step-up and its JWT is revoked',async()=>{
    const admin=await helpers.createAdmin();
    const token=jwt.sign({id:String(admin._id),purpose:'access',mfa:true,sv:String(admin.sessionVersion),auth_time:Math.floor(Date.now()/1000)-301},config.jwt.secret,{issuer:'ms-store',audience:'ms-store-api',expiresIn:'15m'});
    expect((await request('POST','/api/auth/logout',token,{})).status).toBe(200);
    expect((await request('GET','/api/users/me',token)).status).toBe(401);
    expect(await Event.countDocuments({action:'AUTH_SESSIONS_REVOKED'})).toBe(1);
});
const uploadAvatar = (token, content) => new Promise((resolve, reject) => {
    const boundary=`fixture-${require('node:crypto').randomUUID()}`;
    const payload=Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="avatar"; filename="fixture.png"\r\nContent-Type: image/png\r\n\r\n`),content,Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const req=http.request(`${origin}/api/users/me/avatar`,{method:'PATCH',headers:{Authorization:`Bearer ${token}`,'Content-Type':`multipart/form-data; boundary=${boundary}`,'Content-Length':payload.length}},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString())}));
    });req.on('error',reject);req.end(payload);
});
test('an HTML payload claiming to be a PNG is rejected before publication',async()=>{
    const user=await customer();const result=await uploadAvatar(tokens.sign(user, 'access', { mfaVerified: true }),Buffer.from('<html><script>invalid fixture</script></html>'));
    expect(result.status).toBe(422);expect(result.body.code).toBe('INVALID_FILE_CONTENT');
    expect((await User.findById(user._id)).avatar).toBeFalsy();
});
test('a valid decoded PNG still uploads and updates the customer avatar',async()=>{
    const user=await customer();const image=await require('sharp')({create:{width:2,height:2,channels:4,background:'#123456'}}).png().toBuffer();
    const result=await uploadAvatar(tokens.sign(user, 'access', { mfaVerified: true }),image);expect(result.status).toBe(200);
    const updated=await User.findById(user._id);expect(updated.avatar).toMatch(/^\/uploads\/avatars\//);
    const file=require('node:path').resolve(__dirname,'../..',updated.avatar.slice(1));
    expect(file.startsWith(require('node:path').resolve(__dirname,'../../uploads/avatars')+require('node:path').sep)).toBe(true);
    require('node:fs').unlinkSync(file);
});
test('self password change requires proof, revokes old sessions and accepts the replacement password',async()=>{
    const user=await customer();const token=tokens.sign(user, 'access', { mfaVerified: true });
    const denied = await request('PATCH','/api/users/me',token,{password:'NewStrongPassword@42',currentPassword:'wrong'});
    expect(denied.status).toBe(422); expect(denied.body.code).toBe('CURRENT_PASSWORD_REQUIRED');
    const response=await request('PATCH','/api/users/me',token,{password:'NewStrongPassword@42',currentPassword:'HashedPass@1'});
    expect(response.status).toBe(200);expect((await request('GET','/api/users/me',token)).status).toBe(401);
    await expect(auth.login({email:user.email,password:'NewStrongPassword@42'})).resolves.toHaveProperty('token');
});
test('MFA setup enforces attempt limits and atomically revokes pre-setup sessions',async()=>{
    const user=await customer();const token=tokens.sign(user, 'access', { mfaVerified: true });await auth.generate2FASecret(user._id);
    const code=require('../services/email.service').sendTwoFactorOtpEmail.mock.calls.at(-1)[1];
    const bad=code==='000000'?'111111':'000000';for(let i=0;i<5;i++)await expect(auth.enable2FA(user._id,bad)).rejects.toThrow();
    await expect(auth.enable2FA(user._id,code)).rejects.toThrow('locked');await auth.generate2FASecret(user._id);
    const fresh=require('../services/email.service').sendTwoFactorOtpEmail.mock.calls.at(-1)[1];
    const results=await Promise.allSettled([auth.enable2FA(user._id,fresh),auth.enable2FA(user._id,fresh)]);
    expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);expect((await request('GET','/api/users/me',token)).status).toBe(401);
});
test('identity pipeline writes cannot bypass session revocation hooks',async()=>{
    const user=await customer();await expect(User.updateOne({_id:user._id},[{$set:{role:'ADMIN'}}])).rejects.toThrow('Identity pipeline');
    expect((await User.findById(user._id)).role).toBe('CUSTOMER');
});
test('real middleware rejects old unscoped JWT and pending MFA token',async()=>{const user=await customer({isTwoFactorEnabled:true});const legacy=jwt.sign({id:user._id},config.jwt.secret,{expiresIn:'1h'});expect((await request('GET','/api/users/me',legacy)).status).toBe(401);expect((await request('GET','/api/users/me',tokens.sign(user,'2fa-pending'))).status).toBe(401);});
test('real password reset revokes JWT and reseller API token',async()=>{const user=await customer({apiToken:'fixture-api-token',isApiEnabled:true});const token=tokens.sign(user, 'access', { mfaVerified: true });const admin=await helpers.createAdmin();await require('../modules/admin/admin.users.service').resetUserPassword(user._id,'ReplacementPass@123',admin._id);expect((await request('GET','/api/users/me',token)).status).toBe(401);expect((await User.findById(user._id).select('+apiToken')).apiToken).toBeNull();});
test.each([{role:'SUPERVISOR'},{status:'REJECTED'},{isTwoFactorEnabled:true},{permissions:['MANAGE_PRODUCTS']}])('security update revokes prior sessions: %j',async(update)=>{const user=await customer();const token=tokens.sign(user, 'access', { mfaVerified: true });await User.findByIdAndUpdate(user._id,{$set:update});expect((await request('GET','/api/users/me',token)).status).toBe(401);});
test('explicit session revocation rejects the current session',async()=>{const user=await customer();const token=tokens.sign(user, 'access', { mfaVerified: true });expect((await request('POST','/api/auth/sessions/revoke',token,{})).status).toBe(200);expect((await request('GET','/api/users/me',token)).status).toBe(401);});
test('Google cannot bypass configured MFA',async()=>{const user=await customer({isTwoFactorEnabled:true});const result=await auth.loginWithGoogle(user);expect(result.requires2FA).toBe(true);expect(result.token).toBeUndefined();expect((await request('GET','/api/users/me',result.tempToken)).status).toBe(401);});
test('suspended Google user cannot receive a session',async()=>{const user=await customer({status:'REJECTED'});await expect(auth.loginWithGoogle(user)).rejects.toThrow();});
test('MFA challenge is single use under concurrent verification',async()=>{
    const email=require('../services/email.service');const user=await customer({isTwoFactorEnabled:true});const result=await auth.loginWithGoogle(user);
    const code=email.sendTwoFactorOtpEmail.mock.calls.at(-1)[1];const results=await Promise.allSettled([auth.verify2FA(result.tempToken,code),auth.verify2FA(result.tempToken,code)]);
    expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
});
test('five invalid OTP attempts lock the account challenge',async()=>{const user=await customer({isTwoFactorEnabled:true});const result=await auth.loginWithGoogle(user);const code=require('../services/email.service').sendTwoFactorOtpEmail.mock.calls.at(-1)[1];const invalid=code==='000000'?'111111':'000000';for(let i=0;i<5;i++)await expect(auth.verify2FA(result.tempToken,invalid)).rejects.toThrow();await expect(auth.verify2FA(result.tempToken,code)).rejects.toThrow('locked');});
test('customer cannot publish products or modify supplier/wallet settings',async()=>{const user=await customer();const token=tokens.sign(user, 'access', { mfaVerified: true });for(const [path,method] of [['/api/products/publish','POST'],['/api/admin/providers','POST'],[`/api/admin/wallets/${user._id}/add`,'POST']])expect((await request(method,path,token,{})).status).toBe(403);});
test('supervisor cannot reset an administrator password',async()=>{const supervisor=await helpers.createAdmin({role:'SUPERVISOR',permissions:['MANAGE_USERS']});const admin=await helpers.createAdmin();const response=await request('POST',`/api/admin/users/${admin._id}/reset-password`,tokens.sign(supervisor, 'access', { mfaVerified: true }),{password:'ReplacementPass@123'});expect(response.status).toBe(403);});
test('supervisor without permission cannot publish',async()=>{const supervisor=await helpers.createAdmin({role:'SUPERVISOR',permissions:[]});expect((await request('POST','/api/products/publish',tokens.sign(supervisor, 'access', { mfaVerified: true }),{})).status).toBe(403);});
test('stale administrator token cannot mutate',async()=>{const admin=await helpers.createAdmin();const token=jwt.sign({id:String(admin._id),purpose:'access',mfa:true,sv:String(admin.sessionVersion),auth_time:Math.floor(Date.now()/1000)-301},config.jwt.secret,{issuer:'ms-store',audience:'ms-store-api',expiresIn:'15m'});expect((await request('POST','/api/products/publish',token,{})).status).toBe(401);});
test('supplier response serialization and lean queries exclude credentials',async()=>{const provider=await Provider.create({name:'Security Supplier',slug:'security-supplier',baseUrl:'https://supplier.example',apiToken:'fixture-secret'});expect(provider.apiToken).toMatch(/^enc:v2:/);expect(provider.effectiveToken).toBe('fixture-secret');for(const result of [provider.toJSON(),provider.toObject(),await Provider.findById(provider._id).lean(),...(await Provider.find().lean())]){expect(result.apiToken).toBeUndefined();expect(result.apiKey).toBeUndefined();expect(result.effectiveToken).toBeUndefined();}});
test('destination changes cannot reuse stored credentials',async()=>{const provider=await Provider.create({name:'Bound Supplier',baseUrl:'https://supplier.example',apiToken:'fixture-secret'});provider.baseUrl='https://evil.example';await expect(provider.save()).rejects.toThrow();expect((await Provider.findById(provider._id)).baseUrl).toBe('https://supplier.example');});
test('concurrent distinct adjustments commit exact balance and ledger entries',async()=>{const user=await customer({walletBalance:100});const admin=await helpers.createAdmin();await Promise.all(Array.from({length:6},(_,i)=>adjust('ADD',user._id,10,'concurrency',admin._id,`concurrent-${i}`)));expect((await User.findById(user._id)).walletBalance).toBe(160);expect(await WalletTransaction.countDocuments({userId:user._id})).toBe(6);expect(await Event.countDocuments({action:'ADMIN_WALLET_ADJUSTMENT',outcome:'SUCCESS'})).toBe(6);});
test('duplicate concurrent wallet adjustment has a single financial effect',async()=>{const user=await customer({walletBalance:100});const admin=await helpers.createAdmin();await Promise.all([adjust('ADD',user._id,10,'same',admin._id,'same-key'),adjust('ADD',user._id,10,'same',admin._id,'same-key')]);expect((await User.findById(user._id)).walletBalance).toBe(110);expect(await WalletTransaction.countDocuments({userId:user._id})).toBe(1);});
test('reusing an idempotency key for different amount is rejected',async()=>{const user=await customer();const admin=await helpers.createAdmin();await adjust('ADD',user._id,10,'same',admin._id,'key');await expect(adjust('ADD',user._id,20,'same',admin._id,'key')).rejects.toThrow();});
test('audit failure rolls back administrative wallet adjustment',async()=>{const user=await customer();const admin=await helpers.createAdmin();const before=user.walletBalance;const spy=jest.spyOn(require('../shared/security/securityEvent'),'write').mockRejectedValueOnce(new Error('synthetic audit outage'));try{await expect(adjust('ADD',user._id,10,'audit',admin._id,'audit-outage')).rejects.toThrow();expect((await User.findById(user._id)).walletBalance).toBe(before);expect(await WalletTransaction.countDocuments({userId:user._id})).toBe(0);}finally{spy.mockRestore();}});
test('emergency mode blocks financial service, recovery and model alternate writes',async()=>{const user=await customer();const admin=await helpers.createAdmin();process.env.FINANCIAL_EMERGENCY_MODE='true';await expect(adjust('ADD',user._id,10,'blocked',admin._id,'blocked')).rejects.toMatchObject({code:'EMERGENCY_FREEZE'});await expect(User.updateOne({_id:user._id},{$inc:{walletBalance:1}})).rejects.toMatchObject({code:'EMERGENCY_FREEZE'});await expect(require('../modules/orders/orderFulfillment.service').pollProcessingOrders()).rejects.toMatchObject({code:'EMERGENCY_FREEZE'});expect((await request('POST',`/api/admin/wallets/${user._id}/add`,tokens.sign(admin, 'access', { mfaVerified: true }),{amount:10})).status).toBe(503);expect((await request('GET','/api/users/me',tokens.sign(user, 'access', { mfaVerified: true }))).status).toBe(200);});
test('generic order retry cannot place an unreconciled supplier order',async()=>{await expect(require('../modules/admin/admin.orders.service').retryOrder(new mongoose.Types.ObjectId(),new mongoose.Types.ObjectId())).rejects.toMatchObject({code:'RETRY_RECONCILIATION_REQUIRED'});});
test('trusted IP ignores spoofed forwarded header by default',async()=>{const user=await customer();const response=await request('GET','/api/users/me',tokens.sign(user, 'access', { mfaVerified: true }),undefined,{'X-Forwarded-For':'144.225.112.242'});expect(response.status).toBe(200);expect(app.get('trust proxy')).toBe(false);});
test('OAuth callback requires state before Passport and never issues URL tokens',async()=>{const oauth=require('../shared/security/oauthHandoff');const next=jest.fn();await oauth.validateState({query:{state:'forged'},headers:{}},{},next);expect(next.mock.calls[0][0].statusCode).toBe(401);});
const refundableOrder = async () => {
    const {customer:user,group}=await helpers.createCustomerWithGroup({walletBalance:90});
    const product=await helpers.createProduct();
    const order=await require('../modules/orders/order.model').Order.create({userId:user._id,productId:product._id,orderNumber:700000+Math.floor(Math.random()*100000),quantity:1,unitPrice:'10',totalPrice:'10',basePriceSnapshot:'10',markupPercentageSnapshot:0,finalPriceCharged:'10',groupIdSnapshot:group._id,walletDeducted:10,creditUsedAmount:0,chargedAmount:10,currency:'USD',status:'FAILED'});
    return {user,order};
};
test('concurrent refund execution credits only once',async()=>{
    const {user,order}=await refundableOrder();const {refundFailedOrder}=require('../modules/orders/orderFulfillment.service');
    await Promise.allSettled([refundFailedOrder(order),refundFailedOrder(order)]);
    expect((await User.findById(user._id)).walletBalance).toBe(100);
    expect(await WalletTransaction.countDocuments({userId:user._id,type:'REFUND'})).toBe(1);
    expect((await require('../modules/orders/order.model').Order.findById(order._id)).refunded).toBe(true);
});
test('refund ledger failure rolls back both wallet and refund marker',async()=>{
    const {user,order}=await refundableOrder();const spy=jest.spyOn(WalletTransaction,'create').mockRejectedValueOnce(new Error('synthetic ledger failure'));
    try{await expect(require('../modules/orders/orderFulfillment.service').refundFailedOrder(order)).rejects.toThrow();}finally{spy.mockRestore();}
    expect((await User.findById(user._id)).walletBalance).toBe(90);
    expect((await require('../modules/orders/order.model').Order.findById(order._id)).refunded).toBe(false);
});
test('deposit audit outage rolls back approval and credit, then retry commits once',async()=>{
    const user=await customer();const admin=await helpers.createAdmin();const {DepositRequest}=require('../modules/deposits/deposit.model');
    const deposit=await DepositRequest.create({userId:user._id,paymentMethodId:'fixture',requestedAmount:10,currency:'USD',exchangeRate:1,amountUsd:10,receiptImage:'/uploads/deposits/fixture.png'});
    const svc=require('../modules/deposits/deposit.service');const spy=jest.spyOn(require('../shared/security/securityEvent'),'write').mockRejectedValueOnce(new Error('synthetic audit failure'));
    try{await expect(svc.approveDeposit(deposit._id,admin._id)).rejects.toThrow();}finally{spy.mockRestore();}
    expect((await User.findById(user._id)).walletBalance).toBe(100);expect((await DepositRequest.findById(deposit._id)).status).toBe('PENDING');
    await svc.approveDeposit(deposit._id,admin._id);await expect(svc.approveDeposit(deposit._id,admin._id)).rejects.toThrow();
    expect((await User.findById(user._id)).walletBalance).toBe(110);expect(await WalletTransaction.countDocuments({userId:user._id})).toBe(1);
});
test('private receipts reject unauthenticated and cross-account access',async()=>{
    const owner=await customer();const stranger=await customer();await require('../modules/deposits/deposit.model').DepositRequest.create({userId:owner._id,paymentMethodId:'fixture',requestedAmount:10,currency:'USD',exchangeRate:1,amountUsd:10,receiptImage:'/uploads/deposits/fixture.png'});
    expect((await request('GET','/uploads/deposits/fixture.png')).status).toBe(401);
    expect((await request('GET','/uploads/deposits/fixture.png',tokens.sign(stranger, 'access', { mfaVerified: true }))).status).toBe(403);
});
test('privileged event actor and correlation are sourced from actual authentication',async()=>{
    const supervisor=await helpers.createAdmin({role:'SUPERVISOR',permissions:['MANAGE_PRODUCTS']});
    const response=await request('POST','/api/products/publish',tokens.sign(supervisor, 'access', { mfaVerified: true }),{});
    const event=await Event.findOne({action:'PRIVILEGED_REQUEST',outcome:'INTENT'});
    expect(event.actorRole).toBe('SUPERVISOR');expect(String(event.actorId)).toBe(String(supervisor._id));expect(event.correlationId).toBe(response.headers['x-request-id']);
});
test('administrator can terminate a target session with accurate audit attribution',async()=>{
    const user=await customer();const admin=await helpers.createAdmin();const token=tokens.sign(user, 'access', { mfaVerified: true });
    expect((await request('POST',`/api/admin/users/${user._id}/revoke-sessions`,tokens.sign(admin, 'access', { mfaVerified: true }),{})).status).toBe(200);
    expect((await request('GET','/api/users/me',token)).status).toBe(401);
    const event=await Event.findOne({action:'ADMIN_SESSIONS_REVOKED'});expect(String(event.actorId)).toBe(String(admin._id));expect(event.metadata.targetUserId).toBe(String(user._id));
});
test('OAuth MFA challenge issuance is recorded without OTP or temporary token',async()=>{
    const user=await customer({isTwoFactorEnabled:true});const result=await auth.loginWithGoogle(user);
    const event=await Event.findOne({action:'MFA_CHALLENGE',outcome:'ISSUED'});expect(event).toBeTruthy();expect(JSON.stringify(event)).not.toContain(result.tempToken);expect(event.metadata.twoFactorOtp).toBeUndefined();
});
test('legacy wallet history requires supervisor wallet permission',async()=>{
    const user=await customer();const supervisor=await helpers.createAdmin({role:'SUPERVISOR',permissions:[]});
    expect((await request('GET',`/api/wallet/users/${user._id}/transactions`,tokens.sign(supervisor, 'access', { mfaVerified: true }))).status).toBe(403);
});
test('private receipts cannot bypass authentication through static-path aliases',async()=>{
    const fs=require('node:fs');const path=require('node:path');const filename=`security-fixture-${require('node:crypto').randomUUID()}.png`;
    const file=path.join(__dirname,'../../uploads/deposits',filename);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'PRIVATE_TEST_FIXTURE');
    try{for(const suffix of [`/uploads//deposits/${filename}`,`/uploads/products/%2e%2e%2fdeposits/${filename}`,`/uploads/deposits/${filename}`]){const response=await request('GET',suffix);expect(response.status).toBeGreaterThanOrEqual(400);expect(JSON.stringify(response.body)).not.toContain('PRIVATE_TEST_FIXTURE');}}
    finally{fs.unlinkSync(file);}
});
test('supplier credential change is attributable without logging replacement material', async () => {

    const admin = await helpers.createAdmin({
        permissions: ['MANAGE_PROVIDER_CREDENTIALS']
    });

    const ordinaryAdmin = await helpers.createAdmin();

    const provider = await Provider.create({
        name: 'Credential Audit Supplier',
        baseUrl: 'https://supplier.example',
        apiToken: 'initial-fixture-secret'
    });

    const token = tokens.sign(admin, 'access', {
        mfaVerified: true
    });

    const payload = {
        apiToken: 'replacement-fixture-secret',
        expectedCredentialVersion: Number(
            provider.credentialVersion || 0
        )
    };

    const generic = await request(
        'PATCH',
        `/api/admin/providers/${provider._id}`,
        token,
        { apiToken: payload.apiToken }
    );

    expect(generic.status).toBeGreaterThanOrEqual(400);

    const denied = await request(
        'POST',
        `/api/admin/providers/${provider._id}/credentials`,
        tokens.sign(ordinaryAdmin, 'access', {
            mfaVerified: true
        }),
        payload
    );

    expect(denied.status).toBe(403);

    const response = await request(
        'POST',
        `/api/admin/providers/${provider._id}/credentials`,
        token,
        payload
    );

    expect(response.status).toBe(200);

    expect(JSON.stringify(response.body))
        .not.toContain('replacement-fixture-secret');

    const event = await Event.findOne({
        action: 'SUPPLIER_CREDENTIAL_CHANGE',
        outcome: 'INTENT',
        actorId: admin._id
    });

    expect(event).toBeTruthy();
    expect(String(event.actorId)).toBe(String(admin._id));
    expect(event.actorRole).toBe('ADMIN');

    expect(JSON.stringify(event))
        .not.toContain('replacement-fixture-secret');

    const conflict = await request(
        'POST',
        `/api/admin/providers/${provider._id}/credentials`,
        token,
        payload
    );

    expect(conflict.status).toBe(409);
});

// ── Claude additions: step-up signal and webhook destination policy ──────────
test('stale admin gets a machine-readable REAUTH_REQUIRED signal', async () => {
    const admin = await helpers.createAdmin();
    const stale = jwt.sign({ id: String(admin._id), purpose: 'access', mfa: true, sv: String(admin.sessionVersion), auth_time: Math.floor(Date.now() / 1000) - 301 }, config.jwt.secret, { issuer: 'ms-store', audience: 'ms-store-api', expiresIn: '15m' });
    const response = await request('POST', '/api/products/publish', stale, {});
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('REAUTH_REQUIRED');
});
test.each(['http://example.com/hook', 'https://127.0.0.1/hook', 'https://internal.local/hook'])
('customer API settings reject unsafe webhook %s', async (webhookUrl) => {
    const user = await customer({ isApiEnabled: true });
    const response = await request('PATCH', '/api/me/api-settings', tokens.sign(user, 'access', { mfaVerified: true }), { webhookUrl });
    expect(response.status).toBe(400);
});
test('customer API settings accept a public https webhook', async () => {
    const user = await customer({ isApiEnabled: true });
    const response = await request('PATCH', '/api/me/api-settings', tokens.sign(user, 'access', { mfaVerified: true }), { webhookUrl: 'https://hooks.example.com/notify' });
    expect(response.status).toBe(200);
});

// ── P1-01: SET must respect the same lower bound as DEDUCT ──────────────────
test('SET cannot drive a balance below the allowed credit limit', async () => {
    const user = await customer({ creditLimit: 50, walletBalance: 0 });
    const admin = await helpers.createAdmin();
    await expect(adjust('SET', user._id, -80, 'floor test', admin._id, 'set-floor-1')).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    const after = await User.findById(user._id);
    expect(Number(after.walletBalance || 0)).toBe(0);
    expect(Number(after.creditUsed || 0)).toBe(0);
});
test('SET accepts exactly the credit-limit floor and tracks creditUsed', async () => {
    const user = await customer({ creditLimit: 50 });
    const admin = await helpers.createAdmin();
    const result = await adjust('SET', user._id, -50, 'floor boundary', admin._id, 'set-floor-2');
    expect(result.transaction.balanceAfter).toBe(-50);
    const after = await User.findById(user._id);
    expect(Number(after.walletBalance)).toBe(-50);
    expect(Number(after.creditUsed)).toBe(50);
});
test('SET above the floor reduces creditUsed to zero', async () => {
    const user = await customer({ creditLimit: 50 });
    const admin = await helpers.createAdmin();
    await adjust('SET', user._id, -50, 'in debt', admin._id, 'set-floor-3');
    await adjust('SET', user._id, 25, 'recovered', admin._id, 'set-floor-4');
    const after = await User.findById(user._id);
    expect(Number(after.walletBalance)).toBe(25);
    expect(Number(after.creditUsed)).toBe(0);
});
test('DEDUCT boundary is unchanged after the SET fix', async () => {
    const user = await customer({ creditLimit: 30, walletBalance: 10 });
    const admin = await helpers.createAdmin();
    await expect(adjust('DEDUCT', user._id, 40.01, 'over floor', admin._id, 'deduct-floor-1')).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    const result = await adjust('DEDUCT', user._id, 40, 'at floor', admin._id, 'deduct-floor-2');
    expect(result.transaction.balanceAfter).toBe(-30);
});

test.each([NaN, Infinity, -Infinity, null, '', '10', {}, 1000000.01])('wallet refuses invalid SET amount %p without financial effects', async amount => {
    const user = await customer(); const admin = await helpers.createAdmin();
    await expect(adjust('SET', user._id, amount, 'invalid', admin._id, 'invalid-amount')).rejects.toMatchObject({ code: 'INVALID_ADJUSTMENT_AMOUNT' });
    expect((await User.findById(user._id)).walletBalance).toBe(100);
    expect(await WalletTransaction.countDocuments()).toBe(0);
});
test('wallet validates modes and rounds once before recording the ledger', async () => {
    const user = await customer({ walletBalance: 0 }); const admin = await helpers.createAdmin();
    await expect(adjust('UNKNOWN', user._id, 10, '', admin._id, 'bad-mode')).rejects.toMatchObject({ code: 'INVALID_ADJUSTMENT_MODE' });
    await adjust('ADD', user._id, 1.005, '', admin._id, 'rounded');
    expect((await User.findById(user._id)).walletBalance).toBe(1.01);
    expect((await WalletTransaction.findOne()).amount).toBe(1.01);
});
test('concurrent SET and DEDUCT cannot cross the credit floor or corrupt creditUsed', async () => {
    const user = await customer({ walletBalance: 0, creditLimit: 50 }); const admin = await helpers.createAdmin();
    const result = await Promise.allSettled([
        adjust('SET', user._id, -50, '', admin._id, 'concurrent-set'),
        adjust('DEDUCT', user._id, 40, '', admin._id, 'concurrent-deduct'),
    ]);
    const after = await User.findById(user._id);
    expect(after.walletBalance).toBe(-50); expect(after.creditUsed).toBe(50);
    expect(result.some(entry => entry.status === 'fulfilled')).toBe(true);
    const ledger = await WalletTransaction.find({ userId: user._id });
    expect(ledger.reduce((total, entry) => total + (entry.type === 'CREDIT' ? entry.amount : -entry.amount), 0)).toBe(-50);
});
test('supervisors cannot mutate administrator wallets through HTTP or direct service calls', async () => {
    const supervisor = await helpers.createAdmin({ role: 'SUPERVISOR', permissions: ['MANAGE_WALLET'] });
    const target = await helpers.createAdmin();
    const response = await request('POST', `/api/admin/wallets/${target._id}/add`, tokens.sign(supervisor, 'access', { mfaVerified: true }), { amount: 10, description: 'boundary' }, { 'Idempotency-Key': 'supervisor-admin-wallet' });
    expect(response.status).toBe(403);
    await expect(adjust('SET', target._id, 10, '', supervisor._id, 'direct-target')).rejects.toMatchObject({ statusCode: 403 });
    expect((await User.findById(target._id)).walletBalance).toBe(target.walletBalance);
});
test('wallet operation status is actor scoped and requires recent authentication', async () => {
    const user = await customer(); const admin = await helpers.createAdmin(); const other = await helpers.createAdmin();
    await adjust('ADD', user._id, 10, '', admin._id, 'operation-status');
    expect((await request('GET', '/api/admin/wallet-operations/operation-status', tokens.sign(admin, 'access', { mfaVerified: true }))).body.data.status).toBe('COMMITTED');
    expect((await request('GET', '/api/admin/wallet-operations/operation-status', tokens.sign(other, 'access', { mfaVerified: true }))).body.data.status).toBe('UNKNOWN');
    const stale = jwt.sign({ id: String(admin._id), purpose: 'access', mfa: true, sv: String(admin.sessionVersion), auth_time: Math.floor(Date.now()/1000)-301 }, config.jwt.secret, { issuer: 'ms-store', audience: 'ms-store-api', expiresIn: '15m' });
    expect((await request('GET', '/api/admin/wallet-operations/operation-status', stale)).body.code).toBe('REAUTH_REQUIRED');
});

test.each(['/api/admin/audit', '/api/audit/actor/507f1f77bcf86cd799439011'])('sensitive GET %s requires recent authentication', async path => {
    const admin = await helpers.createAdmin();
    const stale = jwt.sign({ id: String(admin._id), purpose: 'access', mfa: true, sv: String(admin.sessionVersion), auth_time: Math.floor(Date.now()/1000)-301 }, config.jwt.secret, { issuer: 'ms-store', audience: 'ms-store-api', expiresIn: '15m' });
    expect((await request('GET', path, stale)).body.code).toBe('REAUTH_REQUIRED');
});
test('direct user services enforce supervisor target and privilege boundaries', async () => {
    const supervisor = await helpers.createAdmin({ role: 'SUPERVISOR', permissions: ['MANAGE_USERS'] });
    const admin = await helpers.createAdmin(); const user = await customer();
    const svc = require('../modules/admin/admin.users.service');
    await expect(svc.resetUserPassword(admin._id, 'ReplacementPass@123', supervisor._id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.updateUserRole(user._id, 'ADMIN', supervisor._id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.updateUserCreditLimit(user._id, 1000, supervisor._id)).rejects.toMatchObject({ statusCode: 403 });
    expect((await User.findById(user._id)).role).toBe('CUSTOMER');
});
test('password login for an MFA user issues only a pending challenge over HTTP', async () => {
    const user = await customer({ isTwoFactorEnabled: true });
    const response = await request('POST', '/api/auth/login', null, { email: user.email, password: 'HashedPass@1' });
    expect(response.status).toBe(200); expect(response.body.data.requires2FA).toBe(true);
    expect(response.body.data.token).toBeUndefined();
    expect((await request('GET', '/api/users/me', response.body.data.tempToken)).status).toBe(401);
});
test('PDF receipts remain private sandboxed downloads with explicit content headers', async () => {
    const user = await customer(); const name = `review-${require('node:crypto').randomUUID()}.pdf`;
    const file = require('node:path').join(__dirname, '../../uploads/deposits', name);
    require('node:fs').writeFileSync(file, '%PDF-1.4\n% isolated fixture\n%%EOF');
    try {
        await require('../modules/deposits/deposit.model').DepositRequest.create({ userId: user._id, paymentMethodId: 'fixture', requestedAmount: 10, currency: 'USD', exchangeRate: 1, amountUsd: 10, receiptImage: `/uploads/deposits/${name}` });
        const response = await request('GET', `/uploads/deposits/${name}`, tokens.sign(user, 'access', { mfaVerified: true }));
        expect(response.status).toBe(200); expect(response.headers['content-type']).toMatch(/^application\/pdf/);
        expect(response.headers['content-disposition']).toBe('attachment'); expect(response.headers['x-content-type-options']).toBe('nosniff');
        expect(response.headers['content-security-policy']).toContain('sandbox'); expect(response.headers['cache-control']).toContain('no-store');
    } finally { require('node:fs').unlinkSync(file); }
});

test('terminal wallet rejection is durable actor-scoped and never executes on a later retry', async () => {
    const user = await customer({ walletBalance: 0 }); const admin = await helpers.createAdmin(); const other = await helpers.createAdmin();
    const key = 'durable-rejected-deduction';
    await expect(adjust('DEDUCT', user._id, 10, 'rejection fixture', admin._id, key)).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    const status = await request('GET', `/api/admin/wallet-operations/${key}`, tokens.sign(admin, 'access', { mfaVerified: true }));
    expect(status.body.data).toEqual({ status: 'REJECTED', rejectionCode: 'INSUFFICIENT_BALANCE', reconciliationRequired: false });
    const list = await request('GET', '/api/admin/wallet-operations', tokens.sign(admin, 'access', { mfaVerified: true }));
    expect(list.body.data.find(entry => entry.key === key)).toMatchObject({ status: 'REJECTED', reconciliationRequired: false });
    expect((await request('GET', `/api/admin/wallet-operations/${key}`, tokens.sign(other, 'access', { mfaVerified: true }))).body.data.status).toBe('UNKNOWN');
    expect((await request('GET', '/api/admin/wallet-operations', tokens.sign(other, 'access', { mfaVerified: true }))).body.data).toEqual([]);
    expect(await WalletTransaction.countDocuments()).toBe(0); expect(await Adjustment.countDocuments()).toBe(0);
    await adjust('ADD', user._id, 20, 'separate funding', admin._id, 'fund-after-rejection');
    await expect(adjust('DEDUCT', user._id, 10, 'rejection fixture', admin._id, key)).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    expect((await User.findById(user._id)).walletBalance).toBe(20);
    await adjust('DEDUCT', user._id, 10, 'rejection fixture', admin._id, 'new-authorized-deduction');
    expect((await User.findById(user._id)).walletBalance).toBe(10);
    expect(await Event.countDocuments({ action: 'ADMIN_WALLET_ADJUSTMENT', outcome: 'REJECTED', 'metadata.operationKey': key })).toBe(1);
});

test('concurrent rejected wallet retries create one terminal rejection and no financial effect', async () => {
    const user = await customer({ walletBalance: 0 }); const admin = await helpers.createAdmin();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => adjust('SET', user._id, -1, 'concurrent rejected request', admin._id, 'one-rejection')));
    expect(results.every(result => result.status === 'rejected' && result.reason.code === 'INSUFFICIENT_BALANCE')).toBe(true);
    expect((await Intent.findOne({ actor: admin._id, key: 'one-rejection' })).state).toBe('REJECTED');
    expect(await Event.countDocuments({ action: 'ADMIN_WALLET_ADJUSTMENT', outcome: 'REJECTED' })).toBe(1);
    expect(await Adjustment.countDocuments()).toBe(0); expect(await WalletTransaction.countDocuments()).toBe(0);
    expect((await User.findById(user._id)).walletBalance).toBe(0);
});

test('a failed rejection journal leaves UNKNOWN and freezes execution until explicit recovery', async () => {
    const user = await customer({ walletBalance: 0 }); const admin = await helpers.createAdmin();
    const spy = jest.spyOn(Event, 'create').mockRejectedValueOnce(new Error('synthetic rejection audit outage'));
    try {
        await expect(adjust('DEDUCT', user._id, 10, 'audit outage', admin._id, 'rejection-audit-failure')).rejects.toThrow('synthetic rejection audit outage');
    } finally { spy.mockRestore(); }
    expect(require('../shared/security/emergency').isFrozen()).toBe(true);
    expect((await Intent.findOne({ actor: admin._id, key: 'rejection-audit-failure' })).state).toBe('UNKNOWN');
    expect(await Event.countDocuments({ action: 'ADMIN_WALLET_ADJUSTMENT' })).toBe(0);
    expect(await WalletTransaction.countDocuments()).toBe(0); expect((await User.findById(user._id)).walletBalance).toBe(0);
    await expect(adjust('ADD', user._id, 10, '', admin._id, 'no-automatic-thaw')).rejects.toMatchObject({ code: 'EMERGENCY_FREEZE' });
    // Explicit operator-equivalent reset applies only to this disposable worker.
    process.env.FINANCIAL_EMERGENCY_MODE = 'false';
    await expect(adjust('DEDUCT', user._id, 10, 'audit outage', admin._id, 'rejection-audit-failure')).rejects.toMatchObject({ code: 'INSUFFICIENT_BALANCE' });
    expect((await Intent.findOne({ actor: admin._id, key: 'rejection-audit-failure' })).state).toBe('REJECTED');
});

// Exercise both persisted path formats through the actual private static route.
test.each(['deposits', 'targets'].flatMap(kind => ['', '/'].map(prefix => [kind, prefix])))
('private %s evidence with prefix "%s" is readable only by its owner and authorized staff', async (kind, prefix) => {
    const fs = require('node:fs'); const path = require('node:path');
    const owner = await customer(); const stranger = await customer(); const admin = await helpers.createAdmin();
    const permission = kind === 'deposits' ? 'MANAGE_DEPOSITS' : 'MANAGE_TARGETS';
    const supervisor = await helpers.createAdmin({ role: 'SUPERVISOR', permissions: [permission] });
    const denied = await helpers.createAdmin({ role: 'SUPERVISOR', permissions: [] });
    const name = `regression-${require('node:crypto').randomUUID()}.png`;
    const file = path.join(__dirname, '../../uploads', kind, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII=', 'base64'));
    try {
        const asset = `${prefix}uploads/${kind}/${name}`;
        if (kind === 'deposits') await require('../modules/deposits/deposit.model').DepositRequest.create({ userId: owner._id, paymentMethodId: 'fixture', requestedAmount: 10, currency: 'USD', exchangeRate: 1, amountUsd: 10, receiptImage: asset });
        else await require('../modules/targets/target.model').TargetOrder.create({ userId: owner._id, coinAmount: 1, appId: new mongoose.Types.ObjectId(), appNameSnapshot: 'fixture', senderId: 'fixture', paymentMethod: 'fixture', transferNumber: name, screenshotProof: asset, totalPrice: 1, unitPriceSnapshot: 1 });
        const url = `/uploads/${kind}/${name}`;
        expect((await request('GET', url)).status).toBe(401);
        for (const user of [owner, admin, supervisor]) {
            const result = await request('GET', url, tokens.sign(user, 'access', { mfaVerified: true }));
            expect(result.status).toBe(200); expect(result.headers['cache-control']).toContain('no-store');
        }
        for (const user of [stranger, denied]) expect((await request('GET', url, tokens.sign(user, 'access', { mfaVerified: true }))).status).toBe(403);
    } finally { fs.unlinkSync(file); }
});


test.each([
    '/api/admin/providers',
    '/api/providers',
    '/api/admin/wallets'
])('routine GET %s requires authorized session and hides credentials', async path => {

    const admin = await helpers.createAdmin();

    await Provider.create({
        name: 'Routine Read Supplier',
        baseUrl: 'https://supplier.example',
        apiToken: 'routine-read-private-fixture'
    });

    const validSession = jwt.sign({
        id: String(admin._id),
        purpose: 'access',
        mfa: true,
        sv: String(admin.sessionVersion),
        auth_time: Math.floor(Date.now() / 1000) - 301
    }, config.jwt.secret, {
        issuer: 'ms-store',
        audience: 'ms-store-api',
        expiresIn: '15m'
    });

    expect((await request('GET', path)).status)
        .toBe(401);

    const user = await customer();

    const forbidden = await request(
        'GET',
        path,
        tokens.sign(user, 'access', {
            mfaVerified: true
        })
    );

    expect(forbidden.status).toBe(403);

    const result = await request(
        'GET',
        path,
        validSession
    );

    expect(result.status).toBe(200);

    expect(JSON.stringify(result.body))
        .not.toContain('routine-read-private-fixture');
});

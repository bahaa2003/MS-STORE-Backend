'use strict';
require('../src/tests/securityNetworkGuard');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const guard = path.resolve(__dirname, '../src/tests/securityNetworkGuard.js');
(async () => {
    for (const attempt of [
        () => require('node:https').get('https://supplier.invalid'),
        () => require('node:net').connect({ host: '192.0.2.1', port: 443 }),
        () => new (require('node:net').Socket)().connect({ host: '192.0.2.1', port: 443 }),
        () => require('node:tls').connect({ host: '192.0.2.1', port: 443 }),
    ]) assert.throws(attempt, /TEST_EXTERNAL_NETWORK_DENIED/);
    await assert.rejects(fetch('https://supplier.invalid'), /TEST_EXTERNAL_NETWORK_DENIED/);
    execFileSync(process.execPath, ['--require', guard, '-e', "require('node:assert/strict').throws(()=>require('node:net').connect({host:'192.0.2.1',port:443}),/TEST_EXTERNAL_NETWORK_DENIED/)"], { stdio: 'pipe' });
    console.log('PASS: HTTP, direct sockets, TLS, fetch and Node subprocess rejected before connection. OS/native-process isolation UNVERIFIED.');
})().catch(error => { console.error(error); process.exitCode = 1; });

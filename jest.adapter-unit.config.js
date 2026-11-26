'use strict';
module.exports = { testEnvironment: 'node', testMatch: ['**/src/tests/adapters.test.js','**/src/tests/brandOneCard.adapter.test.js','**/src/tests/canonicalB2BAdapter.test.js','**/src/tests/coinRecharge.adapter.test.js'], setupFiles: ['./src/tests/securityNetworkGuard.js', './src/tests/securityUnitEnv.js'], clearMocks: true, testTimeout: 10000 };

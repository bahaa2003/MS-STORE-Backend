'use strict';

/**
 * globalSetup.js — runs ONCE before all test suites in a separate process.
 *
 * Spins up an in-memory MongoDB replica set (required for multi-document
 * transactions). The URI is written to an env var so individual test files
 * can connect with mongoose.
 */

const { MongoMemoryReplSet } = require('mongodb-memory-server');

module.exports = async () => {
    // one-node replica set is enough for transactions
    const replSet = await MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger' },
    });

    await replSet.waitUntilRunning();

    const uri = replSet.getUri();

    // Store on process.env so Jest workers inherit it
    process.env.MONGO_TEST_URI = uri;
    process.env.JWT_SECRET = require('node:crypto').randomBytes(64).toString('hex');
    process.env.PROVIDER_CREDENTIAL_KEY_ID = 'test';
    process.env.PROVIDER_CREDENTIAL_KEYS = JSON.stringify({ test: require('node:crypto').randomBytes(32).toString('hex') });
    process.env.FINANCIAL_EMERGENCY_MODE = 'false';
    process.env.SAFE_LOCAL_PRODUCTION_MODE = 'true';
    process.env.SUPPLIER_TRUSTED_ORIGINS = 'https://alkasr.example.com,https://api.brand-one-card.com,https://api.digiteech.me,https://api.digiteech.test,https://api.example.com,https://cdn.example.com,https://coin-test.invalid,https://example.com,https://img.example,https://mock.example.com,https://royal.example.com,https://supplier.example,https://torosfon.example.com,https://upstream.example,https://www.youtube.com,https://x.com,https://y.com';
    process.env.JWT_EXPIRES_IN = '1h';
    process.env.BCRYPT_ROUNDS = '1'; // fast hashing in tests
    process.env.MONGO_URI = uri;     // config.js reads this

    // Attach to global so globalTeardown can stop it
    global.__MONGOD__ = replSet;
};

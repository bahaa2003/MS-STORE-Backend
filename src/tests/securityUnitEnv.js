'use strict';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/unused_unit_database';
process.env.JWT_SECRET = require('node:crypto').randomBytes(64).toString('hex');
process.env.PROVIDER_CREDENTIAL_KEY_ID = 'test';
process.env.PROVIDER_CREDENTIAL_KEYS = JSON.stringify({ test: require('node:crypto').randomBytes(32).toString('hex') });
process.env.FINANCIAL_EMERGENCY_MODE = 'false';
process.env.SAFE_LOCAL_PRODUCTION_MODE = 'true';
process.env.SUPPLIER_TRUSTED_ORIGINS = 'https://supplier.example';

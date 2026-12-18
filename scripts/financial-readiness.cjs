#!/usr/bin/env node
'use strict';
/**
 * READ-ONLY financial readiness audit (currency conversion + admin balance adjustment).
 * Changes nothing, except `--create-indexes`, which only builds the two unique journal
 * indexes already declared in src/shared/security/currencyConversionJournal.js.
 * It never lifts the emergency freeze and never sets any env flag: those stay operator decisions.
 *
 * Usage (on the server, in the backend folder, with the production env loaded):
 *   NODE_ENV=production node scripts/financial-readiness.cjs [--create-indexes]
 */
const fs = require('node:fs');
const path = require('node:path');
try { require('dotenv').config(); } catch (_) { /* dotenv optional */ }
const mongoose = require('mongoose');

const results = [];
const add = (ok, name, detail, fix) => { results.push({ ok, name, detail, fix }); };
const env = process.env;

// --- environment ---
add(env.NODE_ENV === 'production', 'NODE_ENV=production', `NODE_ENV=${env.NODE_ENV}`, 'Run the service with NODE_ENV=production (conversion is refused otherwise).');
add(env.CURRENCY_CONVERSION_ENABLED === 'true', 'CURRENCY_CONVERSION_ENABLED=true', `value=${env.CURRENCY_CONVERSION_ENABLED}`,
  'Add CURRENCY_CONVERSION_ENABLED=true to the backend .env ONLY after the other checks pass, then restart.');

const file = env.FINANCIAL_EMERGENCY_FILE;
let freezeReason = [];
if (env.FINANCIAL_EMERGENCY_MODE !== 'false') freezeReason.push(`FINANCIAL_EMERGENCY_MODE=${env.FINANCIAL_EMERGENCY_MODE} (must be exactly "false" to thaw)`);
if (!file) freezeReason.push('FINANCIAL_EMERGENCY_FILE is not set (production stays frozen)');
else if (!path.isAbsolute(file)) freezeReason.push('FINANCIAL_EMERGENCY_FILE is not an absolute path');
else {
  try { fs.accessSync(path.dirname(file), fs.constants.R_OK | fs.constants.W_OK); } catch { freezeReason.push('marker directory missing or not read/write'); }
  if (fs.existsSync(file)) freezeReason.push(`marker file exists: ${file} (${fs.readFileSync(file, 'utf8').slice(0, 200)})`);
}
add(freezeReason.length === 0, 'Emergency freeze is lifted', freezeReason.join('; ') || 'not frozen',
  'Per the runbook: lift the freeze ONLY after the recovery gates are met: FINANCIAL_EMERGENCY_MODE=false, absolute FINANCIAL_EMERGENCY_FILE in an existing writable dir, and delete the marker file.');
add(Boolean(env.MONGO_URI), 'MONGO_URI set', env.MONGO_URI ? 'set' : 'missing', 'Set MONGO_URI.');

(async () => {
  if (env.MONGO_URI) {
    try {
      await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 8000 });
      const db = mongoose.connection.db;
      const hello = await db.admin().command({ hello: 1 });
      add(Boolean(hello.setName), 'MongoDB is a replica set (transactions)', hello.setName ? `set=${hello.setName}` : 'standalone server',
        'Transactions need a replica set: run mongod with --replSet rs0, rs.initiate(), and use ?replicaSet=rs0 in MONGO_URI (Atlas already is one).');

      const colName = (require('../src/shared/security/currencyConversionJournal').Journal || {}).collection?.name || 'currencyconversionjournals';
      const exists = (await db.listCollections({ name: colName }).toArray()).length > 0;
      let idx = exists ? await db.collection(colName).indexes() : [];
      const ok = (n, k) => idx.some(i => i.name === n && i.unique === true && !i.sparse && !i.partialFilterExpression && Object.keys(i.key).length === 2 && i.key.accountId === 1 && i.key[k] === 1);
      let seqOk = ok('conversion_account_sequence_unique', 'sequence'), opOk = ok('conversion_account_operation_unique', 'operationId');
      if (!(seqOk && opOk) && process.argv.includes('--create-indexes')) {
        await require('../src/shared/security/currencyConversionJournal').Journal.createIndexes();
        idx = await db.collection(colName).indexes();
        seqOk = ok('conversion_account_sequence_unique', 'sequence'); opOk = ok('conversion_account_operation_unique', 'operationId');
      }
      add(seqOk && opOk, `Journal indexes on "${colName}"`, `sequence=${seqOk} operationId=${opOk} (collection exists=${exists})`,
        'Re-run with --create-indexes (creates only the two unique indexes the code declares).');

      const users = db.collection('users');
      const admins = await users.find({ role: { $in: ['ADMIN', 'SUPERVISOR'] }, deletedAt: null }, { projection: { email: 1, role: 1, isTwoFactorEnabled: 1 } }).toArray();
      const mask = e => String(e || '').replace(/^(.{2}).*(@.*)$/, '$1***$2');
      const no2fa = admins.filter(a => !a.isTwoFactorEnabled);
      add(admins.length > 0 && no2fa.length < admins.length, 'At least one admin has 2FA enabled',
        `admins=${admins.length}; without 2FA: ${no2fa.map(a => mask(a.email)).join(', ') || 'none'}`,
        'Log in as the admin, enable 2FA in security settings, then log in again with the 2FA code (the session must have mfa=true and be < 5 min old).');

      const bad = await users.countDocuments({ role: 'USER', deletedAt: null, $or: [
        { walletBalance: { $not: { $type: 'number' } } }, { creditLimit: { $not: { $type: 'number' } } }, { creditUsed: { $not: { $type: 'number' } } },
        { currency: { $not: { $regex: '^[A-Z]{3}$' } } } ] });
      add(bad === 0, 'User accounts have valid conversion evidence', `${bad} account(s) with missing/non-numeric walletBalance, creditLimit, creditUsed or currency`,
        'Reconcile these accounts first (scripts/reconciliation, or set the missing fields to their true values). Conversion refuses them with CONVERSION_EVIDENCE_INVALID by design.');
    } catch (e) { add(false, 'MongoDB reachable/audit', e.message, 'Fix connectivity/credentials.'); }
    finally { await mongoose.disconnect().catch(() => {}); }
  }
  let failed = 0;
  for (const r of results) { console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`); if (!r.ok) { failed++; console.log(`      FIX: ${r.fix}`); } }
  console.log(`\n${failed ? `NOT READY: ${failed} check(s) failing` : 'READY: all checks pass'}`);
  process.exit(failed ? 1 : 0);
})();

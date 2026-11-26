'use strict';
const { AppError } = require('../errors/AppError');
const fs = require('node:fs');
const path = require('node:path');
const fileFrozen = () => {
    const file = process.env.FINANCIAL_EMERGENCY_FILE;
    if (!file) return process.env.NODE_ENV === 'production';
    if (!path.isAbsolute(file)) return true;
    try {
        if (!fs.statSync(path.dirname(file)).isDirectory()) return true;
        fs.accessSync(path.dirname(file), fs.constants.R_OK | fs.constants.W_OK);
    } catch { return true; }
    try {
        fs.statSync(file);
        return true;
    } catch (error) { return error.code !== 'ENOENT'; }
};
// Read on every operation. Invalid values fail closed; production starts frozen.
const isFrozen = () => fileFrozen() || (process.env.FINANCIAL_EMERGENCY_MODE !== 'false'
    && (process.env.NODE_ENV === 'production' || process.env.FINANCIAL_EMERGENCY_MODE !== undefined));
const assertExecutionAllowed = () => {
    if (isFrozen()) throw new AppError('Financial and supplier execution is suspended.', 503, 'EMERGENCY_FREEZE');
};
// The marker is append-only from the application's perspective. Only an
// operator may remove it after reconciliation; restarting a worker never thaws it.
const activate = (reason = 'AUDIT_PERSISTENCE_FAILURE') => {
    process.env.FINANCIAL_EMERGENCY_MODE = 'true';
    const file = process.env.FINANCIAL_EMERGENCY_FILE;
    if (!file || !path.isAbsolute(file)) return false;
    let descriptor;
    try {
        descriptor = fs.openSync(file, 'wx', 0o600);
        fs.writeSync(descriptor, JSON.stringify({ reason, at: new Date().toISOString(), pid: process.pid }));
        fs.fsyncSync(descriptor);
        return true;
    } catch (error) {
        if (error.code === 'EEXIST') return true;
        console.error('[SECURITY] Shared freeze marker unavailable; local worker frozen.');
        return false;
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
};
module.exports = { isFrozen, assertExecutionAllowed, activate };

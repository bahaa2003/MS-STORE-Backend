'use strict';

const crypto = require('crypto');

const PREFIX_V2 = 'enc:v2';
const PREFIX_V3 = 'enc:v3';

const keyring = () => {
    const id = process.env.PROVIDER_CREDENTIAL_KEY_ID;
    let keys;
    try { keys = JSON.parse(process.env.PROVIDER_CREDENTIAL_KEYS || '{}'); } catch { throw new Error('Invalid supplier keyring.'); }
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id) || !keys[id]) throw new Error('Independent supplier keyring required.');
    for (const value of Object.values(keys)) {
        if (!/^[a-fA-F0-9]{64}$/.test(value) || new Set(value).size < 12 || value === process.env.JWT_SECRET) throw new Error('Invalid independent credential key.');
    }
    return { id, keys };
};
const binding = (destination, context = {}) => JSON.stringify({
    origin: new URL(destination).origin,
    providerId: context.providerId ? String(context.providerId) : null,
    field: context.field || null,
});
const legacyBinding = (destination) => new URL(destination).origin;

const isEncrypted = (value) => (
    typeof value === 'string'
    && value.startsWith('enc:')
);

// v2 remains the write format until a separately approved rollout proves that
// every deployed/rollback application can read v3. Keeping the established
// envelope is mandatory for zero-downtime compatibility with 2facd7a.
const encryptCredential = (value, destination, _context) => {
    if (value === undefined || value === null || value === '') return value;
    const plain = String(value);
    if (isEncrypted(plain)) throw new Error('Encrypted credential input is prohibited; submit replacement credentials.');
    const { id, keys } = keyring();
    const aad = legacyBinding(destination);

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keys[id], 'hex'), iv);
    cipher.setAAD(Buffer.from(aad));
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return [
        PREFIX_V2,
        id,
        Buffer.from(aad).toString('base64url'),
        iv.toString('base64url'),
        tag.toString('base64url'),
        encrypted.toString('base64url'),
    ].join(':');
};

const decryptCredential = (value, destination, context) => {
    if (value === undefined || value === null || value === '') return value;
    const raw = String(value);
    if (!raw.startsWith('enc:')) throw new Error('Legacy supplier credentials require controlled replacement.');
    if (!raw.startsWith(`${PREFIX_V2}:`) && !raw.startsWith(`${PREFIX_V3}:`)) throw new Error('Unsupported supplier credential envelope version.');

    const parts = raw.split(':');
    if (parts.length !== 7) throw new Error('Invalid supplier credential envelope.');
    const [, , id, encodedOrigin, ivB64, tagB64, encryptedB64] = parts;
    const { keys } = keyring();
    const isV3 = raw.startsWith(`${PREFIX_V3}:`);
    const expectedBinding = isV3 ? binding(destination, context) : legacyBinding(destination);
    if (!keys[id] || Buffer.from(encodedOrigin, 'base64url').toString() !== expectedBinding) throw new Error('Supplier credential destination binding failed.');
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        Buffer.from(keys[id], 'hex'),
        Buffer.from(ivB64, 'base64url')
    );
    decipher.setAAD(Buffer.from(expectedBinding));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    return Buffer.concat([
        decipher.update(Buffer.from(encryptedB64, 'base64url')),
        decipher.final(),
    ]).toString('utf8');
};

const redactSecret = (value) => {
    if (!value) return null;
    return '[REDACTED]';
};

module.exports = {
    keyring,
    encryptCredential,
    decryptCredential,
    isEncrypted,
    redactSecret,
};

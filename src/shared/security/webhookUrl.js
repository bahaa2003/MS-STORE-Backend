'use strict';
const net = require('node:net');
const { publicAddress } = require('./supplierHttp');

/**
 * Customer webhook URLs (reseller API settings).
 *
 * There is no webhook dispatcher in this codebase today. This policy exists so
 * that any future sender starts from a safe value instead of an
 * attacker-controlled internal address, and that a sender MUST still route the
 * actual request through `supplierHttp` (connect-time DNS revalidation).
 *
 * Rules: HTTPS only, no credentials in the URL, no hash, port 443 only,
 * no IP literals that are not globally routable, no loopback/.local names.
 */
const isPublicHostname = (hostname) => {
    if (!hostname) return false;
    if (net.isIP(hostname)) return publicAddress(hostname);
    const lower = hostname.toLowerCase();
    if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal')) return false;
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(lower);
};

const parseWebhookUrl = (raw) => {
    let url;
    try { url = new URL(String(raw).trim()); } catch { throw new Error('webhookUrl must be a valid URL'); }
    if (url.protocol !== 'https:') throw new Error('webhookUrl must use https://');
    if (url.username || url.password) throw new Error('webhookUrl must not contain credentials');
    if (url.hash) throw new Error('webhookUrl must not contain a fragment');
    if (url.port && url.port !== '443') throw new Error('webhookUrl must use port 443');
    if (url.hostname.endsWith('.')) throw new Error('webhookUrl must use an exact hostname');
    if (!isPublicHostname(url.hostname)) throw new Error('webhookUrl must point to a public host');
    return url;
};

const isValidWebhookUrl = (raw) => {
    try { parseWebhookUrl(raw); return true; } catch { return false; }
};

module.exports = { parseWebhookUrl, isValidWebhookUrl, isPublicHostname };

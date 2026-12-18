'use strict';

const id = '[a-fA-F0-9]{24}';

const rules = [
    ['POST', '/api/me/orders'],
    ['POST', `/api/me/products/${id}/verify-target`],

    ['POST', `/api/admin/wallets/${id}/(add|deduct)`],
    ['PUT', `/api/admin/wallets/${id}/set`],
    ['POST', '/api/admin/users/adjust-debt'],

    ['PATCH', `/api/admin/deposits/${id}/(approve|reject|review)`],

    ['POST', `/api/admin/orders/${id}/(retry|refund|sync-status|complete)`],
    ['PATCH', `/api/admin/orders/${id}/status`],

    ['POST', '/api/admin/theme/(draft|draft/reset|preview/validate|restore-draft|media/upload)'],
    ['GET', '/api/admin/theme/.+'],

    ['POST', '/api/admin/categories'],
    ['PATCH', `/api/admin/categories/${id}(/toggle)?`],
    ['DELETE', `/api/admin/categories/${id}`],

    ['POST', '/api/admin/groups'],
    ['PATCH', `/api/admin/groups/${id}`],
    ['DELETE', `/api/admin/groups/${id}`],

    ['POST', `/api/providers/${id}/sync`],
    ['POST', `/api/admin/providers/${id}/test-connection`],

    ['PATCH', `/api/providers/${id}/products/${id}/translated-name`],
    ['POST', '/api/providers/products/publish'],
    ['PATCH', `/api/providers/products/${id}`],

    ['GET', '/api/providers'],
    ['GET', `/api/providers/${id}/products`],

    ['GET', '/api/admin/providers'],
    ['GET', `/api/admin/providers/${id}/balance`],
    ['GET', `/api/admin/providers/${id}/products`],

    ['GET', '/api/admin/wallets'],
    ['GET', `/api/admin/wallets/${id}`],
    ['GET', `/api/admin/wallets/${id}/transactions`],
].map(([method, path]) => [
    method,
    new RegExp(`^${path}/?$`)
]);

const sensitiveFields = new Set([
    'role', 'permissions', 'password',
    'newpassword', 'currentpassword',
    'email', 'isapienabled',
    'apitoken', 'apikey', 'baseurl',
    'adaptertype', 'istwofactorenabled',
    'sessionversion', 'secret', 'token'
]);

const hasSensitiveFields = (body) => {
    if (!body || typeof body !== 'object') return false;

    return Object.entries(body).some(([key, value]) =>
        sensitiveFields.has(key.toLowerCase()) ||
        hasSensitiveFields(value)
    );
};

const isRoutine = (req) => {
    const path = req.originalUrl.split('?')[0];
    const method = req.method === 'HEAD' ? 'GET' : req.method;

    if (hasSensitiveFields(req.body)) return false;

    return rules.some(([verb, pattern]) =>
        verb === method && pattern.test(path)
    );
};

module.exports = { isRoutine };

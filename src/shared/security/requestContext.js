'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const storage = new AsyncLocalStorage();
const middleware = (req, res, next) => {
    const id = randomUUID();
    res.setHeader('X-Request-ID', id);
    storage.run({ id, ip: req.ip, agent: req.get('user-agent'), target: req.path, idempotencyKey: req.get('Idempotency-Key') }, next);
};
module.exports = { middleware, current: () => storage.getStore() };

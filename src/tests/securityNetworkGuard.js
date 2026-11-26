'use strict';
// Test safety boundary, not a replacement for supplier policy tests. Network
// fixtures must be loopback; any accidentally unmocked real service fails closed.
const allowed = (host) => !host || host === 'localhost' || host === '::1' || host === '[::1]' || /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(host);
const assertLocal = (host) => { if (!allowed(String(host || '').toLowerCase())) throw new Error('TEST_EXTERNAL_NETWORK_DENIED: mock the external service.'); };
// Cover direct socket/TLS and fetch callers too. NODE_OPTIONS preloads this in
// Node subprocesses. Native executables still require OS network isolation.
const socketConnect = require('node:net').Socket.prototype.connect;
require('node:net').Socket.prototype.connect = function (...args) {
    let options = args[0];
    if (Array.isArray(options)) options = options[0];
    assertLocal(typeof options === 'object' ? options.host : typeof args[1] === 'string' ? args[1] : undefined);
    return socketConnect.apply(this, args);
};
const tls = require('node:tls');
const tlsConnect = tls.connect;
tls.connect = function (...args) {
    assertLocal(typeof args[0] === 'object' ? args[0].host : typeof args[1] === 'string' ? args[1] : undefined);
    return tlsConnect.apply(this, args);
};
if (globalThis.fetch) {
    const fetch = globalThis.fetch;
    globalThis.fetch = (input, ...args) => {
        try { assertLocal(new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname); }
        catch (error) { return Promise.reject(error); }
        return fetch(input, ...args);
    };
}
for (const protocol of ['node:http', 'node:https']) {
    const module = require(protocol);
    for (const method of ['request', 'get']) {
        const original = module[method];
        module[method] = function (...args) {
            const first = args[0];
            const options = typeof first === 'string' || first instanceof URL ? new URL(first) : first || {};
            assertLocal(options.hostname || options.host);
            if (args[1] && typeof args[1] === 'object') assertLocal(args[1].hostname || args[1].host);
            return original.apply(this, args);
        };
    }
}
const net = require('node:net');
for (const method of ['connect', 'createConnection']) {
    const original = net[method];
    net[method] = function (...args) {
        const options = args[0];
        assertLocal(typeof options === 'object' ? options.host : typeof args[1] === 'string' ? args[1] : undefined);
        return original.apply(this, args);
    };
}

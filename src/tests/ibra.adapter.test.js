'use strict';

const { IbraAdapter } = require('../modules/providers/adapters/ibra.adapter');
const { getAdapter, getProviderAdapter } = require('../modules/providers/adapters/adapter.factory');
const { parseProviderCatalog } = require('../modules/providers/adapters/providerCatalogJson');

const provider = { name: 'Ibra Store', slug: 'ibra-store', baseUrl: 'https://ibra.example.com', apiToken: 'secret-token' };
let http; let adapter;
beforeEach(() => {
    http = { get: jest.fn(), post: jest.fn(), interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } } };
    adapter = new IbraAdapter(provider, { httpClient: http });
});
const placement = { externalProductId: '7', quantity: 2, referenceId: 'MS-12345678', playerId: '5123' };

test('requires base URL and token', () => {
    expect(() => new IbraAdapter({ ...provider, apiToken: null }, { httpClient: http })).toThrow(/token/);
    expect(() => new IbraAdapter({ ...provider, baseUrl: '' }, { httpClient: http })).toThrow(/baseUrl/);
});

test.each(['ibra', 'ibra-store', 'ibrastore'])('factory resolves %s', (key) => {
    expect(getProviderAdapter({ ...provider, slug: key, apiToken: 'x' }, { strict: true, httpClient: http })).toBeInstanceOf(IbraAdapter);
});

test('keeps catalog prices exact as strings', () => {
    expect(parseProviderCatalog('[{"id":1,"price":0.1234567890123456789}]')[0].price).toBe('0.1234567890123456789');
});

test('sends the persistent reference as order_uuid and returns the provider order', async () => {
    http.post.mockResolvedValue({ data: { order_id: 'A1', status: 'pending' } });
    const result = await adapter.placeOrder(placement);
    expect(http.post).toHaveBeenCalledWith('/client/orders', expect.objectContaining({ order_uuid: 'MS-12345678', productId: '7', qty: 2, playerId: '5123' }));
    expect(result).toMatchObject({ success: true, providerOrderId: 'A1' });
});

test('refuses to place an order without a stable reference', async () => {
    const result = await adapter.placeOrder({ ...placement, referenceId: '' });
    expect(result).toMatchObject({ success: false, definitePreSendFailure: true });
    expect(http.post).not.toHaveBeenCalled();
});

test('an explicit 4xx rejection is a definite failure', async () => {
    http.post.mockRejectedValue(Object.assign(new Error('bad'), { statusCode: 400, providerBody: { code: 104 } }));
    expect(await adapter.placeOrder(placement)).toMatchObject({ success: false, providerStatus: 'Cancelled' });
});

test('a network error recovers by reference, otherwise stays uncertain (never a refund)', async () => {
    http.post.mockRejectedValue(Object.assign(new Error('timeout'), { statusCode: null }));
    http.get.mockResolvedValueOnce({ data: [{ order_id: 'A9', status: 'pending' }] });
    expect(await adapter.placeOrder(placement)).toMatchObject({ success: true, providerOrderId: 'A9' });
    http.get.mockResolvedValueOnce({ data: [] });
    const uncertain = await adapter.placeOrder(placement);
    expect(uncertain).toMatchObject({ success: true, outcomeUncertain: true, providerOrderId: null });
});

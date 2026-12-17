'use strict';

/**
 * admin.providers.controller.js
 */

const svc = require('./admin.providers.service');
const xenaSvc = require('../providers/xena.service');
const coinRechargeSvc = require('../providers/coinRecharge.service');
const catchAsync = require('../../shared/utils/catchAsync');
const { sendSuccess, sendCreated, sendPaginated } = require('../../shared/utils/apiResponse');

const auditContext = (req) => ({
    actorId: req.user?._id,
    actorRole: String(req.user?.role || 'ADMIN').toUpperCase(),
    ipAddress: req.ip ?? null,
    userAgent: req.get('User-Agent') ?? null,
});

// GET /admin/providers
const listProviders = catchAsync(async (req, res) => {
    const providers = await svc.listProviders({
        includeInactive: req.query.includeInactive !== 'false',
    });
    sendSuccess(res, { providers }, 'Providers retrieved');
});

// GET /admin/providers/:id
const getProviderById = catchAsync(async (req, res) => {
    const provider = await svc.getProviderById(req.params.id);
    sendSuccess(res, { provider }, 'Provider retrieved');
});

// POST /admin/providers
const createProvider = catchAsync(async (req, res) => {
    const provider = await svc.createProvider(req.body, req.user._id);
    sendCreated(res, { provider }, 'Provider created');
});

// PATCH /admin/providers/:id
const updateProvider = catchAsync(async (req, res) => {
    const provider = await svc.updateProvider(req.params.id, req.body, req.user._id);
    sendSuccess(res, { provider }, 'Provider updated');
});

const rotateCredential = catchAsync(async (req, res) => {
    const provider = await svc.rotateCredential(req.params.id, req.body, req.user._id);
    sendSuccess(res, { provider }, 'Provider credential rotated');
});

// DELETE /admin/providers/:id
const deleteProvider = catchAsync(async (req, res) => {
    const provider = await svc.deleteProvider(req.params.id, req.user._id);
    sendSuccess(res, { provider }, 'Provider deleted');
});

// PATCH /admin/providers/:id/toggle
const toggleProvider = catchAsync(async (req, res) => {
    const provider = await svc.toggleProvider(req.params.id, req.user._id);
    sendSuccess(res, { provider, isActive: provider.isActive }, 'Provider toggled');
});

// GET /admin/providers/:id/balance
const getProviderBalance = catchAsync(async (req, res) => {
    const data = await svc.getProviderBalance(req.params.id);
    sendSuccess(res, data, 'Provider balance retrieved');
});

// GET /admin/providers/:id/products
const getProviderLiveProducts = catchAsync(async (req, res) => {
    const data = await svc.getProviderLiveProducts(req.params.id);
    sendSuccess(res, data, 'Provider products retrieved');
});

// POST /admin/providers/:id/test-connection
const testProviderConnection = catchAsync(async (req, res) => {
    const data = await svc.testProviderConnection(req.params.id);
    sendSuccess(res, data, data.success ? 'Connection successful' : 'Connection failed');
});

// GET /admin/providers/:providerId/products/:externalProductId/price
const getProductPrice = catchAsync(async (req, res) => {
    const data = await svc.getProductPrice(req.params.providerId, req.params.externalProductId);
    sendSuccess(res, data, data.found ? 'Price retrieved' : 'Product not found in provider catalog');
});

// GET /admin/providers/:id/check-order?orderId=123
const checkProviderOrder = catchAsync(async (req, res) => {
    const data = await svc.checkProviderOrder(req.params.id, req.query.orderId);
    sendSuccess(res, data, 'Order status retrieved');
});

const challengeXenaConnection = catchAsync(async (req, res) => {
    const data = await xenaSvc.challengeConnection(req.params.id, req.body, auditContext(req));
    sendSuccess(res, data, 'Xena verification challenge requested');
});

const verifyXenaConnection = catchAsync(async (req, res) => {
    const data = await xenaSvc.verifyConnection(req.params.id, req.body, auditContext(req));
    sendSuccess(res, data, 'Xena connection verified');
});

const getXenaConnection = catchAsync(async (req, res) => {
    const data = await xenaSvc.refreshConnection(req.params.id, auditContext(req));
    sendSuccess(res, { connection: data }, 'Xena connection retrieved');
});

const updateXenaProductConfig = catchAsync(async (req, res) => {
    const data = await xenaSvc.updateProductConfig(req.params.id, req.body, auditContext(req));
    sendSuccess(res, { product: data }, 'Xena product configuration updated');
});

const updateCoinRechargeProductConfig = catchAsync(async (req, res) => {
    const data = await coinRechargeSvc.updateProductConfig(req.params.id, req.body, auditContext(req));
    sendSuccess(res, { product: data }, 'Coin recharge product configuration updated');
});

const getCoinRechargeHistory = catchAsync(async (req, res) => {
    const data = await svc.getCoinRechargeHistory(req.params.id, req.query.page);
    sendSuccess(res, data, 'Coin recharge transaction history retrieved for manual evidence only');
});

module.exports = {
    listProviders,
    getProviderById,
    createProvider,
    updateProvider,
    rotateCredential,
    deleteProvider,
    toggleProvider,
    getProviderBalance,
    getProviderLiveProducts,
    testProviderConnection,
    getProductPrice,
    checkProviderOrder,
    challengeXenaConnection,
    verifyXenaConnection,
    getXenaConnection,
    updateXenaProductConfig,
    updateCoinRechargeProductConfig,
    getCoinRechargeHistory,
};

'use strict';

/**
 * me.controller.js — User Panel: profile, wallet, orders, products, deposits
 *
 * All handlers operate on the authenticated user (req.user).
 * Ownership isolation: users can ONLY see their own data.
 */

const { User } = require('../users/user.model');
const { WalletTransaction } = require('../wallet/walletTransaction.model');
const orderService = require('../orders/order.service');
const depositService = require('../deposits/deposit.service');
const productService = require('../products/product.service');
const { sendSuccess, sendCreated, sendPaginated } = require('../../shared/utils/apiResponse');
const catchAsync = require('../../shared/utils/catchAsync');
const { NotFoundError, BusinessRuleError } = require('../../shared/errors/AppError');
const xenaSvc = require('../providers/xena.service');
const { XENA_DYNAMIC_PRODUCT_ID } = require('../providers/xena.constants');
const { COIN_RECHARGE_DYNAMIC_PRODUCT_ID } = require('../providers/coinRecharge.constants');
const coinRechargeSvc = require('../providers/coinRecharge.service');
const { sanitizeProductForCustomer, sanitizeProductsForCustomer } = require('../products/product.serializer');
const crypto = require('crypto');

// ─── Helpers ──────────────────────────────────────────────────────────────────

const parsePage = (v) => Math.max(1, parseInt(v, 10) || 1);
const parseLimit = (v) => Math.min(100, Math.max(1, parseInt(v, 10) || 20));

// =============================================================================
// PROFILE  —  GET /api/me
// =============================================================================

/**
 * Return the authenticated user's full profile including wallet and group info.
 */
const getProfile = catchAsync(async (req, res) => {
    const user = await User.findById(req.user._id)
        .select('-password -__v')
        .populate('groupId', 'name percentage isActive');

    if (!user) throw new NotFoundError('User');

    sendSuccess(res, {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        status: user.status,
        verified: user.verified,
        currency: user.currency,
        isApiEnabled: Boolean(user.isApiEnabled),
        whitelistIps: user.whitelistIps || [],
        webhookUrl: user.webhookUrl || null,
        walletBalance: user.walletBalance,
        group: user.groupId,
        createdAt: user.createdAt,
    }, 'Profile retrieved.');
});

// ─── CANONICAL B2B API SETTINGS ────────────────────────────────────────────
const generateApiToken = catchAsync(async (req, res) => {
    const user = await User.findById(req.user._id).select('+apiToken');
    if (!user) throw new NotFoundError('User');
    if (!user.isApiEnabled) throw new BusinessRuleError('API access is not enabled for this account.', 'API_NOT_ENABLED');
    const token = crypto.randomBytes(32).toString('hex');
    user.apiToken = token;
    await user.save();
    // Raw token deliberately exists only in this response.
    sendSuccess(res, { apiToken: token, isApiEnabled: true, whitelistIps: user.whitelistIps || [], webhookUrl: user.webhookUrl || null }, 'API token generated.');
});

const updateApiSettings = catchAsync(async (req, res) => {
    const user = await User.findById(req.user._id);
    if (!user) throw new NotFoundError('User');
    if (req.body.whitelistIps !== undefined) user.whitelistIps = [...new Set(req.body.whitelistIps.map((value) => String(value).trim()).filter(Boolean))];
    if (req.body.webhookUrl !== undefined) user.webhookUrl = req.body.webhookUrl || null;
    await user.save();
    sendSuccess(res, { isApiEnabled: Boolean(user.isApiEnabled), whitelistIps: user.whitelistIps, webhookUrl: user.webhookUrl }, 'API settings updated.');
});

// =============================================================================
// WALLET  —  GET /api/me/wallet
// =============================================================================

/**
 * Wallet summary: balance + last 5 transactions.
 */
const getWallet = catchAsync(async (req, res) => {
    const user = await User.findById(req.user._id).select('walletBalance currency creditLimit');
    if (!user) throw new NotFoundError('User');

    const recent = await WalletTransaction.find({ userId: req.user._id })
        .sort({ createdAt: -1 })
        .limit(5)
        .populate('reference', 'orderNumber customerInput status totalPrice')
        .lean();

    sendSuccess(res, {
        walletBalance: user.walletBalance,
        currency: user.currency,
        recentTransactions: recent,
    }, 'Wallet summary retrieved.');
});

// =============================================================================
// WALLET TRANSACTIONS  —  GET /api/me/wallet/transactions
// =============================================================================

/**
 * Paginated transaction history for the authenticated user.
 * Query: page, limit, from (ISO date), to (ISO date)
 */
const getTransactions = catchAsync(async (req, res) => {
    const page = parsePage(req.query.page);
    const limit = parseLimit(req.query.limit);
    const filter = { userId: req.user._id };

    if (req.query.from || req.query.to) {
        filter.createdAt = {};
        if (req.query.from) filter.createdAt.$gte = new Date(req.query.from);
        if (req.query.to) filter.createdAt.$lte = new Date(req.query.to);
    }

    const skip = (page - 1) * limit;
    const [transactions, total] = await Promise.all([
        WalletTransaction.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit)
            .populate('reference', 'orderNumber customerInput status totalPrice').lean(),
        WalletTransaction.countDocuments(filter),
    ]);

    sendPaginated(res, transactions, { page, limit, total, pages: Math.ceil(total / limit) }, 'Transactions retrieved.');
});

// =============================================================================
// ORDERS  —  GET /api/me/orders  |  GET /api/me/orders/:id
// =============================================================================

/**
 * Paginated order list for the authenticated user.
 * Query: status, page, limit, from, to
 */
const getOrders = catchAsync(async (req, res) => {
    const page = parsePage(req.query.page);
    const limit = parseLimit(req.query.limit);
    const filter = {
        userId: req.user._id,
        ...(req.query.status && { status: req.query.status }),
    };

    if (req.query.from || req.query.to) {
        filter.createdAt = {};
        if (req.query.from) filter.createdAt.$gte = new Date(req.query.from);
        if (req.query.to) filter.createdAt.$lte = new Date(req.query.to);
    }

    const { Order } = require('../orders/order.model');
    const skip = (page - 1) * limit;
    const [orders, total] = await Promise.all([
        Order.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('productId', 'name image')
            .lean(),
        Order.countDocuments(filter),
    ]);

    sendPaginated(res, orders, { page, limit, total, pages: Math.ceil(total / limit) }, 'Orders retrieved.');
});

/**
 * Single order by ID — enforces ownership.
 */
const getOrder = catchAsync(async (req, res) => {
    const order = await orderService.getOrderById(req.params.id, req.user._id);
    sendSuccess(res, order);
});

// =============================================================================
// PLACE ORDER  —  POST /api/me/orders
// =============================================================================

/**
 * Place a new order. Only ACTIVE + verified users can place orders.
 * Balance must be >= order cost (credit system removed).
 */
const placeOrder = catchAsync(async (req, res) => {
    const { productId, quantity, orderFieldsValues, link, target } = req.body;

    // Merge top-level link/target into orderFieldsValues so they always
    // reach customerInput (SMM providers need these as provider params).
    const mergedFields = { ...orderFieldsValues };
    if (link && !mergedFields.link) mergedFields.link = link;
    if (target && !mergedFields.target) mergedFields.target = target;
    const finalFields = Object.keys(mergedFields).length > 0 ? mergedFields : null;

    const auditContext = {
        actorId: req.user._id,
        actorRole: 'CUSTOMER',
        ipAddress: req.ip ?? null,
        userAgent: req.get('User-Agent') ?? null,
    };

    const { order, idempotent } = await orderService.createOrder({
        userId: req.user._id,
        productId,
        quantity,
        idempotencyKey: req.headers['idempotency-key'] || null,
        orderFieldsValues: finalFields,
        auditContext,
    });

    if (idempotent) {
        return sendSuccess(res, order, 'Order already exists (idempotent response).');
    }
    sendCreated(res, order, 'Order placed successfully.');
});

// =============================================================================
// PRODUCTS  —  GET /api/me/products  |  GET /api/me/products/:id
// =============================================================================

/**
 * Public product catalogue for authenticated customers.
 * Prices follow the full pipeline:
 *   1. Base Price (USD from provider)
 *   2. Group Markup: markedUpUSD = basePrice × (1 + group.percentage / 100)
 *   3. Currency Conversion: displayPrice = markedUpUSD × userCurrencyRate
 */
const getProducts = catchAsync(async (req, res) => {
    const page = parsePage(req.query.page);
    const limit = parseLimit(req.query.limit);
    const { Product } = require('../products/product.model');
    const Group = require('../groups/group.model');
    const { getConversionRate } = require('../../services/currencyConverter.service');
    const { usdToLocal } = require('../../shared/utils/currencyMath');
    const { calculateFinalPrice } = require('../orders/pricing.service');

    const visibility = require('../users/userProductVisibility.service');
    const hidden = await visibility.hiddenProductIds(req.user._id);
    const filter = { isActive: true, deletedAt: null };
    if (hidden.length) filter._id = { $nin: hidden };
    if (req.query.search) {
        filter.$or = [
            { name: { $regex: require('../../shared/utils/literalSearch')(req.query.search), $options: 'i' } },
            { description: { $regex: require('../../shared/utils/literalSearch')(req.query.search), $options: 'i' } },
        ];
    }

    const skip = (page - 1) * limit;
    const [products, total] = await Promise.all([
        Product.find(filter)
            .sort({ name: 1 })
            .skip(skip)
            .limit(limit)
            .populate('provider', 'name slug')
            .populate('providerProduct', 'externalProductId')
            .lean(),
        Product.countDocuments(filter),
    ]);

    // ── 1. Resolve user's group markup ────────────────────────────────────────
    let markupPercentage = 0;
    if (req.user.groupId) {
        const group = await Group.findById(req.user.groupId).select('percentage isActive').lean();
        if (group?.isActive) markupPercentage = group.percentage ?? 0;
    }

    // ── 2. Resolve user's currency rate ───────────────────────────────────────
    const userCurrency = req.user.currency || 'USD';
    const rate = await getConversionRate(userCurrency);

    // ── 3. Apply pipeline: Base → Markup → Currency ───────────────────────────
    const overrides = await visibility.getOverrides(req.user._id);
    const converted = products.map((p) => {
        const customPrice = require('../users/userProductPriceFloor').resolveCustomPrice(p, overrides.get(String(p._id))?.priceOverride, markupPercentage);
        const markedUpUSD = (!customPrice.error && customPrice.price) || calculateFinalPrice(p.basePrice, markupPercentage);
        return {
            ...require('../../shared/utils/customerProduct')(p, markedUpUSD),
            markedUpPriceUSD: markedUpUSD,
            displayPrice: usdToLocal(markedUpUSD, rate),
            displayCurrency: userCurrency,
        };
    });

    sendPaginated(res, sanitizeProductsForCustomer(converted), { page, limit, total, pages: Math.ceil(total / limit) }, 'Products retrieved.');
});

/**
 * Single product detail — full pricing pipeline applied.
 */
const getProduct = catchAsync(async (req, res) => {
    const { Product } = require('../products/product.model');
    const Group = require('../groups/group.model');
    const { getConversionRate } = require('../../services/currencyConverter.service');
    const { usdToLocal } = require('../../shared/utils/currencyMath');
    const { calculateFinalPrice } = require('../orders/pricing.service');

    const product = await Product.findOne({ _id: req.params.id, isActive: true, deletedAt: null })
        .populate('provider', 'name slug')
        .populate('providerProduct', 'externalProductId')
        .lean();

    if (!product) throw new NotFoundError('Product');
    const { isHidden, getOverride } = require('../users/userProductVisibility.service');
    if (await isHidden(req.user._id, product._id)) throw new NotFoundError('Product');

    // ── 1. Group markup ───────────────────────────────────────────────────────
    let markupPercentage = 0;
    if (req.user.groupId) {
        const group = await Group.findById(req.user.groupId).select('percentage isActive').lean();
        if (group?.isActive) markupPercentage = group.percentage ?? 0;
    }

    // ── 2. Currency rate ──────────────────────────────────────────────────────
    const userCurrency = req.user.currency || 'USD';
    const rate = await getConversionRate(userCurrency);

    // ── 3. Pipeline: Base → Markup → Currency ─────────────────────────────────
    const override = await getOverride(req.user._id, product._id);
    const customPrice = require('../users/userProductPriceFloor').resolveCustomPrice(product, override?.priceOverride, markupPercentage);
    const markedUpUSD = (!customPrice.error && customPrice.price) || calculateFinalPrice(product.basePrice, markupPercentage);

    sendSuccess(res, sanitizeProductForCustomer({
        ...require('../../shared/utils/customerProduct')(product, markedUpUSD),
        markedUpPriceUSD: markedUpUSD,
        displayPrice: usdToLocal(markedUpUSD, rate),
        displayCurrency: userCurrency,
    }));
});

const verifyProductTarget = catchAsync(async (req, res) => {
    const { Product } = require('../products/product.model');
    if (await require('../users/userProductVisibility.service').isHidden(req.user._id, req.params.id)) throw new NotFoundError('Product');
    const product = await Product.findOne({ _id: req.params.id, isActive: true, deletedAt: null })
        .populate('provider', 'name slug isActive xenaConfig apiToken apiKey baseUrl')
        .populate('providerProduct', 'externalProductId')
        .lean({ virtuals: false });

    if (!product) throw new NotFoundError('Product');
    if (!product.provider || product.provider.isActive !== true) {
        throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');
    }

    const provider = await require('../providers/provider.model').Provider.findById(product.provider._id);
    let result;
    if (product.providerProduct?.externalProductId === XENA_DYNAMIC_PRODUCT_ID) {
        result = await xenaSvc.verifyTargetForProduct({ product, provider, targetUid: req.body.targetUid, auditContext: { actorId: req.user._id, actorRole: 'CUSTOMER', ipAddress: req.ip ?? null, userAgent: req.get('User-Agent') ?? null } });
    } else if (product.providerProduct?.externalProductId === COIN_RECHARGE_DYNAMIC_PRODUCT_ID) {
        result = await coinRechargeSvc.verifyTargetForProduct({ product, provider, targetUid: req.body.targetUid });
    } else {
        throw new BusinessRuleError('This product does not support target verification.', 'TARGET_VERIFICATION_UNSUPPORTED');
    }

    sendSuccess(res, result, 'Target verified.');
});

// =============================================================================
// DEPOSITS  —  POST /api/me/deposits  |  GET /api/me/deposits  |  GET /api/me/deposits/:id
// =============================================================================

/**
 * Create a new deposit request.
 * Accepts multipart/form-data with a `receipt` file (via upload middleware).
 * The uploaded file path is stored as `receiptImage`.
 */
const createDeposit = catchAsync(async (req, res) => {
    // ── Validate file upload ─────────────────────────────────────────────
    if (!req.file) {
        const { BusinessRuleError } = require('../../shared/errors/AppError');
        throw new BusinessRuleError(
            'Receipt image is required. Please upload a file.',
            'RECEIPT_REQUIRED'
        );
    }

    const { requestedAmount, currency, paymentMethodId, notes } = req.body;
    const senderDetails = depositService.normalizeSenderDetails(req.body);

    // ── Fetch current exchange rate ──────────────────────────────────────
    const { Currency } = require('../currency/currency.model');
    const currencyDoc = await Currency.findOne({
        code: currency.toUpperCase(),
        isActive: true,
    });

    if (!currencyDoc) {
        const { BusinessRuleError } = require('../../shared/errors/AppError');
        throw new BusinessRuleError(
            `Currency '${currency}' is not supported or is inactive.`,
            'INVALID_CURRENCY'
        );
    }

    const exchangeRate = currencyDoc.platformRate;

    // ── Calculate USD equivalent ─────────────────────────────────────────
    const parsedAmount = parseFloat(requestedAmount);
    const amountUsd = Number((parsedAmount / exchangeRate).toFixed(2));

    // ── Build relative receipt path ──────────────────────────────────────
    const receiptImage = `uploads/deposits/${req.file.filename}`;

    // ── Persist ──────────────────────────────────────────────────────────
    const deposit = await depositService.createDepositRequest({
        userId: req.user._id,
        paymentMethodId,
        requestedAmount: parsedAmount,
        currency: currency.toUpperCase(),
        exchangeRate,
        amountUsd,
        receiptImage,
        notes: notes || null,
        senderDetails,
        auditContext: {
            actorId: req.user._id,
            actorRole: 'CUSTOMER',
            ipAddress: req.ip ?? null,
            userAgent: req.get('User-Agent') ?? null,
        },
    });

    sendCreated(res, deposit, 'Deposit request submitted successfully. Pending admin review.');
});

/**
 * List authenticated user's own deposit requests.
 * Query: status, page, limit
 */
const getDeposits = catchAsync(async (req, res) => {
    const page = parsePage(req.query.page);
    const limit = parseLimit(req.query.limit);
    const { status } = req.query;

    const result = await depositService.listMyDeposits(req.user._id, { page, limit, status });
    sendPaginated(res, result.deposits, result.pagination, 'Deposit requests retrieved.');
});

/**
 * Single deposit by ID — user may only see their own.
 */
const getDeposit = catchAsync(async (req, res) => {
    const deposit = await depositService.getDepositById(req.params.id, req.user._id);
    sendSuccess(res, deposit);
});

// =============================================================================
// EXPORTS
// =============================================================================

module.exports = {
    generateApiToken,
    updateApiSettings,
    getProfile,
    getWallet,
    getTransactions,
    getOrders,
    getOrder,
    placeOrder,
    getProducts,
    getProduct,
    verifyProductTarget,
    createDeposit,
    getDeposits,
    getDeposit,
};

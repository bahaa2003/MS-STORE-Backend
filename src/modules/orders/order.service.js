'use strict';

const mongoose = require('mongoose');
const { Product, computeFinalPrice } = require('../products/product.model');
const { Provider } = require('../providers/provider.model');
const { ProviderProduct } = require('../providers/providerProduct.model');
const { Order, ORDER_STATUS, ORDER_EXECUTION_TYPES } = require('./order.model');
const { getNextSequence } = require('./counter.model');
const { debitWalletAtomic, refundWalletAtomic } = require('../wallet/wallet.service');
const { calculateUserPrice } = require('./pricing.service');
const { getProviderAdapter } = require('../providers/adapters/adapter.factory');
const { validateOrderFields } = require('./orderFields.validator');
const xenaSvc = require('../providers/xena.service');
const { XENA_DYNAMIC_PRODUCT_ID, XENA_TARGET_FIELD_KEY } = require('../providers/xena.constants');
const { COIN_RECHARGE_DYNAMIC_PRODUCT_ID, COIN_RECHARGE_TARGET_FIELD_KEY } = require('../providers/coinRecharge.constants');
const coinRechargeSvc = require('../providers/coinRecharge.service');
const {
    AppError,
    NotFoundError,
    BusinessRuleError,
} = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const {
    ORDER_ACTIONS,
    WALLET_ACTIONS,
    PROVIDER_ACTIONS,
    ADMIN_ACTIONS,
    ENTITY_TYPES,
    ACTOR_ROLES,
} = require('../audit/audit.constants');
const { convertUsdToUserCurrency } = require('../../services/currencyConverter.service');
const { User } = require('../users/user.model');
const { getLivePrice, invalidate: invalidatePriceCache } = require('../providers/providerPriceCache');
const { toDecimal, toStr, toFiat, multiply, subtract, add, isPositive, compare } = require('../../shared/utils/decimalPrecision');
const { notifyNewManualOrder, notifyOrderCompleted, notifyOrderFailed } = require('../notifications/notification.service');
const { sendAdminNotification } = require('../whatsapp/whatsapp.service');

const TRANSACTION_UNSUPPORTED_PATTERN = /Transaction numbers are only allowed|replica set member|mongos|transaction.*not supported/i;

const isTransactionUnsupportedError = (err) => {
    const message = `${err?.message || ''} ${err?.errmsg || ''}`;
    return TRANSACTION_UNSUPPORTED_PATTERN.test(message);
};

const shouldUseOrderTransactions = () => {
    if (process.env.NODE_ENV === 'production') return true;
    const override = String(process.env.ORDER_CREATION_TRANSACTIONS || '').trim().toLowerCase();
    if (['false', '0', 'off', 'no'].includes(override)) return false;
    if (['true', '1', 'on', 'yes'].includes(override)) return true;

    const topologyType = mongoose.connection?.client?.topology?.description?.type;
    if (!topologyType) return process.env.NODE_ENV === 'production';

    return !['Single', 'Unknown'].includes(topologyType);
};

const abortTransactionQuietly = async (session) => {
    if (!session?.inTransaction?.()) return;
    try {
        await session.abortTransaction();
    } catch (err) {
        console.error('[Order] abortTransaction failed:', err.message);
    }
};

const endSessionQuietly = (session) => {
    try {
        session?.endSession?.();
    } catch (_) {
        // already ended
    }
};

const IDEMPOTENCY_INDEX_NAME = 'unique_user_idempotency_key';

const makeIdempotencyKeyReusedError = () => new AppError(
    'This purchase key has already been used for a different request.',
    409,
    'IDEMPOTENCY_KEY_REUSED'
);

const normalizeIdempotencyKey = (idempotencyKey) => {
    if (idempotencyKey === undefined || idempotencyKey === null) return undefined;
    if (typeof idempotencyKey !== 'string') {
        throw new BusinessRuleError('Idempotency key must be a string.', 'INVALID_IDEMPOTENCY_KEY');
    }

    const trimmed = idempotencyKey.trim();
    return trimmed.length > 0 ? trimmed : undefined;
};

const isOrderIdempotencyDuplicateError = (err) => {
    if (err?.code !== 11000) return false;
    if (err?.index === IDEMPOTENCY_INDEX_NAME) return true;
    if (String(err?.message || err?.errmsg || '').includes(IDEMPOTENCY_INDEX_NAME)) return true;

    const keyPattern = err?.keyPattern || {};
    return keyPattern.userId === 1 && keyPattern.idempotencyKey === 1;
};

const getObjectIdString = (value) => {
    const raw = value?._id ?? value;
    return raw?.toString?.() ?? String(raw ?? '');
};

const stableNormalize = (value) => {
    if (value === undefined) return null;
    if (value === null) return null;
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(stableNormalize);
    if (typeof value === 'object') {
        return Object.keys(value).sort().reduce((acc, key) => {
            const normalized = stableNormalize(value[key]);
            if (normalized !== undefined) acc[key] = normalized;
            return acc;
        }, {});
    }
    return value;
};

const stableStringify = (value) => JSON.stringify(stableNormalize(value));

const getComparableCustomerValues = (customerInput) => {
    if (!customerInput || typeof customerInput !== 'object') return {};
    const values = customerInput.values ?? customerInput;
    return values && typeof values === 'object' && !Array.isArray(values) ? values : {};
};

const idempotentRequestMatchesOrder = ({ existing, product, quantity, customerInput, providerCode = null }) => {
    if (!existing) return false;

    const existingProductId = getObjectIdString(existing.productId);
    const requestedProductId = getObjectIdString(product?._id ?? product);
    if (existingProductId !== requestedProductId) return false;

    if (Number(existing.quantity) !== Number(quantity)) return false;

    const existingProviderCode = existing.providerCode ? String(existing.providerCode).toLowerCase().trim() : null;
    const requestedProviderCode = providerCode ? String(providerCode).toLowerCase().trim() : null;
    if (existingProviderCode !== requestedProviderCode) return false;

    return stableStringify(getComparableCustomerValues(existing.customerInput)) ===
        stableStringify(getComparableCustomerValues(customerInput));
};

const findExistingIdempotentOrder = (userId, idempotencyKey, session = null) => {
    const query = Order.findOne({ userId, idempotencyKey })
        .populate('productId', 'name basePrice executionType providerProduct');
    return session ? query.session(session) : query;
};

const resolveIdempotentExistingOrder = async ({
    userId,
    idempotencyKey,
    product,
    quantity,
    customerInput,
    providerCode = null,
    session = null,
}) => {
    if (!idempotencyKey) return null;

    const existing = await findExistingIdempotentOrder(userId, idempotencyKey, session);
    if (!existing) return null;

    if (!idempotentRequestMatchesOrder({ existing, product, quantity, customerInput, providerCode })) {
        throw makeIdempotencyKeyReusedError();
    }

    return existing;
};

const DYNAMIC_INPUT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const normalizeCustomInputsPayload = (customInputs) => {
    if (!customInputs) return {};

    if (Array.isArray(customInputs)) {
        return customInputs.reduce((acc, item) => {
            if (!item || typeof item !== 'object') return acc;

            const fieldKey = String(
                item.key ?? item.name ?? item.label ?? item.field ?? item.id ?? ''
            ).trim();
            if (!fieldKey) return acc;

            const hasValue = Object.prototype.hasOwnProperty.call(item, 'value');
            const resolvedValue = hasValue
                ? item.value
                : (item.input ?? item.answer ?? item.data);

            if (resolvedValue !== undefined) {
                acc[fieldKey] = resolvedValue;
            }

            return acc;
        }, {});
    }

    if (typeof customInputs === 'object') {
        return { ...customInputs };
    }

    return {};
};

const normalizeOrderInputPayload = (orderFieldsValues, customInputs) => {
    const normalizedOrderFields = (
        orderFieldsValues
        && typeof orderFieldsValues === 'object'
        && !Array.isArray(orderFieldsValues)
    )
        ? orderFieldsValues
        : {};

    return {
        ...normalizedOrderFields,
        ...normalizeCustomInputsPayload(customInputs),
    };
};

const formatAdminWhatsAppValue = (value) => {
    if (value === undefined || value === null || value === '') return '-';
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value);
        } catch (_) {
            return '[object]';
        }
    }
    return String(value);
};

const formatAdminWhatsAppFields = (fields) => {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return '-';
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== '');
    if (!entries.length) return '-';
    return entries
        .map(([key, value]) => `${key}: ${formatAdminWhatsAppValue(value)}`)
        .join('\n');
};

const notifyAdminWhatsAppNewOrder = ({ order, product, customer, fallbackFields }) => {
    void require('../notifications/orderWhatsapp.service').notifyAdminOrder(order, 'CREATED');
};

const validateDynamicFieldsInput = (dynamicFields = [], submittedValues = {}) => {
    const normalizedSubmitted = (
        submittedValues
        && typeof submittedValues === 'object'
        && !Array.isArray(submittedValues)
    )
        ? submittedValues
        : {};

    const aliasMap = new Map();
    const activeFields = (Array.isArray(dynamicFields) ? dynamicFields : []).filter(Boolean);
    const errors = [];

    for (const field of activeFields) {
        const canonicalKey = String(field.name || field.label || '').trim();
        if (!canonicalKey) continue;

        const aliases = [field.name, field.label]
            .map((alias) => String(alias || '').trim().toLowerCase())
            .filter(Boolean);

        for (const alias of aliases) {
            if (!aliasMap.has(alias)) {
                aliasMap.set(alias, { field, canonicalKey });
            }
        }
    }

    const mappedValues = {};
    const unknownKeys = [];

    for (const [submittedKey, rawValue] of Object.entries(normalizedSubmitted)) {
        const normalizedKey = String(submittedKey || '').trim().toLowerCase();
        const matched = aliasMap.get(normalizedKey);
        if (!matched) {
            unknownKeys.push(submittedKey);
            continue;
        }

        mappedValues[matched.canonicalKey] = rawValue;
    }

    if (unknownKeys.length > 0) {
        throw new BusinessRuleError(
            `Unknown custom input field(s): ${unknownKeys.map((key) => `'${key}'`).join(', ')}.`,
            'INVALID_ORDER_FIELDS'
        );
    }

    for (const field of activeFields) {
        const canonicalKey = String(field.name || field.label || '').trim();
        if (!canonicalKey) continue;

        const rawValue = mappedValues[canonicalKey];
        const isMissing = rawValue === undefined || rawValue === null || rawValue === '';
        const isRequired = field.required !== false;

        if (isRequired && isMissing) {
            errors.push(`'${field.label || canonicalKey}' is required.`);
            continue;
        }

        if (isMissing) continue;

        const fieldType = String(field.type || 'text').toLowerCase();
        if (fieldType === 'number') {
            const numericValue = typeof rawValue === 'number' ? rawValue : Number(rawValue);
            if (!Number.isFinite(numericValue)) {
                errors.push(`'${field.label || canonicalKey}' must be a valid number.`);
                continue;
            }
            mappedValues[canonicalKey] = numericValue;
            continue;
        }

        if (fieldType === 'email') {
            const emailValue = String(rawValue || '').trim();
            if (!emailValue || !DYNAMIC_INPUT_EMAIL_REGEX.test(emailValue)) {
                errors.push(`'${field.label || canonicalKey}' must be a valid email.`);
                continue;
            }
            mappedValues[canonicalKey] = emailValue;
            continue;
        }

        const textValue = String(rawValue || '').trim();
        if (!textValue) {
            errors.push(`'${field.label || canonicalKey}' must be a non-empty value.`);
            continue;
        }
        mappedValues[canonicalKey] = textValue;
    }

    if (errors.length > 0) {
        throw new BusinessRuleError(
            `Order field validation failed: ${errors.join(' ')}`,
            'INVALID_ORDER_FIELDS'
        );
    }

    const fieldsSnapshot = activeFields
        .map((field) => {
            const name = String(field.name || '').trim();
            const label = String(field.label || '').trim();
            if (!name || !label) return null;
            return {
                name,
                label,
                type: String(field.type || 'text').toLowerCase(),
                required: field.required !== false,
            };
        })
        .filter(Boolean);

    return { values: mappedValues, fieldsSnapshot };
};

const remapOrderFieldsInputByAliases = (orderFields = [], submittedValues = {}) => {
    const normalizedSubmitted = (
        submittedValues
        && typeof submittedValues === 'object'
        && !Array.isArray(submittedValues)
    )
        ? submittedValues
        : {};

    const aliasToKey = new Map();
    for (const field of (Array.isArray(orderFields) ? orderFields : [])) {
        const canonicalKey = String(field?.key || '').trim();
        if (!canonicalKey) continue;

        const aliases = [field?.key, field?.label, field?.id]
            .map((alias) => String(alias || '').trim().toLowerCase())
            .filter(Boolean);

        for (const alias of aliases) {
            if (!aliasToKey.has(alias)) {
                aliasToKey.set(alias, canonicalKey);
            }
        }
    }

    const remapped = {};
    for (const [submittedKey, rawValue] of Object.entries(normalizedSubmitted)) {
        const normalizedKey = String(submittedKey || '').trim().toLowerCase();
        const canonicalKey = aliasToKey.get(normalizedKey) || submittedKey;
        remapped[canonicalKey] = rawValue;
    }

    return remapped;
};

// ─────────────────────────────────────────────────────────────────────────────
// JIT PRICE AUTO-UPDATE HELPER
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fire-and-forget: update the product's providerPrice, basePrice, and
 * finalPrice when a JIT check detects the provider has raised the price.
 *
 * Uses the same formula as the sync engine (providerProductSync.service.js)
 * so prices remain consistent.
 *
 * Runs OUTSIDE any transaction — it is OK if this fails; the next sync
 * cycle will correct it anyway. The important thing is that the ORDER
 * was already aborted.
 *
 * @param {ObjectId}           productId
 * @param {number}             newProviderPrice   - live rawPrice from provider
 * @param {'percentage'|'fixed'} markupType
 * @param {number}             markupValue
 * @private
 */
const _autoUpdateProductPrice = (productId, newProviderPrice, markupType, markupValue) => {
    // Intentionally NOT awaited — fire-and-forget
    (async () => {
        try {
            const safeProviderPrice = String(newProviderPrice);
            const newFinalPrice = computeFinalPrice(safeProviderPrice, markupType, markupValue);
            const newBasePrice = newFinalPrice ?? safeProviderPrice;

            await Product.findByIdAndUpdate(productId, {
                $set: {
                    providerPrice: safeProviderPrice,
                    finalPrice: newFinalPrice,
                    basePrice: newBasePrice,
                },
            });
        } catch (err) {
            // Swallow — the sync engine will correct this on its next run.
            // A failed auto-update must never crash the process.
        }
    })();
};

// ─────────────────────────────────────────────────────────────────────────────
// CREATE ORDER
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create a new order with full financial safety.
 *
 * For AUTOMATIC products (linked to a provider):
 *   - Order lands in PROCESSING status after the financial transaction commits.
 *   - executeOrder() is called fire-and-forget, so the HTTP response is
 *     returned to the client immediately with PROCESSING status.
 *   - The fulfillment engine handles provider call + result handling + refund.
 *
 * For MANUAL products:
 *   - Behaviour unchanged. Order lands in PENDING status (admin fulfils manually).
 *
 * @param {Object}      params
 * @param {ObjectId}    params.userId
 * @param {ObjectId}    params.productId
 * @param {number}      params.quantity
 * @param {string|null} params.idempotencyKey
 * @param {Object|null} params.auditContext
 * @param {Object|null} params.orderFieldsValues  - dynamic field values submitted by customer
 * @param {Object|Array|null} params.customInputs - frontend custom inputs payload (object or array)
 * @param {Object|null} params.provider           - adapter instance (injected for testability)
 */
const createOrder = async ({
    userId,
    productId,
    quantity,
    idempotencyKey = null,
    auditContext = null,
    orderFieldsValues = null,
    customInputs = null,
    provider = null,   // ← injected; null = auto-resolve from factory
}) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    const normalizedIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);
    const normalizedOrderInput = normalizeOrderInputPayload(orderFieldsValues, customInputs);

    // ── Pre-transaction: Idempotency Check ───────────────────────────────────
    // ── Auto-resolve provider adapter (production flow) ──────────────────────
    // If no adapter was injected (i.e. called from HTTP controller), resolve
    // the adapter from the factory using the product's linked Provider doc.
    // Tests always inject their own mock, so this branch is never reached
    // in test runs.
    let resolvedProvider = provider;

    // providerCode is the canonical slug/name snapshot written to the Order.
    // The cron uses this field — NOT the product — so a later admin provider
    // swap cannot corrupt in-flight PROCESSING orders.
    let providerCode = null;

    if (!resolvedProvider) {
        try {
            const prod = await Product.findById(productId)
                .select('executionType provider')
                .populate('provider');
            if (
                prod?.executionType === ORDER_EXECUTION_TYPES.AUTOMATIC &&
                prod?.provider?._id
            ) {
                const providerDoc = prod.provider.toObject
                    ? prod.provider
                    : await Provider.findById(prod.provider);

                // ── Snapshot the provider code UNCONDITIONALLY ──────────────
                // providerCode must be captured even when the provider is
                // inactive — the code identifies which provider the order
                // belongs to for admin review / DLQ.  The adapter is only
                // obtained when the provider is active.
                if (providerDoc) {
                    providerCode = String(providerDoc.slug || providerDoc.name || '')
                        .toLowerCase().trim() || null;
                }

                if (providerDoc?.isActive) {
                    resolvedProvider = getProviderAdapter(providerDoc, { strict: true });
                } else {
                    console.warn(`[Order] Provider ${prod.provider._id} is INACTIVE — fulfillment will self-resolve.`);
                }
            }
        } catch (resolveErr) {
            // Log instead of silently swallowing — critical for debugging
            console.error(`[Order] Provider resolution failed for product ${productId}:`, resolveErr.message);
            // resolvedProvider stays null — executeOrder will self-resolve
            // providerCode may have been set before the error; if not, the
            // fallback inside _attemptCreateOrder will try again.
        }
    }

    return _attemptCreateOrder({
        userId,
        productId,
        quantity,
        idempotencyKey: normalizedIdempotencyKey,
        auditContext,
        orderFieldsValues: normalizedOrderInput,
        provider: resolvedProvider,
        providerCode,
    });

};

/**
 * Internal helper — executes the transactional order creation.
 * Retried once on WriteConflict (code 112) or lock timeout (code 24).
 * @private
 */
const _attemptCreateOrder = async (
    { userId, productId, quantity, idempotencyKey, auditContext, orderFieldsValues, provider, providerCode = null },
    isRetry = false,
    forceStandalone = false
) => {

    const useTransaction = !forceStandalone && shouldUseOrderTransactions();
    const session = useTransaction ? await mongoose.startSession() : null;

    // ── 0. Assign sequential order number (OUTSIDE txn) ──────────────────
    // Auto-increment counters are intentionally non-transactional (same as
    // PostgreSQL sequences / MySQL AUTO_INCREMENT). A wasted number on
    // abort is acceptable. Running inside snapshot-isolation would fail
    // because the session can't see counter docs created after its snapshot.
    const orderNumber = await getNextSequence('orderNumber', 9999);

    try {
        if (session) {
            session.startTransaction({
                readConcern: { level: 'snapshot' },
                writeConcern: { w: 'majority' },
            });
        }

        // ── 1. Load & Validate Product ─────────────────────────────────────────
        const product = await Product.findById(productId).session(session);
        if (!product) throw new NotFoundError('Product');
        const { isHidden } = require('../users/userProductVisibility.service');
        if (await isHidden(userId, product._id, session)) throw new NotFoundError('Product');
        if (!product.isActive) {
            throw new BusinessRuleError('This product is currently unavailable.', 'PRODUCT_INACTIVE');
        }

        // ── 2. Validate Quantity Bounds ────────────────────────────────────────
        // Keep the legacy parseInt contract for every established provider.
        // The new supplier alone accepts Java-long coin quantities, so its
        // precision-safe validation is deliberately narrow and pre-debit.
        const linkedProviderProduct = product.providerProduct
            ? await ProviderProduct.findById(product.providerProduct).select('externalProductId').lean()
            : null;
        const isCoinRechargeProduct = linkedProviderProduct?.externalProductId === COIN_RECHARGE_DYNAMIC_PRODUCT_ID;
        const quantityText = String(quantity ?? '');
        if (isCoinRechargeProduct && (!/^\d+$/.test(quantityText) || !Number.isSafeInteger(Number(quantityText)) || Number(quantityText) < 1)) {
            throw new BusinessRuleError('Coin quantity must be a positive safe integer.', 'INVALID_COIN_RECHARGE_QUANTITY');
        }
        const qty = isCoinRechargeProduct ? Number(quantityText) : parseInt(quantity, 10);
        if (qty < product.minQty || qty > product.maxQty) {
            throw new BusinessRuleError(
                `Quantity must be between ${product.minQty} and ${product.maxQty}.`,
                'QUANTITY_OUT_OF_RANGE'
            );
        }

        // ── 2b. Validate / capture dynamic order fields ─────────────────────────
        // Runs BEFORE any financial mutation so a bad field value costs nothing.
        //
        // If the product defines formal orderFields, validate against them.
        // Else if dynamicFields are defined, validate against the lightweight
        // dynamic schema.
        // Otherwise, pass through raw values so that link/target/etc. still
        // reach the provider (critical for SMM-panel services).
        let customerInput = null;
        const hasSubmittedValues = (
            orderFieldsValues
            && typeof orderFieldsValues === 'object'
            && !Array.isArray(orderFieldsValues)
            && Object.keys(orderFieldsValues).length > 0
        );

        if (product.orderFields && product.orderFields.length > 0) {
            const normalizedFieldValues = remapOrderFieldsInputByAliases(
                product.orderFields,
                orderFieldsValues
            );
            // validateOrderFields throws BusinessRuleError on invalid input
            const { values, fieldsSnapshot } = validateOrderFields(
                product.orderFields,
                normalizedFieldValues
            );
            customerInput = { values, fieldsSnapshot };
        } else if (product.dynamicFields && product.dynamicFields.length > 0) {
            const { values, fieldsSnapshot } = validateDynamicFieldsInput(
                product.dynamicFields,
                orderFieldsValues
            );
            customerInput = { values, fieldsSnapshot };
        } else if (hasSubmittedValues) {
            // No formal schema — save raw values so the fulfillment engine
            // can forward them to the provider (e.g. { link: '...' }).
            customerInput = { values: orderFieldsValues, fieldsSnapshot: [] };
        }

        const existingIdempotentOrder = await resolveIdempotentExistingOrder({
            userId,
            idempotencyKey,
            product,
            quantity: qty,
            customerInput,
            providerCode,
            session,
        });

        if (existingIdempotentOrder) {
            await abortTransactionQuietly(session);
            return { order: existingIdempotentOrder, idempotent: true };
        }

        // ── 2c. JIT Provider Price Verification ────────────────────────────────
        //
        // If this product is linked to a provider, verify the provider's live
        // price hasn't increased since the last catalog sync.  This prevents
        // selling at a loss when a provider raises prices between sync cycles.
        //
        // Performance: uses an in-memory cache (5-min TTL) so the full catalog
        // is fetched at most once per provider per TTL window.
        //
        // Fault-tolerant: if the provider API is unreachable, the order
        // proceeds with the cached DB price.  A transient outage should NOT
        // block legitimate orders.
        //
        if (product.provider && product.providerProduct) {
            const dynamicProviderProduct = linkedProviderProduct;

            if (dynamicProviderProduct?.externalProductId === XENA_DYNAMIC_PRODUCT_ID) {
                const providerDoc = await Provider.findById(product.provider);
                if (!providerDoc) throw new NotFoundError('Provider');
                if (!providerDoc.isActive) {
                    throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');
                }

                await xenaSvc.verifyTargetForProduct({
                    product,
                    provider: providerDoc,
                    targetUid: customerInput?.values?.[XENA_TARGET_FIELD_KEY],
                    auditContext: auditContext ?? {
                        actorId: userId,
                        actorRole: ACTOR_ROLES.CUSTOMER,
                    },
                });
            }
            if (dynamicProviderProduct?.externalProductId === COIN_RECHARGE_DYNAMIC_PRODUCT_ID) {
                const providerDoc = await Provider.findById(product.provider);
                if (!providerDoc) throw new NotFoundError('Provider');
                if (!providerDoc.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');
                await coinRechargeSvc.verifyTargetForProduct({
                    product,
                    provider: providerDoc,
                    targetUid: customerInput?.values?.[COIN_RECHARGE_TARGET_FIELD_KEY],
                });
            }
        }

        if (product.provider && product.providerProduct && provider) {
            try {
                // Look up the externalProductId from the linked ProviderProduct
                const ppDoc = await ProviderProduct.findById(product.providerProduct)
                    .select('externalProductId')
                    .lean();

                if (ppDoc?.externalProductId) {
                    const livePrice = await getLivePrice(
                        String(product.provider),
                        ppDoc.externalProductId,
                        provider
                    );

                    if (livePrice !== null && product.providerPrice != null) {
                        // Use decimal.js for lossless comparison (prices are 50dp strings)
                        if (compare(String(livePrice), String(product.providerPrice)) > 0) {
                            // ── Price increased — abort order, auto-update DB ──
                            _autoUpdateProductPrice(product._id, livePrice, product.markupType, product.markupValue);
                            invalidatePriceCache(String(product.provider));

                            throw new BusinessRuleError(
                                'The provider has increased the price for this service. ' +
                                'The catalog has been automatically updated. ' +
                                'Please refresh and review the new price before ordering.',
                                'PROVIDER_PRICE_INCREASED'
                            );
                        }
                    }
                }
            } catch (jitErr) {
                // Re-throw our own BusinessRuleError (price increase abort)
                if (jitErr.code === 'PROVIDER_PRICE_INCREASED') throw jitErr;
                // Swallow all other errors (API timeout, network failure, etc.)
                // — proceed with the cached DB price rather than blocking the order.
            }
        }

        // ── 3. Pricing Engine (USD) ────────────────────────────────────────────
        const pricing = await calculateUserPrice(userId, product.basePrice, session, product._id, product);
        const usdTotalPrice = multiply(pricing.finalPrice, String(qty));

        // ── 3a. Profit Calculation (USD) ────────────────────────────────────────
        // Manual products can define costPrice explicitly. For provider-linked
        // products, keep using pricing.basePrice as the cost basis.
        const numericCostPrice = Number(product.costPrice);
        const effectiveUnitCost = (
            !product.provider
            && Number.isFinite(numericCostPrice)
            && numericCostPrice > 0
        )
            ? String(numericCostPrice)
            : pricing.basePrice;
        const profitUsd = multiply(subtract(pricing.finalPrice, effectiveUnitCost), String(qty));

        // ── 3b. Currency Conversion ────────────────────────────────────────────
        // Fetch the user's preferred currency (within the session for consistency).
        // For USD users this is a no-op (rate = 1, finalAmount = usdTotalPrice).
        const userDoc = await User.findById(userId).select('name email currency').session(session);
        const userCurrency = userDoc?.currency ?? 'USD';
        const conversion = await convertUsdToUserCurrency(Number(toDecimal(usdTotalPrice).toNumber()), userCurrency);
        // ── FINAL ROUNDING — only place we round to 2dp ────────────────────
        const chargedAmount = toFiat(conversion.finalAmount);
        const rateSnapshot = conversion.rate;

        // ── 3c. FINAL PRICE GUARD ──────────────────────────────────────────────
        // Prevent NaN / Infinity / zero from reaching the wallet debit.
        if (!Number.isFinite(chargedAmount) || chargedAmount <= 0) {
            throw new BusinessRuleError(
                'Invalid order price calculation. The final charged amount must be a positive number. ' +
                `(basePrice=${pricing.basePrice}, markup=${pricing.markupPercentage}%, ` +
                `usdTotal=${usdTotalPrice}, currency=${userCurrency}, rate=${rateSnapshot}, ` +
                `chargedAmount=${chargedAmount})`,
                'INVALID_PRICE_CALCULATION'
            );
        }

        const orderId = new mongoose.Types.ObjectId();

        // ── 4. Atomic Debit (in user currency) ────────────────────────────────
        const { walletDeducted, creditUsedAmount } = await debitWalletAtomic({
            userId,
            amount: chargedAmount,     // ← wallet always in user currency
            reference: orderId,
            description: `Payment for: ${product.name} x${qty}`,
            session,
        });

        // Only a verified, explicitly provisioned anchor can supply a sequence.
        // No marker is invented for legacy/unanchored accounts. Capture after
        // debit, in the same transaction, so conversion and debit conflict on
        // the account document and the order cannot describe a different state.
        let conversionSequenceAtOrder;
        if (session?.inTransaction()) {
            const accountEvidence = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { session, projection: { currency: 1, currencyConversionSequence: 1, currencyConversionAnchor: 1 } });
            const anchor = accountEvidence?.currencyConversionAnchor; const sequence = accountEvidence?.currencyConversionSequence;
            const validAnchor = anchor?.sequence === 0 && /^[A-Z]{3}$/.test(anchor.currency || '') && mongoose.isValidObjectId(anchor.approvedBy) && typeof anchor.evidenceId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(anchor.evidenceId) && anchor.approvedAt instanceof Date && Number.isFinite(anchor.approvedAt.getTime());
            if (validAnchor && accountEvidence.currency === userCurrency && Number.isSafeInteger(sequence) && sequence >= 0 && sequence < 1000) {
                if (sequence === 0 && anchor.currency === userCurrency && !await require('../../shared/security/currencyConversionJournal').Journal.exists({ accountId: userId }).session(session)) conversionSequenceAtOrder = 0;
                else if (sequence > 0) {
                    try {
                        await require('../../shared/security/currencyConversionJournal').history({ accountId: userId, fromSequence: 1, toSequence: sequence, fromCurrency: anchor.currency, toCurrency: userCurrency }, { session });
                        conversionSequenceAtOrder = sequence;
                    } catch (error) { if (error.code !== 'CONVERSION_EVIDENCE_INVALID') throw error; }
                }
            }
        }

        // ── 5. Determine initial status & execution type ───────────────────────
        // An AUTOMATIC product → PROCESSING (fulfillment attempted post-commit)
        // Any other case        → PENDING   (admin handles manually)
        const isAutomatic = product.executionType === ORDER_EXECUTION_TYPES.AUTOMATIC;
        const initialStatus = isAutomatic ? ORDER_STATUS.PROCESSING : ORDER_STATUS.PENDING;

        // ── 6. Create Order ────────────────────────────────────────────────────
        const orderData = {
            _id: orderId,
            userId,
            productId: product._id,
            orderNumber,
            quantity: qty,
            basePriceSnapshot: pricing.basePrice,
            markupPercentageSnapshot: pricing.markupPercentage,
            finalPriceCharged: pricing.finalPrice,
            groupIdSnapshot: pricing.groupId,
            profitUsd: profitUsd,
            unitPrice: pricing.finalPrice,
            totalPrice: String(chargedAmount),   // legacy field — now equals chargedAmount
            walletDeducted,
            creditUsedAmount,
            status: initialStatus,
            executionType: product.executionType,
            customerInput,
            customInputs: customerInput?.values ?? null,
            // ── Provider code snapshot (immutable — cron uses this, not product.provider) ──
            providerCode: providerCode ?? null,
            // ── Currency snapshot ────────────────────────────────────────────
            currency: userCurrency,
            rateSnapshot,
            usdAmount: usdTotalPrice,
            chargedAmount,
        };
        if (idempotencyKey) orderData.idempotencyKey = idempotencyKey;
        if (conversionSequenceAtOrder !== undefined) orderData.currencyConversionSequenceAtOrder = conversionSequenceAtOrder;

        let order;
        try {
            if (session) {
                [order] = await Order.create([orderData], { session });
            } else {
                order = await Order.create(orderData);
            }
        } catch (createErr) {
            if (isOrderIdempotencyDuplicateError(createErr) && idempotencyKey) {
                if (!session) {
                    await refundWalletAtomic({
                        userId,
                        walletDeducted,
                        creditUsedAmount: Number(creditUsedAmount) || 0,
                        reference: orderId,
                        description: `Reversal for duplicate order request: ${product.name} x${qty}`,
                    }).catch((refundErr) => {
                        console.error(`[Order] standalone duplicate compensation failed for ${orderId}:`, refundErr.message);
                    });
                }
                await abortTransactionQuietly(session);
                endSessionQuietly(session);
                const existing = await resolveIdempotentExistingOrder({
                    userId,
                    idempotencyKey,
                    product,
                    quantity: qty,
                    customerInput,
                    providerCode,
                });
                if (!existing) throw createErr;
                return { order: existing, idempotent: true };
            }
            if (!session) {
                await refundWalletAtomic({
                    userId,
                    walletDeducted,
                    creditUsedAmount: Number(creditUsedAmount) || 0,
                    reference: orderId,
                    description: `Reversal for failed order creation: ${product.name} x${qty}`,
                }).catch((refundErr) => {
                    console.error(`[Order] standalone create compensation failed for ${orderId}:`, refundErr.message);
                });
            }
            throw createErr;
        }

        // ── 8. Commit ──────────────────────────────────────────────────────────
        if (session) {
            await require('../../shared/security/securityEvent').write('ORDER_PLACED', 'SUCCESS', { orderId: String(order._id), userId: String(userId) }, session);
            require('../../shared/security/emergency').assertExecutionAllowed();
            await session.commitTransaction();
        }

        await order.populate([{ path: 'productId', select: 'name basePrice executionType providerProduct' }]);

        // ── 9. Audit: AFTER commit — fire-and-forget ───────────────────────────
        const actorId = auditContext?.actorId ?? userId;
        const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.CUSTOMER;
        const ipAddress = auditContext?.ipAddress ?? null;
        const userAgent = auditContext?.userAgent ?? null;

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: ORDER_ACTIONS.CREATED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                userId,
                productId: product._id,
                quantity: qty,
                usdAmount: usdTotalPrice,
                currency: userCurrency,
                rateSnapshot,
                chargedAmount,
                walletDeducted,
                creditUsedAmount,
                basePriceSnapshot: pricing.basePrice,
                markupPercentageSnapshot: pricing.markupPercentage,
                finalPriceCharged: pricing.finalPrice,
                status: initialStatus,
            },
        });

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: WALLET_ACTIONS.DEBIT,
            entityType: ENTITY_TYPES.WALLET,
            entityId: userId,
            metadata: {
                orderId: order._id,
                usdAmount: usdTotalPrice,
                currency: userCurrency,
                rateSnapshot,
                chargedAmount,
                walletDeducted,
                creditUsedAmount,
            },
        });

        // ── 10. Trigger provider fulfillment (fire-and-forget) ──────────────────
        // Always fires for AUTOMATIC products. executeOrder self-resolves the
        // provider adapter if none was pre-resolved, and handles all failures
        // (marks FAILED + refunds the wallet).
        if (!isAutomatic) {
            notifyNewManualOrder(order);
        }

        notifyAdminWhatsAppNewOrder({
            order,
            product,
            customer: userDoc,
            fallbackFields: orderFieldsValues,
        });

        if (isAutomatic) {
            createAuditLog({
                actorId, actorRole, ipAddress, userAgent,
                action: ORDER_ACTIONS.PROCESSING,
                entityType: ENTITY_TYPES.ORDER,
                entityId: order._id,
                metadata: { orderId: order._id.toString(), status: ORDER_STATUS.PROCESSING },
            });

            // Lazy-require to avoid circular dependency issues
            const { executeOrder } = require('./orderFulfillment.service');

            // Fire-and-forget — client gets PROCESSING response immediately.
            // Pass provider if we have one; executeOrder self-resolves if null.
            executeOrder(order._id, provider, auditContext).catch((err) => {
                console.error(`[Order] executeOrder failed for ${order._id}:`, err.message);
            });
        }

        return { order, idempotent: false };

    } catch (err) {
        await abortTransactionQuietly(session);

        if (session && isTransactionUnsupportedError(err) && process.env.NODE_ENV !== 'production') {
            endSessionQuietly(session);
            console.warn('[Order] MongoDB transactions are unavailable; retrying order creation without a session.');
            return _attemptCreateOrder(
                { userId, productId, quantity, idempotencyKey, auditContext, orderFieldsValues, provider, providerCode },
                true,
                true
            );
        }

        if ((err.code === 112 || err.code === 24) && !isRetry) {
            endSessionQuietly(session);
            await new Promise((r) => setTimeout(r, 10));
            return _attemptCreateOrder(
                { userId, productId, quantity, idempotencyKey, auditContext, orderFieldsValues, provider, providerCode },
                true,
                forceStandalone
            );

        }

        throw err;
    } finally {
        endSessionQuietly(session);
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// MARK ORDER AS FAILED (REFUND) — manual admin action
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mark an order as FAILED and issue a REFUND.
 *
 * CROSS-CURRENCY SAFE:
 *   The refund uses order.usdAmount (the USD truth frozen at order time)
 *   and converts it to the user's CURRENT currency rate. This prevents
 *   the bug where a currency change between order and refund causes
 *   the wrong numeric amount to be credited.
 *
 * Double-refund prevention via TWO independent guards:
 *   Guard 1 — status check:    order.status === 'FAILED'  → already failed
 *   Guard 2 — timestamp check: order.refundedAt !== null  → already refunded
 */
const markOrderAsFailed = async (orderId, auditContext = null) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    let session = null;
    try {
        session = await mongoose.startSession();
        session.startTransaction({
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
        });
    } catch (_sessionErr) {
        if (process.env.NODE_ENV === 'production') throw _sessionErr;
        // Standalone MongoDB — transactions unavailable, proceed without session.
        session = null;
    }

    try {
        const order = session
            ? await Order.findById(orderId).session(session)
            : await Order.findById(orderId);
        if (!order) throw new NotFoundError('Order');
        require('../../shared/security/financialReconciliation').assertRefundReconciled(order);

        if (order.status === ORDER_STATUS.FAILED) {
            throw new BusinessRuleError(
                'This order has already been marked as failed.',
                'ORDER_ALREADY_FAILED'
            );
        }

        if (order.refundedAt !== null) {
            throw new BusinessRuleError(
                'A refund has already been issued for this order.',
                'ALREADY_REFUNDED'
            );
        }

        // ── Refund amount — use the EXACT amounts originally deducted ────────
        // NEVER do a live currency conversion here. Exchange rates fluctuate.
        // The user must receive back exactly what was taken from their wallet.
        //
        // Source of truth (frozen at order creation):
        //   walletDeducted   – amount taken from the wallet balance
        //   creditUsedAmount – amount taken from the credit line
        //   chargedAmount    – total (walletDeducted + creditUsed), fallback
        const walletPortion = Number(order.walletDeducted || 0);
        const creditPortion = Number(order.creditUsedAmount || 0);

        // Fallback: if both split fields are 0 but chargedAmount exists,
        // treat chargedAmount as a pure wallet charge (legacy orders).
        const refundWallet = walletPortion > 0 ? walletPortion : Number(order.chargedAmount || 0);
        const refundCredit = creditPortion;
        const totalRefund = refundWallet + refundCredit;

        if (totalRefund <= 0) {
            throw new BusinessRuleError(
                'Order has no charged amount to refund.',
                'NO_REFUNDABLE_AMOUNT'
            );
        }

        // ── Update order status ──────────────────────────────────────────────
        order.status = ORDER_STATUS.FAILED;
        order.failedAt = new Date();
        order.refundedAt = new Date();
        order.refunded = true;
        await order.save(session ? { session } : {});

        // ── Credit the wallet with the exact original amounts ────────────────
        const { transaction: refundTransaction } = await refundWalletAtomic({
            userId: order.userId,
            walletDeducted: refundWallet,
            creditUsedAmount: refundCredit,
            reference: order._id,
            description: `Refund for failed order #${order.orderNumber || order._id} (${totalRefund} ${order.currency || 'USD'})`,
            session: session || undefined,
        });

        await require('../../shared/security/securityEvent').write('ORDER_REFUNDED', 'SUCCESS', { orderId: String(order._id), originalAmount: refundWallet, originalCurrency: order.currency, walletCreditAmount: refundTransaction.amount, walletCreditCurrency: refundTransaction.currency || order.currency }, session, auditContext?.actorId ? { _id: auditContext.actorId, role: auditContext.actorRole } : null);

        if (session) {
            await session.commitTransaction();
        }

        // ── Audit — AFTER commit ─────────────────────────────────────────────
        const actorId = auditContext?.actorId ?? order.userId;
        const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.ADMIN;
        const ipAddress = auditContext?.ipAddress ?? null;
        const userAgent = auditContext?.userAgent ?? null;

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: ORDER_ACTIONS.REFUNDED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                userId: order.userId,
                currency: order.currency,
                walletRefunded: refundWallet,
                creditRefunded: refundCredit,
                totalRefund,
                originalChargedAmount: order.chargedAmount,
                originalWalletDeducted: order.walletDeducted,
            },
        });

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: WALLET_ACTIONS.CREDIT,
            entityType: ENTITY_TYPES.WALLET,
            entityId: order.userId,
            metadata: {
                orderId: order._id,
                orderNumber: order.orderNumber,
                walletRefunded: refundWallet,
                creditRefunded: refundCredit,
                totalRefund,
                currency: order.currency,
            },
        });

        // Notification: fire-and-forget
        notifyOrderFailed(order);

        return order;
    } catch (err) {
        if (session?.inTransaction?.()) {
            await session.abortTransaction();
        }
        if (err.code === 'REFUND_CONVERSION_RECONCILIATION_REQUIRED') await require('../../shared/security/financialEvidenceReview').openRefundHold(orderId);
        throw err;
    } finally {
        try { session?.endSession?.(); } catch (_) { /* already ended */ }
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// PROCESS ORDER REFUND — CANCELED (full) & PARTIAL (proportional)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Process a refund for an order that was CANCELED or PARTIAL.
 *
 * FULL REFUND (remains === 0, status CANCELED):
 *   refundAmount = order.chargedAmount
 *
 * PARTIAL REFUND (remains > 0, status PARTIAL):
 *   refundAmount = Math.floor((remains / order.quantity) * order.chargedAmount)
 *
 * Uses the ORIGINAL chargedAmount (what the user paid at order time) —
 * NOT live USD conversion. If they paid 100 EGP, max refund is 100 EGP.
 *
 * Idempotency: if order.refunded === true, throws ALREADY_REFUNDED.
 *
 * @param {string|ObjectId} orderId
 * @param {number}          remains      - undelivered units (0 = full refund)
 * @param {Object|null}     auditContext - { actorId, actorRole, ipAddress?, userAgent? }
 * @returns {Promise<Order>}
 */
const processOrderRefund = async (orderId, remains = 0, auditContext = null) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    let session = null;
    try {
        session = await mongoose.startSession();
        session.startTransaction({
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
        });
    } catch (_sessionErr) {
        if (process.env.NODE_ENV === 'production') throw _sessionErr;
        // Standalone MongoDB — transactions unavailable, proceed without session.
        session = null;
    }

    try {
        const order = session
            ? await Order.findById(orderId).session(session)
            : await Order.findById(orderId);
        if (!order) throw new NotFoundError('Order');
        require('../../shared/security/financialReconciliation').assertRefundReconciled(order);

        // ── Idempotency guard ────────────────────────────────────────────────
        if (order.refunded === true) {
            throw new BusinessRuleError(
                'A refund has already been issued for this order.',
                'ALREADY_REFUNDED'
            );
        }

        // ── Calculate refund amount ──────────────────────────────────────────
        const chargedAmount = Number(order.chargedAmount || order.walletDeducted || 0);
        if (chargedAmount <= 0) {
            throw new BusinessRuleError(
                'Order has no charged amount to refund.',
                'NO_REFUNDABLE_AMOUNT'
            );
        }

        const remainsCount = Math.max(0, parseInt(remains, 10) || 0);
        const isPartial = remainsCount > 0 && remainsCount < order.quantity;

        let refundAmount;
        if (isPartial) {
            // Proportional refund based on undelivered quantity
            refundAmount = Math.floor((remainsCount / order.quantity) * chargedAmount);
        } else {
            // Full refund
            refundAmount = chargedAmount;
        }

        if (refundAmount <= 0) {
            throw new BusinessRuleError(
                'Calculated refund amount is zero or negative.',
                'INVALID_REFUND_AMOUNT'
            );
        }

        // ── Update order state (before wallet, for idempotency) ──────────────
        order.refunded = true;
        order.refundedAt = new Date();
        if (isPartial) {
            order.remains = remainsCount;
        }
        await order.save(session ? { session } : {});

        // ── Atomic wallet refund ─────────────────────────────────────────────
        const description = isPartial
            ? `Partial refund for Order #${order.orderNumber} (Remains: ${remainsCount}/${order.quantity})`
            : `Full refund for Order #${order.orderNumber}`;

        const { transaction: refundTransaction } = await refundWalletAtomic({
            userId: order.userId,
            walletDeducted: refundAmount,
            creditUsedAmount: 0,
            reference: order._id,
            description,
            session: session || undefined,
        });

        await require('../../shared/security/securityEvent').write('ORDER_REFUNDED', 'SUCCESS', { orderId: String(order._id), originalAmount: refundAmount, originalCurrency: order.currency, walletCreditAmount: refundTransaction.amount, walletCreditCurrency: refundTransaction.currency || order.currency, partial: isPartial }, session, auditContext?.actorId ? { _id: auditContext.actorId, role: auditContext.actorRole } : null);

        if (session) {
            await session.commitTransaction();
        }

        // ── Audit — AFTER commit (fire-and-forget) ──────────────────────────
        const actorId = auditContext?.actorId ?? order.userId;
        const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.SYSTEM;
        const ipAddress = auditContext?.ipAddress ?? null;
        const userAgent = auditContext?.userAgent ?? null;

        const auditAction = isPartial
            ? ORDER_ACTIONS.PARTIAL_REFUNDED
            : ORDER_ACTIONS.REFUNDED;

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: auditAction,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                userId: order.userId,
                orderNumber: order.orderNumber,
                chargedAmount,
                refundAmount,
                remains: remainsCount,
                quantity: order.quantity,
                isPartial,
                currency: order.currency,
            },
        });

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: WALLET_ACTIONS.CREDIT,
            entityType: ENTITY_TYPES.WALLET,
            entityId: order.userId,
            metadata: {
                orderId: order._id,
                orderNumber: order.orderNumber,
                refundAmount,
                currency: order.currency,
                reason: isPartial ? 'PARTIAL_DELIVERY' : 'ORDER_CANCELED',
            },
        });

        return order;

    } catch (err) {
        if (session?.inTransaction?.()) {
            await session.abortTransaction();
        }
        if (err.code === 'REFUND_CONVERSION_RECONCILIATION_REQUIRED') await require('../../shared/security/financialEvidenceReview').openRefundHold(orderId);
        throw err;
    } finally {
        try { session?.endSession?.(); } catch (_) { /* already ended */ }
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// MARK ORDER AS COMPLETED
// ─────────────────────────────────────────────────────────────────────────────

const markOrderAsCompleted = async (orderId, auditContext = null) => {
    require('../../shared/security/emergency').assertExecutionAllowed();
    const order = await Order.findById(orderId);
    if (!order) throw new NotFoundError('Order');

    if (order.status !== ORDER_STATUS.PENDING) {
        throw new BusinessRuleError(
            `Cannot complete an order with status '${order.status}'.`,
            'INVALID_STATUS_TRANSITION'
        );
    }

    order.status = ORDER_STATUS.COMPLETED;
    await order.save();

    const actorId = auditContext?.actorId ?? order.userId;
    const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.ADMIN;
    const ipAddress = auditContext?.ipAddress ?? null;
    const userAgent = auditContext?.userAgent ?? null;

    createAuditLog({
        actorId, actorRole, ipAddress, userAgent,
        action: ADMIN_ACTIONS.ORDER_COMPLETED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            userId: order.userId,
            orderNumber: order.orderNumber,
            previousStatus: ORDER_STATUS.PENDING,
            newStatus: ORDER_STATUS.COMPLETED,
            executionType: order.executionType,
        },
    });

    // Notification: fire-and-forget
    notifyOrderCompleted(order);

    return order;
};

// ─────────────────────────────────────────────────────────────────────────────
// QUERIES
// ─────────────────────────────────────────────────────────────────────────────

const listOrdersForUser = async (userId, { page = 1, limit = 20 } = {}) => {
    const skip = (page - 1) * limit;
    const [orders, total] = await Promise.all([
        Order.find({ userId })
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('productId', 'name basePrice executionType'),
        Order.countDocuments({ userId }),
    ]);
    return { orders, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

const listAllOrders = async ({ page = 1, limit = 20, status } = {}) => {
    const filter = status ? { status } : {};
    const skip = (page - 1) * limit;
    const [orders, total] = await Promise.all([
        Order.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .populate('productId', 'name basePrice')
            .populate('userId', 'name email'),
        Order.countDocuments(filter),
    ]);
    return { orders, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
};

const getOrderById = async (orderId, userId = null) => {
    const filter = { _id: orderId };
    if (userId) filter.userId = userId;

    const order = await Order.findOne(filter)
        .populate('productId', 'name basePrice minQty maxQty executionType')
        .populate('userId', 'name email');

    if (!order) throw new NotFoundError('Order');
    return order;
};

module.exports = {
    createOrder,
    markOrderAsFailed,
    processOrderRefund,
    markOrderAsCompleted,
    listOrdersForUser,
    listAllOrders,
    getOrderById,
    __private: {
        normalizeIdempotencyKey,
        isOrderIdempotencyDuplicateError,
        idempotentRequestMatchesOrder,
    },
};

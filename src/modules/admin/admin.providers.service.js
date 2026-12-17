'use strict';

/**
 * admin.providers.service.js
 *
 * Admin management of Provider documents.
 * Wraps the provider model with business rules + audit.
 */

const { Provider } = require('../providers/provider.model');
const providerDomainService = require('../providers/provider.service');
const { getProviderAdapter } = require('../providers/adapters/adapter.factory');
const { NotFoundError, BusinessRuleError, AppError } = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { ADMIN_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { XENA_PROVIDER_SLUG } = require('../providers/xena.constants');
const { COIN_RECHARGE_PROVIDER_SLUG } = require('../providers/coinRecharge.constants');
const { User } = require('../users/user.model');
const { encryptCredential } = require('../providers/providerCredentialCrypto');

const credentialActor = async (adminId) => {
    const actor = await User.findById(adminId).select('role permissions status deletedAt');
    if (!actor || actor.role !== 'ADMIN' || actor.status !== 'ACTIVE' || actor.deletedAt || !actor.permissions.includes('MANAGE_PROVIDER_CREDENTIALS')) {
        throw new AppError('Explicit provider credential-management permission is required.', 403, 'CREDENTIAL_MANAGEMENT_REQUIRED');
    }
};
const credentialInput = (data) => {
    const values = [data.apiToken, data.apiKey].filter((value) => value != null && String(value).trim() !== '');
    if (values.length !== 1) throw new BusinessRuleError('Provide exactly one replacement provider credential.', 'INVALID_CREDENTIAL_REPLACEMENT');
    return String(values[0]).trim();
};

// ─── List ──────────────────────────────────────────────────────────────────────

const listProviders = async ({ includeInactive = true } = {}) => {
    const filter = { deletedAt: null };
    if (!includeInactive) filter.isActive = true;
    return Provider.find(filter).sort({ name: 1 });
};

// ─── Get one ──────────────────────────────────────────────────────────────────

const getProviderById = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    return provider;
};

// ─── Create ───────────────────────────────────────────────────────────────────

const createProvider = async (data, adminId) => {
    if (data.apiToken != null || data.apiKey != null) throw new BusinessRuleError('Create provider metadata first, then use the dedicated credential operation.', 'CREDENTIAL_ROTATION_ENDPOINT_REQUIRED');
    const provider = await Provider.create({ ...data, isActive: false });

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_CREATED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { name: provider.name, slug: provider.slug, baseUrl: provider.baseUrl },
    });

    return provider;
};

// ─── Update ───────────────────────────────────────────────────────────────────

const updateProvider = async (id, data, adminId) => {
    if (data.apiToken != null || data.apiKey != null || data.credentialVersion != null) throw new BusinessRuleError('Credential changes require the dedicated credential operation.', 'CREDENTIAL_ROTATION_ENDPOINT_REQUIRED');
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');

    const before = {
        name: provider.name,
        slug: provider.slug,
        baseUrl: provider.baseUrl,
        isActive: provider.isActive,
        syncInterval: provider.syncInterval,
        supportedFeatures: provider.supportedFeatures,
        adapterType: provider.adapterType || null,
        credentialsConfigured: Boolean(provider.apiToken || provider.apiKey),
    };
    const { name, slug, adapterType, baseUrl, isActive, syncInterval, supportedFeatures } = data;

    if (name !== undefined) provider.name = name;
    if (slug !== undefined) provider.slug = slug;
    if (adapterType !== undefined) provider.adapterType = adapterType;
    if (baseUrl !== undefined) provider.baseUrl = baseUrl;
    if (isActive === true && !(provider.apiToken || provider.apiKey)) throw new BusinessRuleError('Configure a provider credential before activation.', 'PROVIDER_CREDENTIAL_REQUIRED');
    if (isActive !== undefined) provider.isActive = isActive;
    if (syncInterval !== undefined) provider.syncInterval = syncInterval;
    if (supportedFeatures !== undefined) provider.supportedFeatures = supportedFeatures;

    await provider.save();

    const after = {
        name: provider.name,
        slug: provider.slug,
        baseUrl: provider.baseUrl,
        isActive: provider.isActive,
        syncInterval: provider.syncInterval,
        supportedFeatures: provider.supportedFeatures,
        adapterType: provider.adapterType || null,
        credentialsConfigured: Boolean(provider.apiToken || provider.apiKey),
    };

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_UPDATED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { before, after },
    });

    return provider;
};

const rotateCredential = async (id, data, adminId) => {
    await credentialActor(adminId);
    const credential = credentialInput(data);
    const expected = Number(data.expectedCredentialVersion);
    if (!Number.isSafeInteger(expected) || expected < 0) throw new BusinessRuleError('A credential generation is required.', 'INVALID_CREDENTIAL_VERSION');
    const provider = await Provider.findById(id).select('+apiToken +apiKey');
    if (!provider) throw new NotFoundError('Provider');
    const actual = Number(provider.credentialVersion || 0);
    if (actual !== expected) throw new AppError('Provider credentials changed; reload before replacing them.', 409, 'CREDENTIAL_VERSION_CONFLICT');
    const encrypted = encryptCredential(credential, provider.baseUrl);
    const result = await Provider.collection.findOneAndUpdate(
        { _id: provider._id, baseUrl: provider.baseUrl, ...(actual === 0 ? { $or: [{ credentialVersion: 0 }, { credentialVersion: { $exists: false } }] } : { credentialVersion: actual }) },
        { $set: { apiToken: encrypted, apiKey: null, credentialVersion: actual + 1, credentialUpdatedAt: new Date() } },
        { returnDocument: 'after' }
    );
    // MongoDB driver versions may return either a ModifyResult or the document.
    const rotated = result?.value ?? result;
    if (!rotated || !rotated._id) throw new AppError('Provider credentials changed; reload before replacing them.', 409, 'CREDENTIAL_VERSION_CONFLICT');
    createAuditLog({ actorId: adminId, actorRole: ACTOR_ROLES.ADMIN, action: ADMIN_ACTIONS.PROVIDER_UPDATED, entityType: ENTITY_TYPES.PROVIDER, entityId: provider._id, metadata: { credentialRotated: true, credentialVersion: actual + 1 } });
    return Provider.hydrate(rotated);
};

// ─── Safe Delete ──────────────────────────────────────────────────────────────

const deleteProvider = async (id, adminId) => {
    const { provider, detachedProducts } = await providerDomainService.deleteProvider(id);

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_DELETED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { name: provider.name, detachedProducts },
    });

    return { ...provider.toObject(), detachedProducts };
};

// ─── Toggle Active ────────────────────────────────────────────────────────────

const toggleProvider = async (id, adminId) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');

    if (!provider.isActive && !(provider.apiToken || provider.apiKey)) throw new BusinessRuleError('Configure a provider credential before activation.', 'PROVIDER_CREDENTIAL_REQUIRED');
    provider.isActive = !provider.isActive;
    await provider.save();

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_TOGGLED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { name: provider.name, isActive: provider.isActive },
    });

    return provider;
};

// ─── Get Provider Balance ─────────────────────────────────────────────────────

const getProviderBalance = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');

    const adapter = getProviderAdapter(provider, { strict: true });
    let balance;
    try {
        balance = await adapter.getBalance();
    } catch (err) {
        if (err?.name === 'XenaApiError' || String(err?.code || '').startsWith('XENA_')) {
            throw new AppError(
                err.message || 'Xena balance request failed.',
                err.statusCode || 502,
                err.code || 'XENA_BALANCE_ERROR'
            );
        }
        throw err;
    }

    if (String(provider.slug || '').trim().toLowerCase() === XENA_PROVIDER_SLUG) {
        return {
            provider: provider.name,
            balance: balance?.balance ?? null,
            currency: balance?.currency ?? null,
            checkedAt: balance?.checkedAt ?? null,
            requestId: balance?.requestId ?? null,
            source: balance?.source ?? 'xena_live',
        };
    }

    if (String(provider.slug || '').trim().toLowerCase() === COIN_RECHARGE_PROVIDER_SLUG) {
        return {
            provider: provider.name,
            balance: balance?.balance ?? null,
            unit: balance?.unit ?? 'coins',
            currency: null,
            checkedAt: balance?.checkedAt ?? null,
            source: balance?.source ?? 'coin_recharge_live',
        };
    }

    return { provider: provider.name, balance };
};

// Evidence only: this endpoint is deliberately never used by fulfillment,
// polling, reconciliation, refunds, or retries.
const getCoinRechargeHistory = async (id, page = 1) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (String(provider.slug || '').trim().toLowerCase() !== COIN_RECHARGE_PROVIDER_SLUG) {
        throw new BusinessRuleError('Transaction history is unavailable for this provider.', 'HISTORY_UNSUPPORTED');
    }
    const adapter = getProviderAdapter(provider, { strict: true });
    const history = await adapter.getTransactionHistory({ page: Number(page) || 1 });
    return { provider: provider.name, evidenceOnly: true, ...history };
};

// ─── Get Provider Products (live from API) ─────────────────────────────────────

const getProviderLiveProducts = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');

    const adapter = getProviderAdapter(provider, { strict: true });
    const products = await adapter.getProducts();
    return { provider: provider.name, count: products.length, products };
};

// ─── Test Provider Connection ─────────────────────────────────────────────────

/**
 * Ping the provider API to verify credentials and connectivity.
 * Uses getBalance() as a lightweight health-check call.
 * Wraps in a timeout to prevent hanging if the provider is unresponsive.
 */
const testProviderConnection = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');

    const adapter = getProviderAdapter(provider, { strict: true });
    const startTime = Date.now();

    try {
        // Use a 10-second timeout to prevent indefinite hanging
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Connection timed out after 10 seconds')), 10000)
        );
        await Promise.race([adapter.getBalance(), timeoutPromise]);

        const latency = Date.now() - startTime;
        return {
            success: true,
            provider: provider.name,
            latencyMs: latency,
            message: `Connection successful (${latency}ms)`,
            testedAt: new Date().toISOString(),
        };
    } catch (err) {
        const latency = Date.now() - startTime;
        return {
            success: false,
            provider: provider.name,
            latencyMs: latency,
            message: err.message || 'Connection failed',
            testedAt: new Date().toISOString(),
        };
    }
};

// ─── Get Single Product Price (live from provider API) ────────────────────────

/**
 * Fetch a single product's live price from the provider.
 * Calls getProducts() and filters by externalProductId.
 */
const getProductPrice = async (providerId, externalProductId) => {
    const provider = await Provider.findById(providerId);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');

    const adapter = getProviderAdapter(provider, { strict: true });

    try {
        const products = await adapter.getProducts();
        const product = products.find(
            (p) => String(p.externalProductId) === String(externalProductId)
        );

        if (!product) {
            return {
                found: false,
                provider: provider.name,
                externalProductId,
                rawPrice: null,
                message: 'Product not found in provider catalog',
            };
        }

        return {
            found: true,
            provider: provider.name,
            externalProductId: product.externalProductId,
            rawName: product.rawName,
            rawPrice: product.rawPrice,
            isActive: product.isActive,
        };
    } catch (err) {
        throw new BusinessRuleError(
            `Failed to fetch price from provider: ${err.message}`,
            'PROVIDER_API_ERROR'
        );
    }
};

// ─── Check Provider Order (Debug) ─────────────────────────────────────────────

/**
 * Hit the provider adapter's checkOrder() directly and return the result
 * with unified status. Used by the admin debug/testing modal.
 *
 * Error handling / DLQ:
 *   - Network timeouts, 401/403, 404 → graceful failure with HOLD status
 *   - Other errors → re-thrown so the controller returns an error response
 */
const checkProviderOrder = async (id, orderId) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');
    if (!orderId) throw new BusinessRuleError('orderId query parameter is required.', 'MISSING_ORDER_ID');

    const adapter = getProviderAdapter(provider, { strict: true });

    try {
        const result = await adapter.checkOrder(orderId);

        return {
            provider: provider.name,
            orderId,
            ...result,
        };

    } catch (err) {
        const httpStatus = err.statusCode ?? err.response?.status;
        const errMsg = err.message || 'Unknown error';



        // Determine if this is a DLQ-worthy error (needs manual review)
        const isTimeout = err.code === 'ECONNABORTED' || /timeout/i.test(errMsg);
        const isAuthError = httpStatus === 401 || httpStatus === 403;
        const isNotFound = httpStatus === 404;
        const needsDLQ = isTimeout || isAuthError || isNotFound;

        return {
            provider: provider.name,
            orderId,
            providerOrderId: null,
            providerStatus: null,
            unifiedStatus: 'HOLD',
            rawResponse: { error: errMsg, httpStatus },
            // DLQ metadata — frontend can use this to show a warning
            dlq: needsDLQ,
            dlqReason: isTimeout ? 'TIMEOUT'
                : isAuthError ? 'AUTH_ERROR'
                : isNotFound ? 'ORDER_NOT_FOUND'
                : 'PROVIDER_ERROR',
            errorMessage: errMsg,
        };
    }
};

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
    getCoinRechargeHistory,
};

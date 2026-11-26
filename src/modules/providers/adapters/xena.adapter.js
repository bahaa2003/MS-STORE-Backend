'use strict';

const axios = require('../../../shared/security/supplierHttp');
const crypto = require('crypto');
const { BaseProviderAdapter } = require('./base.adapter');
const {
    XENA_BASE_URL,
    XENA_DYNAMIC_PRODUCT_ID,
    XENA_DYNAMIC_PRODUCT_NAME,
    XENA_CONNECTION_STATUS,
    XENA_RECHARGE_STATUS,
} = require('../xena.constants');

const DEFAULT_TIMEOUT_MS = parseInt(process.env.XENA_API_TIMEOUT_MS ?? '20000', 10);
const DEFAULT_STATUS_CONCURRENCY = parseInt(process.env.XENA_STATUS_CHECK_CONCURRENCY ?? '3', 10);
const TARGET_UID_RE = /^\d+$/;
const DECIMAL_SCALAR_RE = /^[+-]?(?:\d+|\d+\.\d+|\.\d+)$/;

const isPositiveSafeInteger = (value) => (
    Number.isSafeInteger(Number(value))
    && Number(value) > 0
    && String(Number(value)) === String(value).trim()
);

const sanitizeErrorBody = (body) => {
    const upstream = body?.error ?? body ?? {};
    return {
        code: upstream.code ?? body?.code ?? null,
        message: upstream.message ?? body?.message ?? null,
        requestId: upstream.requestId ?? body?.requestId ?? null,
    };
};

class XenaApiError extends Error {
    constructor(message, { statusCode = null, code = null, requestId = null, retryable = false, uncertain = false } = {}) {
        super(message);
        this.name = 'XenaApiError';
        this.statusCode = statusCode;
        this.code = code;
        this.requestId = requestId;
        this.retryable = retryable;
        this.uncertain = uncertain;
    }
}

const mapRechargeStatus = (status) => {
    switch (String(status ?? '').toLowerCase()) {
        case XENA_RECHARGE_STATUS.SUCCEEDED:
            return { providerStatus: 'Completed', outcomeUncertain: false };
        case XENA_RECHARGE_STATUS.FAILED:
            return { providerStatus: 'Failed', outcomeUncertain: false };
        case XENA_RECHARGE_STATUS.UNKNOWN:
            return { providerStatus: 'Unknown', outcomeUncertain: true };
        case XENA_RECHARGE_STATUS.PROCESSING:
        default:
            return { providerStatus: 'Pending', outcomeUncertain: false };
    }
};

const normalizeOpaqueRechargeId = (value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'object') return null;
    const id = String(value).trim();
    return id.length > 0 ? id : null;
};

const getRechargePayloadSource = (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { source: {}, wrapper: payload };
    }
    const data = payload.data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
        return { source: data, wrapper: payload };
    }
    return { source: payload, wrapper: payload };
};

const extractXenaRechargeId = (payload) => {
    const { source, wrapper } = getRechargePayloadSource(payload);
    return normalizeOpaqueRechargeId(source.id)
        || normalizeOpaqueRechargeId(source.rechargeId)
        || normalizeOpaqueRechargeId(wrapper?.id)
        || normalizeOpaqueRechargeId(wrapper?.rechargeId);
};

const extractXenaRechargeStatus = (payload) => {
    const { source, wrapper } = getRechargePayloadSource(payload);
    return source.status ?? wrapper?.status ?? XENA_RECHARGE_STATUS.PROCESSING;
};

const extractXenaRequestId = (payload) => {
    const { source, wrapper } = getRechargePayloadSource(payload);
    return source.requestId ?? wrapper?.requestId ?? null;
};

const sanitizeRechargeResponse = (payload, { idempotencyKey = null, requestHash = null, outcomeUncertain = false, missingId = false } = {}) => {
    const { source, wrapper } = getRechargePayloadSource(payload);
    return {
        id: normalizeOpaqueRechargeId(source.id) || normalizeOpaqueRechargeId(wrapper?.id),
        rechargeId: normalizeOpaqueRechargeId(source.rechargeId) || normalizeOpaqueRechargeId(wrapper?.rechargeId),
        status: source.status ?? wrapper?.status ?? null,
        errorCode: source.errorCode ?? wrapper?.errorCode ?? null,
        errorMessage: source.errorMessage ?? wrapper?.errorMessage ?? null,
        providerMessage: source.providerMessage ?? wrapper?.providerMessage ?? null,
        requestId: source.requestId ?? wrapper?.requestId ?? null,
        idempotencyKey,
        requestHash,
        outcomeUncertain,
        code: missingId ? 'XENA_RECHARGE_ID_MISSING' : (source.code ?? wrapper?.code ?? null),
    };
};

const normalizeBalanceScalar = (value) => {
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return null;
        return String(value);
    }

    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed || trimmed === '[object Object]' || !DECIMAL_SCALAR_RE.test(trimmed)) return null;
        const numeric = Number(trimmed);
        if (!Number.isFinite(numeric)) return null;
        return trimmed;
    }

    return null;
};

const extractBalancePayload = (payload) => {
    const sources = [
        payload,
        payload?.balance,
        payload?.data,
        payload?.data?.balance,
    ];

    for (const source of sources) {
        const balance = normalizeBalanceScalar(source);
        if (balance !== null) {
            const currency = typeof payload?.currency === 'string'
                ? payload.currency.trim()
                : (typeof payload?.data?.currency === 'string' ? payload.data.currency.trim() : null);
            return { balance, currency: currency || null };
        }
    }

    throw new XenaApiError('Malformed Xena balance response.', {
        statusCode: 502,
        code: 'XENA_INVALID_BALANCE_RESPONSE',
    });
};

const normalizeTargetUserPayload = (payload, fallbackUid) => {
    const source = payload?.data?.user ?? payload?.data?.target ?? payload?.data ?? payload?.user ?? payload?.target ?? payload;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
        throw new XenaApiError('Malformed Xena target verification response.', {
            statusCode: 502,
            code: 'XENA_INVALID_TARGET_RESPONSE',
        });
    }

    const hasReturnedUid = source.uid !== undefined || source.targetUid !== undefined;
    const explicitValid = source.valid === true || payload?.valid === true || payload?.data?.valid === true;
    const explicitInvalid = source.valid === false || payload?.valid === false || payload?.data?.valid === false;
    if (!hasReturnedUid && !explicitValid && !explicitInvalid) {
        throw new XenaApiError('Malformed Xena target verification response.', {
            statusCode: 502,
            code: 'XENA_INVALID_TARGET_RESPONSE',
        });
    }

    const uid = String(source.uid ?? source.targetUid ?? fallbackUid ?? '').trim();
    if (!uid || !TARGET_UID_RE.test(uid) || uid.length > 50) {
        throw new XenaApiError('Malformed Xena target verification response.', {
            statusCode: 502,
            code: 'XENA_INVALID_TARGET_RESPONSE',
        });
    }

    const valid = explicitInvalid ? false : true;

    return {
        uid,
        targetUid: uid,
        nickname: typeof source.nickname === 'string' ? source.nickname.trim() : null,
        avatar: typeof source.avatar === 'string' ? source.avatar.trim() : null,
        country: typeof source.country === 'string' ? source.country.trim() : null,
        valid,
        requestId: payload?.requestId ?? payload?.data?.requestId ?? null,
    };
};

const buildClient = (baseURL, token, timeoutMs) => {
    const client = axios.create({
        baseURL: baseURL || XENA_BASE_URL,
        timeout: timeoutMs || DEFAULT_TIMEOUT_MS,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
        },
    });

    client.interceptors.response.use(
        (res) => res,
        (err) => {
            const statusCode = err.response?.status ?? null;
            const safeBody = sanitizeErrorBody(err.response?.data);
            const code = safeBody.code || err.code || 'XENA_REQUEST_FAILED';
            const retryable = statusCode === 429 || statusCode >= 500
                || ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND'].includes(err.code);
            const uncertain = err.code === 'ECONNABORTED'
                || err.code === 'ETIMEDOUT'
                || statusCode === 429
                || statusCode === 502
                || statusCode === 503
                || statusCode === 504;

            return Promise.reject(new XenaApiError(
                `[Xena] HTTP ${statusCode ?? 'NETWORK'}: ${code}`,
                {
                    statusCode,
                    code,
                    requestId: safeBody.requestId,
                    retryable,
                    uncertain,
                }
            ));
        }
    );

    return client;
};

class XenaRechargeAdapter extends BaseProviderAdapter {
    constructor(provider, options = {}) {
        super(provider, options);
        const token = this._resolveToken();
        if (!provider.baseUrl) throw new Error('[Xena] provider.baseUrl is required');
        if (!token) throw new Error('[Xena] client API key is required');

        this._client = options.client || buildClient(provider.baseUrl, token, options.timeoutMs);
        this._statusConcurrency = Math.max(1, parseInt(options.statusConcurrency ?? DEFAULT_STATUS_CONCURRENCY, 10));
    }

    get _configProduct() {
        return this.provider.xenaConfig?.product ?? {};
    }

    _hasCompleteProductConfig() {
        const p = this._configProduct;
        return p.isActive === true
            && p.unitPrice != null
            && Number(p.unitPrice) > 0
            && Number.isSafeInteger(Number(p.minAmount))
            && Number.isSafeInteger(Number(p.maxAmount))
            && Number(p.minAmount) > 0
            && Number(p.maxAmount) >= Number(p.minAmount);
    }

    async getProducts() {
        const p = this._configProduct;
        const configured = this._hasCompleteProductConfig();

        return [
            this._validateDTO({
                externalProductId: p.externalProductId || XENA_DYNAMIC_PRODUCT_ID,
                rawName: p.name || XENA_DYNAMIC_PRODUCT_NAME,
                rawPrice: configured ? String(p.unitPrice) : '0',
                minQty: configured ? Number(p.minAmount) : 1,
                maxQty: configured ? Number(p.maxAmount) : 1,
                isActive: configured,
                rawPayload: {
                    type: 'dynamic_recharge',
                    source: 'provider_configuration',
                    amountMode: 'quantity',
                    configurationComplete: configured,
                },
            }),
        ];
    }

    async testConnection() {
        const status = await this.getConnection();
        return {
            success: status.status === XENA_CONNECTION_STATUS.CONNECTED,
            status: status.status,
            checkedAt: new Date().toISOString(),
        };
    }

    async challengeConnection({ connectionId = null, displayName, username, password }) {
        const body = {
            displayName,
            username,
            password,
        };
        if (connectionId) body.connectionId = connectionId;

        const { data } = await this._client.post('/v1/connections/challenge', body);
        return {
            connectionId: data?.data?.connectionId,
            status: data?.data?.status,
            expiresAt: data?.data?.expiresAt ?? null,
            requestId: data?.requestId ?? null,
        };
    }

    async verifyConnection({ connectionId, code }) {
        const { data } = await this._client.post('/v1/connections/verify', { connectionId, code });
        return {
            connectionId: data?.data?.connectionId,
            status: data?.data?.status,
            requestId: data?.requestId ?? null,
        };
    }

    async getConnection(connectionId = null) {
        const resolvedConnectionId = connectionId || this.provider.xenaConfig?.connectionId;
        if (!resolvedConnectionId) throw new XenaApiError('Missing Xena connectionId', { code: 'XENA_CONNECTION_REQUIRED' });
        const { data } = await this._client.get(`/v1/connections/${encodeURIComponent(resolvedConnectionId)}`);
        return {
            connectionId: data.connectionId,
            displayName: data.displayName ?? null,
            maskedUsername: data.username ?? null,
            status: data.status,
            expiresAt: data.expiresAt ?? data.connectionExpiresAt ?? null,
            connectionExpiresAt: data.connectionExpiresAt ?? data.expiresAt ?? null,
            tokenExpiresAt: data.tokenExpiresAt ?? null,
            lastErrorCode: data.lastErrorCode ?? null,
            lastErrorMessage: data.lastErrorMessage ?? null,
            createdAt: data.createdAt ?? null,
            updatedAt: data.updatedAt ?? null,
        };
    }

    async verifyTargetUser({ connectionId = null, targetUid }) {
        const resolvedConnectionId = connectionId || this.provider.xenaConfig?.connectionId;
        const uid = String(targetUid ?? '').trim();
        if (!resolvedConnectionId) throw new XenaApiError('Missing Xena connectionId', { code: 'XENA_CONNECTION_REQUIRED' });
        if (!TARGET_UID_RE.test(uid) || uid.length > 50) {
            throw new XenaApiError('Invalid Xena target UID', { statusCode: 400, code: 'INVALID_TARGET_UID' });
        }

        const { data } = await this._client.get(
            `/v1/connections/${encodeURIComponent(resolvedConnectionId)}/users/${encodeURIComponent(uid)}`
        );
        return normalizeTargetUserPayload(data, uid);
    }

    async getBalance(connectionId = null) {
        const resolvedConnectionId = connectionId || this.provider.xenaConfig?.connectionId;
        if (!resolvedConnectionId) throw new XenaApiError('Missing Xena connectionId', { code: 'XENA_CONNECTION_REQUIRED' });
        const { data } = await this._client.get(`/v1/connections/${encodeURIComponent(resolvedConnectionId)}/balance`);
        const normalized = extractBalancePayload(data);
        return {
            balance: normalized.balance,
            currency: normalized.currency,
            source: 'xena_live',
            checkedAt: new Date().toISOString(),
            requestId: data?.requestId ?? null,
        };
    }

    _buildRechargeBody(params) {
        const connectionId = this.provider.xenaConfig?.connectionId;
        const targetUid = String(params.targetUid ?? params.target_uid ?? '').trim();
        const amount = Number(params.amount ?? params.quantity);
        const clientReference = String(params.clientReference ?? params.referenceId ?? params.orderId ?? '').slice(0, 100);

        if (!connectionId) throw new XenaApiError('Missing Xena connectionId', { code: 'XENA_CONNECTION_REQUIRED' });
        if (!TARGET_UID_RE.test(targetUid) || targetUid.length > 50) {
            throw new XenaApiError('Invalid Xena target UID', { statusCode: 400, code: 'INVALID_TARGET_UID' });
        }
        if (!Number.isSafeInteger(amount) || amount <= 0) {
            throw new XenaApiError('Invalid Xena amount', { statusCode: 400, code: 'INVALID_AMOUNT' });
        }
        if (!clientReference) {
            throw new XenaApiError('Missing Xena clientReference', { statusCode: 400, code: 'MISSING_CLIENT_REFERENCE' });
        }

        return { connectionId, targetUid, amount, clientReference };
    }

    _buildIdempotencyKey(params, body) {
        const supplied = params.idempotencyKey || params.providerIdempotencyKey;
        if (supplied) return String(supplied).slice(0, 150);
        const stableSeed = params.orderId || params.referenceId || body.clientReference;
        const digest = crypto.createHash('sha256')
            .update(JSON.stringify({ stableSeed, body }))
            .digest('hex')
            .slice(0, 32);
        return `xena-${digest}`;
    }

    async placeOrder(params) {
        let body;
        let idempotencyKey;
        try {
            body = this._buildRechargeBody(params);
            idempotencyKey = this._buildIdempotencyKey(params, body);
        } catch (err) {
            return {
                success: false,
                providerOrderId: null,
                providerStatus: 'Failed',
                rawResponse: { code: err.code || 'XENA_LOCAL_VALIDATION_FAILED' },
                errorMessage: err.message,
            };
        }

        try {
            const { data } = await this._client.post('/v1/recharges', body, {
                headers: { 'Idempotency-Key': idempotencyKey },
            });
            const providerOrderId = extractXenaRechargeId(data);
            const rechargeStatus = extractXenaRechargeStatus(data);
            const normalizedRechargeStatus = String(rechargeStatus ?? '').toLowerCase();
            const mapped = mapRechargeStatus(rechargeStatus);
            const requestHash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
            const missingId = !providerOrderId && normalizedRechargeStatus !== XENA_RECHARGE_STATUS.FAILED;
            const outcomeUncertain = mapped.outcomeUncertain || missingId;
            return {
                success: normalizedRechargeStatus !== XENA_RECHARGE_STATUS.FAILED,
                providerOrderId,
                providerStatus: mapped.providerStatus,
                rawResponse: sanitizeRechargeResponse(data, {
                    idempotencyKey,
                    requestHash,
                    outcomeUncertain,
                    missingId,
                }),
                errorMessage: data?.data?.errorMessage ?? data?.errorMessage ?? null,
                outcomeUncertain,
                retryable: rechargeStatus === XENA_RECHARGE_STATUS.PROCESSING || outcomeUncertain,
                requestId: extractXenaRequestId(data),
                errorCode: missingId
                    ? 'XENA_RECHARGE_ID_MISSING'
                    : (data?.data?.errorCode ?? data?.errorCode ?? null),
                requestHash,
            };
        } catch (err) {
            if (err.uncertain || err.retryable) {
                return {
                    success: true,
                    providerOrderId: null,
                    providerStatus: 'Pending',
                    rawResponse: {
                        code: err.code,
                        requestId: err.requestId ?? null,
                        retryable: err.retryable === true,
                        outcomeUncertain: err.uncertain === true,
                        idempotencyKey,
                        requestHash: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'),
                    },
                    errorMessage: null,
                    outcomeUncertain: err.uncertain === true,
                    retryable: true,
                    requestId: err.requestId ?? null,
                    errorCode: err.code ?? null,
                    requestHash: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'),
                };
            }

            return {
                success: false,
                providerOrderId: null,
                providerStatus: 'Failed',
                rawResponse: { code: err.code, requestId: err.requestId ?? null },
                errorMessage: err.message,
                requestId: err.requestId ?? null,
                errorCode: err.code ?? null,
            };
        }
    }

    async checkOrder(orderId) {
        const { data } = await this._client.get(`/v1/recharges/${encodeURIComponent(orderId)}`);
        const providerOrderId = extractXenaRechargeId(data) || normalizeOpaqueRechargeId(orderId);
        const rechargeStatus = extractXenaRechargeStatus(data);
        const mapped = mapRechargeStatus(rechargeStatus);
        return {
            providerOrderId,
            providerStatus: mapped.providerStatus,
            rawResponse: sanitizeRechargeResponse(data, {
                outcomeUncertain: mapped.outcomeUncertain,
            }),
            outcomeUncertain: mapped.outcomeUncertain,
            requestId: extractXenaRequestId(data),
            errorCode: data?.data?.errorCode ?? data?.errorCode ?? null,
        };
    }

    async getOrderStatus(orderId) {
        return this.checkOrder(orderId);
    }

    async checkOrders(orderIds) {
        const ids = Array.isArray(orderIds) ? orderIds : [];
        const results = [];
        let index = 0;

        const worker = async () => {
            while (index < ids.length) {
                const current = index++;
                results[current] = await this.checkOrder(ids[current]);
            }
        };

        const workers = Array.from(
            { length: Math.min(this._statusConcurrency, ids.length) },
            () => worker()
        );
        await Promise.all(workers);
        return results;
    }
}

module.exports = {
    XenaRechargeAdapter,
    XenaApiError,
    TARGET_UID_RE,
    isPositiveSafeInteger,
    mapRechargeStatus,
    extractXenaRechargeId,
    extractXenaRechargeStatus,
    sanitizeRechargeResponse,
    normalizeBalanceScalar,
    extractBalancePayload,
    normalizeTargetUserPayload,
};

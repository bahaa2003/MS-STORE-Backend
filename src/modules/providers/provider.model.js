'use strict';

const mongoose = require('mongoose');
const {
    encryptCredential,
    decryptCredential,
} = require('./providerCredentialCrypto');

const XENA_CONNECTION_STATUSES = Object.freeze([
    'pending',
    'verification_required',
    'connected',
    'reauthentication_required',
    'disabled',
]);

/**
 * Provider — an external data source that supplies raw product inventory.
 *
 * Layer 1 of the 3-layer architecture:
 *   Provider → ProviderProduct → Product
 *
 * Each provider has its own HTTP API adapter. The sync engine calls the
 * adapter and writes raw data into ProviderProducts. Admins then
 * cherry-pick which raw products to expose as platform Products.
 */
const providerSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Provider name is required'],
            trim: true,
            unique: true,
            minlength: [2, 'Provider name must be at least 2 characters'],
            maxlength: [100, 'Provider name cannot exceed 100 characters'],
        },

        /**
         * URL-safe identifier, e.g. "royal-crown".
         * Auto-generated from name if not supplied.
         * Used as adapter registry key.
         */
        slug: {
            type: String,
            trim: true,
            unique: true,
            sparse: true,
            lowercase: true,
        },

        // Optional explicit adapter selection. Existing slug/name lookup remains
        // supported for every configured Ms-Store provider.
        adapterType: {
            type: String,
            trim: true,
            lowercase: true,
            default: null,
        },

        /**
         * Base URL of the provider's API.
         * The adapter uses this as the root for all HTTP calls.
         */
        baseUrl: {
            type: String,
            required: [true, 'baseUrl is required'],
            trim: true,
        },

        /**
         * Primary API token / key for this provider.
         * Encrypted at rest by the provider credential keyring.
         * Aliased as apiKey for backward compatibility with existing code.
         */
        apiToken: {
            type: String,
            trim: true,
            default: null,
        },

        /**
         * @deprecated — kept for backward compatibility, maps to apiToken.
         */
        apiKey: {
            type: String,
            trim: true,
            default: null,
        },

        // Monotonic version used by the dedicated credential rotation endpoint
        // for compare-and-set updates. It is safe to expose as metadata only.
        credentialVersion: { type: Number, default: 0, min: 0 },
        credentialUpdatedAt: { type: Date, default: null },

        isActive: {
            type: Boolean,
            default: true,
        },

        /**
         * How often (in minutes) the scheduler should sync this provider.
         * 0 = never sync automatically (manual-only).
         */
        syncInterval: {
            type: Number,
            default: 60,
            min: [0, 'syncInterval cannot be negative'],
        },

        /**
         * List of feature strings this provider supports.
         * Examples: ['placeOrder', 'checkOrder', 'checkOrdersBatch', 'fetchProducts']
         * Used by the adapter factory to validate capabilities before calling.
         */
        supportedFeatures: {
            type: [String],
            default: [],
        },

        // Independent synthetic configuration for the non-idempotent coin
        // recharge supplier.  It deliberately does not share Xena's config.
        coinRechargeConfig: {
            product: {
                externalProductId: { type: String, trim: true, default: 'coin-recharge-dynamic' },
                name: { type: String, trim: true, default: 'Dynamic Coin Recharge', maxlength: 200 },
                unitPrice: { type: String, default: null, get: (v) => v != null ? String(v) : null, set: (v) => v != null && v !== '' ? String(v) : null },
                minCoins: { type: Number, default: null, validate: { validator: (v) => v == null || (Number.isSafeInteger(v) && v > 0), message: 'coinRecharge minCoins must be a positive safe integer' } },
                maxCoins: { type: Number, default: null, validate: { validator: function (v) { const min = this?.coinRechargeConfig?.product?.minCoins; return v == null || (Number.isSafeInteger(v) && v > 0 && (min == null || v >= min)); }, message: 'coinRecharge maxCoins must be a positive safe integer >= minCoins' } },
                isActive: { type: Boolean, default: false },
            },
        },

        xenaConfig: {
            connectionId: { type: String, trim: true, default: null },
            connectionStatus: {
                type: String,
                enum: XENA_CONNECTION_STATUSES,
                default: 'pending',
            },
            connectionExpiresAt: { type: Date, default: null },
            tokenExpiresAt: { type: Date, default: null },
            displayName: {
                type: String,
                trim: true,
                default: null,
                maxlength: [100, 'Xena displayName cannot exceed 100 characters'],
            },
            maskedUsername: {
                type: String,
                trim: true,
                default: null,
                maxlength: [200, 'Xena maskedUsername cannot exceed 200 characters'],
            },
            lastErrorCode: {
                type: String,
                trim: true,
                default: null,
                maxlength: [100, 'Xena lastErrorCode cannot exceed 100 characters'],
            },
            lastErrorMessage: {
                type: String,
                trim: true,
                default: null,
                maxlength: [500, 'Xena lastErrorMessage cannot exceed 500 characters'],
            },
            lastCheckedAt: { type: Date, default: null },
            product: {
                externalProductId: {
                    type: String,
                    trim: true,
                    default: 'xena-dynamic-recharge',
                },
                name: {
                    type: String,
                    trim: true,
                    default: 'Xena Dynamic Recharge (Any Amount)',
                    maxlength: [200, 'Xena product name cannot exceed 200 characters'],
                },
                unitPrice: {
                    type: String,
                    default: null,
                    get: (v) => v != null ? String(v) : null,
                    set: (v) => v != null && v !== '' ? String(v) : null,
                },
                minAmount: {
                    type: Number,
                    default: null,
                    validate: {
                        validator: (v) => v == null || (Number.isSafeInteger(v) && v > 0),
                        message: 'Xena minAmount must be a positive safe integer',
                    },
                },
                maxAmount: {
                    type: Number,
                    default: null,
                    validate: {
                        validator: function (v) {
                            if (v == null) return true;
                            if (!Number.isSafeInteger(v) || v <= 0) return false;
                            const min = this?.xenaConfig?.product?.minAmount;
                            return min == null || v >= min;
                        },
                        message: 'Xena maxAmount must be a positive safe integer >= minAmount',
                    },
                },
                isActive: { type: Boolean, default: false },
            },
        },

        /** Soft-delete timestamp. Null = not deleted. */
        deletedAt: {
            type: Date,
            default: null,
        },
    },
    {
        timestamps: true,
    }
);

// ─── Virtuals ──────────────────────────────────────────────────────────────────

/**
 * effectiveToken — resolves apiToken → apiKey for backward compatibility.
 * Always use this in adapters instead of reading either field directly.
 */
providerSchema.virtual('effectiveToken').get(function () {
    const token = this.apiToken || this.apiKey || null;
    const field = this.apiToken ? 'apiToken' : 'apiKey';
    return token ? decryptCredential(token, this.baseUrl, { providerId: this._id, field }) : null;
});

const encryptProviderSecrets = function () {
    if (this.isModified('apiKey') && this.apiKey) {
        if (this.isModified('apiToken') && this.apiToken && this.apiToken !== this.apiKey) throw new Error('Submit one replacement provider credential alias only.');
        this.apiToken = this.apiKey;
        this.apiKey = null;
    }
    if (this.isModified('apiToken') && this.apiToken) {
        // The compatible v2 writer deliberately ignores the v3-only context.
        // Existing production and rollback code can decrypt this envelope.
        this.apiToken = encryptCredential(this.apiToken, this.baseUrl, { providerId: this._id, field: 'apiToken' });
        this.apiKey = null;
        this.credentialVersion = Number(this.credentialVersion || 0) + 1;
        this.credentialUpdatedAt = new Date();
    }
};

// ─── Pre-save: auto-generate slug ───────────────────────────────────────────────

providerSchema.pre('save', function (next) {
    if (!this.slug && this.name) {
        this.slug = this.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    }
    if (this.adapterType) this.adapterType = String(this.adapterType).trim().toLowerCase() || null;
    if (this.isNew || this.isModified('baseUrl')) require('../../shared/security/supplierHttp').trustedDestination(this.baseUrl);
    if (!this.isNew && this.isModified('baseUrl') && !(this.isModified('apiToken') || this.isModified('apiKey'))) throw new Error('Destination changes require replacement credentials.');
    encryptProviderSecrets.call(this);
    next();
});

const hasSensitiveUpdate = (value) => value && typeof value === 'object' && Object.entries(value).some(([key, nested]) =>
    ['baseUrl', 'apiToken', 'apiKey'].includes(key.split('.')[0]) || hasSensitiveUpdate(nested));
for (const operation of ['findOneAndUpdate', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndReplace']) providerSchema.pre(operation, function (next) {
    if (hasSensitiveUpdate(this.getUpdate())) throw new Error('Sensitive provider updates require document save and replacement credentials.');
    next();
});
providerSchema.pre('findOneAndUpdate', function (next) {
    const update = this.getUpdate() || {};
    const target = update.$set || update;
    if (['baseUrl', 'apiToken', 'apiKey'].some((key) => Object.prototype.hasOwnProperty.call(target, key))) throw new Error('Sensitive provider updates require document save and replacement credentials.');

    if (Object.prototype.hasOwnProperty.call(target, 'adapterType')) {
        target.adapterType = target.adapterType ? String(target.adapterType).trim().toLowerCase() : null;
    }

    if (update.$set) update.$set = target;
    else this.setUpdate(target);
    next();
});

const stripProviderSecrets = (_doc, ret) => {
    const hasCredential = Boolean(ret.apiToken || ret.apiKey);
    delete ret.apiToken;
    delete ret.apiKey;
    delete ret.effectiveToken;
    if (ret.xenaConfig && typeof ret.xenaConfig === 'object') {
        delete ret.xenaConfig.connectionId;
    }
    ret.credentialsConfigured = hasCredential;
    return ret;
};

providerSchema.set('toJSON', {
    virtuals: false,
    transform: stripProviderSecrets,
});

providerSchema.set('toObject', {
    virtuals: false,
    transform: stripProviderSecrets,
});

// ─── Indexes ──────────────────────────────────────────────────────────────────

providerSchema.index({ isActive: 1 });

for (const operation of ['find', 'findOne', 'findOneAndUpdate']) {
    providerSchema.post(operation, function redactLeanSecrets(result) {
        if (this.mongooseOptions().lean) for (const row of (Array.isArray(result) ? result : [result])) if (row) stripProviderSecrets(null, row);
    });
}
const Provider = mongoose.model('Provider', providerSchema);

module.exports = { Provider };

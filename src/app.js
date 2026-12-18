'use strict';

require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const compression = require('compression');

const config = require('./config/config');
const globalErrorHandler = require('./shared/errors/errorHandler');
const { AppError } = require('./shared/errors/AppError');
const { apiLimiter, compatApiLimiter } = require('./shared/middlewares/rateLimiter');

// ── Module Routers ────────────────────────────────────────────────────────────
const authRoutes = require('./modules/auth/auth.routes');
const maintenanceRoutes = require('./modules/maintenance/maintenance.routes');
const maintenanceGate = require('./shared/middlewares/maintenanceGate');
const publicThemeRoutes = require('./modules/theme/theme.routes');
const adminThemeRoutes = require('./modules/theme/platform.routes');
const userRoutes = require('./modules/users/user.routes');
const groupRoutes = require('./modules/groups/group.routes');
const productRoutes = require('./modules/products/product.routes');
const orderRoutes = require('./modules/orders/order.routes');
const walletRoutes = require('./modules/wallet/wallet.routes');
const auditRoutes = require('./modules/audit/audit.routes');
const depositRoutes = require('./modules/deposits/deposit.routes');
const providerRoutes = require('./modules/providers/provider.routes');
const adminCatalogRoutes = require('./modules/admin/admin.catalog.routes');
const adminSettingsService = require('./modules/admin/admin.settings.service');
const whatsappRoutes = require('./modules/whatsapp/whatsapp.routes');
const adminRoutes = require('./modules/admin/admin.routes');    // ← dashboard router
const meRoutes = require('./modules/me/me.routes');          // ← user panel
const targetRoutes = require('./modules/targets/target.routes'); // ← target coin purchases
const notificationRoutes = require('./modules/notifications/notification.routes'); // ← notifications
const currencyRoutes = require('./modules/currency/currency.routes');
const clientCompatRoutes = require('./modules/clientCompat/clientCompat.routes');
const uploadRoutes = require('./shared/routes/upload.routes');
const path = require('path');
// Seed only outside explicit local-safe production inspection mode.
require('./shared/startup/defaultSettingsSeed').startDefaultSettingsSeed();


const app = express();
app.set('trust proxy', process.env.TRUSTED_PROXY_CIDRS ? process.env.TRUSTED_PROXY_CIDRS.split(',').map((v) => v.trim()) : false);
app.use(require('./shared/security/requestContext').middleware);

// ── Security Middlewares ──────────────────────────────────────────────────────
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
}));
// ── Compression ───────────────────────────────────────────────────────────────
// gzip/deflate for text responses. Authentication endpoints are excluded so no
// credential-bearing body is ever compressed (BREACH-style hardening); images
// and other already-compressed types are skipped by the default filter.
app.use(compression({
    threshold: 1024,
    filter: (req, res) => {
        if (/^\/(?:api\/auth|api\/me\/security|client\/api)(?:\/|$)/.test(req.path)) return false;
        return compression.filter(req, res);
    },
}));

// ── CORS ──────────────────────────────────────────────────────────────────────
const getAllowedOrigins = () => {
    if (config.env === 'production') {
        const raw = process.env.ALLOWED_ORIGINS;
        if (!raw || !raw.trim()) {
            throw new Error(
                '[SECURITY] ALLOWED_ORIGINS env var is not set. ' +
                'Refusing to start in production with open CORS. ' +
                'Set ALLOWED_ORIGINS to a comma-separated list of allowed origins.'
            );
        }
        return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
    // Credentialed OAuth handoff must work in local/staging browsers too.
    return String(process.env.ALLOWED_ORIGINS || config.frontend.url).split(',').map((value) => value.trim()).filter(Boolean);
};

app.use(
    cors({
        origin: getAllowedOrigins(),
        methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
        credentials: true,
        // Browser clients need retry guidance for deliberate authentication
        // throttling. This exposes only a standard numeric response header;
        // allowed origins remain unchanged.
        exposedHeaders: ['Retry-After'],
    })
);

// ── Request Parsing ───────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: false, limit: '10mb' }));
app.use((req, res, next) => {
    const dangerous = (value) => value && typeof value === 'object' && Object.entries(value).some(([key, nested]) => key.startsWith('$') || key.includes('.') || ['__proto__', 'prototype', 'constructor'].includes(key) || dangerous(nested));
    if (dangerous(req.body) || dangerous(req.query)) return next(new AppError('Unsafe input keys.', 400, 'INVALID_INPUT_KEYS'));
    next();
});
app.use((req, res, next) => {
    const currencyChange = req.method === 'PATCH' && /^\/api\/admin\/users\/[a-fA-F0-9]{24}\/currency\/?$/.test(req.path); // owner decision: not frozen
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.path.startsWith('/api/auth/') && !currencyChange) {
        try { require('./shared/security/emergency').assertExecutionAllowed(); } catch (error) { return next(error); }
    }
    next();
});

// ── Logging ───────────────────────────────────────────────────────────────────
if (config.env !== 'test') {
    app.use(morgan(':method :status :response-time ms'));
}

// ── Static Files ──────────────────────────────────────────────────────────────
// Serve uploaded files (deposit receipts, etc.) from /uploads
const uploadStaticOptions = { setHeaders: (res, file) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    if (/\.(svg|pdf)$/i.test(file)) res.setHeader('Content-Disposition', 'attachment');
} };
for (const category of ['deposits', 'targets', 'referral-payout-receipts', 'sub-agent-proofs']) app.use(`/uploads/${category}`,
    require('./shared/middlewares/authenticate'), require('./shared/security/privateUploads')(category),
    express.static(path.join(__dirname, '..', 'uploads', category), uploadStaticOptions));
// Separate public roots prevent normalized/encoded path aliases from reaching
// private receipts through an unguarded catch-all static mount.
// Catalogue images get unique, never-reused names (timestamp + random), so they
// are safe to cache for a year. Avatars are personal, so they are cached by the
// user's own browser only ('private'): a shared CDN/proxy must never keep them.
const publicAssetOptions = { ...uploadStaticOptions, maxAge: '365d', immutable: true };
const avatarOptions = { setHeaders: (res, file) => {
    uploadStaticOptions.setHeaders(res, file);
    res.setHeader('Cache-Control', 'private, max-age=86400');
} };
app.use('/uploads/avatars', express.static(path.join(__dirname, '..', 'uploads', 'avatars'), avatarOptions));
for (const category of ['products', 'categories', 'payments', 'target-apps', 'themes']) app.use(`/uploads/${category}`,
    express.static(path.join(__dirname, '..', 'uploads', category), publicAssetOptions));

// ── Passport (OAuth strategies) ───────────────────────────────────────────────
// Only initialize when Google credentials are configured.
// Tests and environments without GOOGLE_CLIENT_ID skip this safely.
if (config.google.clientId && config.google.clientSecret) {
    const passport = require('./config/google.strategy');
    app.use(passport.initialize());
}

// ── Health Check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
    res.status(200).json({
        success: true,
        status: 'healthy',
        environment: config.env,
        timestamp: new Date().toISOString(),
    });
});

// ── API Routes ────────────────────────────────────────────────────────────────
const API_PREFIX = '/api';

// API responses are per-user or volatile: never let a shared cache keep them.
// A route that sets its own Cache-Control keeps it (this only fills the gap).
app.use(API_PREFIX, (req, res, next) => {
    if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'private, no-store');
    next();
});

// Apply general rate limiter to all API routes (500 req / 15 min per IP)
// Compatibility routes need their own numeric rate-limit contract. Exclude
// only that subpath from the normal limiter; all established APIs are intact.
app.use(API_PREFIX, (req, res, next) => {
    if (req.path === '/client/api' || req.path.startsWith('/client/api/')) return next();
    return apiLimiter(req, res, next);
});
app.use('/client/api', compatApiLimiter, maintenanceGate, clientCompatRoutes);

// Keep the status endpoint reachable so administrators can always switch maintenance off.
app.use(`${API_PREFIX}/maintenance`, maintenanceRoutes);
app.use(`${API_PREFIX}/theme`, publicThemeRoutes);
app.use(API_PREFIX, maintenanceGate);

app.use(`${API_PREFIX}/auth`, authRoutes);
app.use(`${API_PREFIX}/users`, userRoutes);
app.use(`${API_PREFIX}/groups`, groupRoutes);
app.use(`${API_PREFIX}/products`, productRoutes);
app.use(`${API_PREFIX}/orders`, orderRoutes);
app.use(`${API_PREFIX}/wallet`, walletRoutes);
app.use(`${API_PREFIX}/audit`, auditRoutes);
app.use(`${API_PREFIX}/deposits`, depositRoutes);
app.use(`${API_PREFIX}/providers`, providerRoutes);
app.use(`${API_PREFIX}/client/api`, compatApiLimiter, maintenanceGate, clientCompatRoutes);

// ── User Panel ─────────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/me`, meRoutes);
app.use(`${API_PREFIX}/me/targets`, targetRoutes);
app.use(`${API_PREFIX}/me/notifications`, notificationRoutes);

// ── Public Categories (no auth required — used by storefront/guest pages) ─────
app.get(`${API_PREFIX}/categories`, async (req, res) => {
    try {
        const categorySvc = require('./modules/categories/category.service');
        const categories = await categorySvc.listCategories({ includeInactive: false });
        res.json({ success: true, message: 'Categories retrieved', data: { categories } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load categories' });
    }
});

// ── Public Currencies (no auth required — used by registration page) ──────────
app.get(`${API_PREFIX}/currencies/active`, async (req, res) => {
    try {
        const { Currency } = require('./modules/currency/currency.model');
        const currencies = await Currency.find({ isActive: true })
            .select('code name symbol platformRate')
            .sort({ code: 1 });
        res.json({ success: true, message: 'Active currencies', data: { currencies } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load currencies' });
    }
});

// ── Public Payment Settings (no auth required — used by customer deposit pages) ─
app.get(`${API_PREFIX}/settings/payment`, async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        const paymentSettings = await adminSettingsService.getPaymentSettings();
        res.json({
            success: true,
            message: 'Payment settings',
            data: paymentSettings,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load payment settings' });
    }
});

// ── Public Catalog (no auth — showcase only, ALL pricing stripped) ─────────────
app.get(`${API_PREFIX}/public/catalog`, async (req, res) => {
    try {
        const { Category } = require('./modules/categories/category.model');
        const { Product } = require('./modules/products/product.model');

        const [categories, products] = await Promise.all([
            Category.find({ isActive: true })
                .select('name nameAr image slug sortOrder parentCategory')
                .sort({ sortOrder: 1 })
                .lean(),
            Product.find({ isActive: true, deletedAt: null })
                .select('name description image category displayOrder minQty maxQty orderFields')
                .sort({ displayOrder: 1 })
                .lean(),
        ]);

        // Double-check: strip any financial field that might leak via virtuals or getters
        const safeProducts = products.map((p) => ({
            _id: p._id,
            name: p.name,
            description: p.description || null,
            image: p.image || null,
            category: p.category || null,
            displayOrder: p.displayOrder || 0,
            minQty: p.minQty || 1,
            maxQty: p.maxQty || 999,
        }));

        res.json({
            success: true,
            message: 'Public catalog',
            data: { categories, products: safeProducts },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load public catalog' });
    }
});

// ── Admin Routes ──────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/admin/theme`, adminThemeRoutes);
app.use(`${API_PREFIX}/admin/product-recovery`, require('./modules/admin/productRecovery.routes'));
app.use(`${API_PREFIX}/admin`, adminRoutes);
app.use(`${API_PREFIX}/admin`, adminCatalogRoutes);
app.use(`${API_PREFIX}/admin/whatsapp`, whatsappRoutes);
app.use(`${API_PREFIX}/admin/currencies`, currencyRoutes);

// ── Generic Upload ────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/upload`, uploadRoutes);


// ── 404 Handler ────────────────────────────────────────────────────────────────
// Express 5 uses path-to-regexp v8 – use middleware (not app.all) for catch-all
app.use((req, res, next) => {
    next(new AppError(`Route '${req.originalUrl}' not found on this server.`, 404, 'ROUTE_NOT_FOUND'));
});

// ── Global Error Handler (must be last) ───────────────────────────────────────
app.use(globalErrorHandler);

module.exports = app;

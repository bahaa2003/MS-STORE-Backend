'use strict';

const { Router } = require('express');
const rateLimit = require('express-rate-limit');
const fs = require('fs/promises');
const sharp = require('sharp');
const authenticate = require('../../shared/middlewares/authenticate');
const authorize = require('../../shared/middlewares/authorize');
const catchAsync = require('../../shared/utils/catchAsync');
const { sendSuccess } = require('../../shared/utils/apiResponse');
const { createUpload } = require('../../shared/middlewares/upload');
const { BusinessRuleError } = require('../../shared/errors/AppError');
const service = require('./theme.service');
const { createAuditLog } = require('../audit/audit.service');
const { ADMIN_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');

const router = Router();
router.use(authenticate, authorize('ADMIN'));

const publishLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 60, standardHeaders: 'draft-8',
    legacyHeaders: false, message: { success: false, code: 'THEME_RATE_LIMIT', message: 'Too many theme publishes.' } });
const mediaLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20 });

const audit = (req, type, metadata = {}) => createAuditLog({
    actorId: req.user._id, actorRole: ACTOR_ROLES.ADMIN, action: ADMIN_ACTIONS.SETTING_UPDATED,
    entityType: ENTITY_TYPES.SETTING, entityId: req.user._id, ipAddress: req.ip, userAgent: req.get('User-Agent'),
    metadata: { type, ...metadata },
});

router.get('/settings', catchAsync(async (_req, res) => sendSuccess(res, await service.settings())));
router.get('/presets', (_req, res) => sendSuccess(res, { presets: service.presets(), allowed: service.allowed }));
router.post('/preview/validate', catchAsync(async (req, res) => sendSuccess(res,
    { configuration: service.validateTheme(req.body) }, 'Theme is valid')));
router.post('/draft', catchAsync(async (req, res) => sendSuccess(res,
    await service.saveDraft(req.user._id, req.body), 'Draft saved')));
router.post('/draft/reset', catchAsync(async (_req, res) => sendSuccess(res,
    await service.resetDraft(), 'Draft reset')));
router.post('/reset-default', publishLimit, catchAsync(async (req, res) => {
    const result = await service.resetToDefault();
    audit(req, 'THEME_RESET_DEFAULT');
    return sendSuccess(res, result, 'Default appearance restored');
}));
router.post('/publish', publishLimit, catchAsync(async (req, res) => {
    const result = await service.publish(req.user._id, req.body);
    audit(req, 'THEME_PUBLISHED', { version: result?.version });
    return sendSuccess(res, result, 'Theme published');
}));
router.post('/restore', publishLimit, catchAsync(async (req, res) => {
    const result = await service.restore(req.user._id, req.body?.version);
    audit(req, 'THEME_RESTORED', { version: req.body?.version });
    return sendSuccess(res, result, 'Theme restored');
}));
router.post('/restore-draft', catchAsync(async (req, res) => sendSuccess(res,
    await service.restoreToDraft(Number(req.body?.version)), 'Theme version loaded as draft')));
router.get('/history', catchAsync(async (req, res) => sendSuccess(res,
    await service.history(Number(req.query.page || 1)))));

// Every theme feature is free in MS STORE; these keep the editor's status calls working.
const freeState = catchAsync(async (_req, res) => {
    const state = await service.getStatus();
    return sendSuccess(res, { eligibility: state.eligibility, plan: service.plan, plans: service.plans,
        checkoutAvailable: false, allFeaturesFree: true, manualPayment: { available: false } });
});
router.get('/entitlement', freeState);
router.get('/subscription', freeState);
router.get('/subscription/payment-status', (_req, res) => sendSuccess(res, { items: [], allFeaturesFree: true }));
router.get('/subscription/review-queue', (_req, res) => sendSuccess(res, { items: [], allFeaturesFree: true }));

router.post('/media/upload', mediaLimit, (req, res, next) => {
    createUpload('themes').single('image')(req, res, async (error) => {
        if (error) return next(error);
        if (!req.file) return next(new BusinessRuleError('An image is required.', 'MISSING_FILE'));
        try {
            const metadata = await sharp(req.file.path).metadata();
            if (req.file.size > 5 * 1024 * 1024 || !metadata.width || !metadata.height
                || metadata.width < 128 || metadata.height < 128
                || metadata.width > 6000 || metadata.height > 6000) {
                throw new BusinessRuleError('Image must be 128–6000 pixels and at most 5 MB.', 'INVALID_THEME_IMAGE');
            }
            return sendSuccess(res, { path: `/uploads/themes/${req.file.filename}` }, 'Theme image uploaded');
        } catch (validationError) {
            await fs.unlink(req.file.path).catch(() => undefined);
            return next(validationError.code ? validationError : new BusinessRuleError('Invalid image file.', 'INVALID_THEME_IMAGE'));
        }
    });
});

module.exports = router;

'use strict';

const mongoose = require('mongoose');
const { ThemeSettings, ThemeHistory } = require('./theme.model');
const { validateTheme, safeTheme, preset, allowed, assertPlanAllows, FREE_PRESETS, PRO_PRESETS } = require('./theme.validation');
const { AppError, NotFoundError } = require('../../shared/errors/AppError');

const COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
const SCOPE_KEY = 'main';
const plans = Object.freeze({ FREE: { id: 'FREE', name: 'Platform Theme · Free', amountMinor: 0, currency: null, recurring: false } });
const plan = plans.FREE;

const freeHistoryQuery = { scopeKey: SCOPE_KEY, $or: [{ planId: 'FREE' }, { planId: { $exists: false } }] };

function eligibility(settings, _subscription = null, _now = new Date(), freeChangesUsed = 0) {
    return { plan: 'FREE', canPublish: true, unlimited: true, freeChangesUsed, freeChangesRemaining: null,
        lastSuccessfulPublishAt: settings?.lastSuccessfulPublishAt || null, nextFreeEditAt: null, remainingMs: 0, subscription: null };
}

async function getStatus() {
    const now = new Date();
    const [settings, freeChangesUsed] = await Promise.all([
        ThemeSettings.findOne({ scopeKey: SCOPE_KEY }).lean(), ThemeHistory.countDocuments({ scopeKey: SCOPE_KEY }),
    ]);
    return { settings, eligibility: eligibility(settings, null, now, freeChangesUsed) };
}

async function settings() {
    const state = await getStatus();
    return { published: safeTheme(state.settings?.published), draft: state.settings?.draft ? safeTheme(state.settings.draft) : null,
        version: state.settings?.version || 0, eligibility: state.eligibility, plan, plans };
}

async function published() {
    const record = await ThemeSettings.findOne({ scopeKey: SCOPE_KEY }).select('published version updatedAt').lean();
    return { published: record?.published ? safeTheme(record.published) : null,
        version: record?.version || 0, updatedAt: record?.updatedAt || null };
}

async function saveDraft(_actorId, value) {
    const theme = validateTheme(value);
    const record = await ThemeSettings.findOneAndUpdate({ scopeKey: SCOPE_KEY },
        { $set: { draft: theme }, $setOnInsert: { scopeKey: SCOPE_KEY } }, { upsert: true, new: true, runValidators: true });
    return { draft: safeTheme(record.draft) };
}

async function resetDraft() {
    await ThemeSettings.updateOne({ scopeKey: SCOPE_KEY }, { $set: { draft: null } });
    return { draft: null };
}

async function resetToDefault() {
    const record = await ThemeSettings.findOneAndUpdate({ scopeKey: SCOPE_KEY },
        { $set: { published: null, draft: null, lastSuccessfulPublishAt: new Date() }, $inc: { version: 1, writeLock: 1 }, $setOnInsert: { scopeKey: SCOPE_KEY } },
        { upsert: true, new: true, runValidators: true });
    return { published: null, version: record.version };
}

async function publish(actorId, value, operation = 'PUBLISH') {
    const theme = validateTheme(value);
    for (let attempt = 0; attempt < 4; attempt++) {
        const session = await mongoose.startSession();
        try {
            let result;
            await session.withTransaction(async () => {
                // One platform document serializes every administrator's publishes.
                const record = await ThemeSettings.findOneAndUpdate({ scopeKey: SCOPE_KEY },
                    { $inc: { writeLock: 1 }, $setOnInsert: { scopeKey: SCOPE_KEY } },
                    { upsert: true, new: true, session });
                const now = new Date();
                const freeChangesUsed = await ThemeHistory.countDocuments({ scopeKey: SCOPE_KEY }).session(session);
                const access = eligibility(record, null, now, freeChangesUsed);
                assertPlanAllows(theme, 'FREE');
                const version = record.version + 1;
                await ThemeSettings.updateOne({ _id: record._id },
                    { $set: { published: theme, draft: null, lastSuccessfulPublishAt: now, version } }, { session });
                await ThemeHistory.create([{ scopeKey: SCOPE_KEY, actorId, configuration: theme, version,
                    operation, planId: 'FREE', publishedAt: now }], { session });
                result = { published: theme, version, publishedAt: now, eligibility: eligibility({
                    ...record.toObject(), lastSuccessfulPublishAt: now }, null, now, freeChangesUsed + 1) };
            });
            return result;
        } catch (error) {
            if (attempt < 3 && (error.hasErrorLabel?.('TransientTransactionError') || error.code === 11000)) continue;
            throw error;
        } finally { await session.endSession(); }
    }
}

async function restore(actorId, version) {
    if (!Number.isSafeInteger(version) || version < 1) throw new NotFoundError('Theme version');
    const record = await ThemeHistory.findOne({ scopeKey: SCOPE_KEY, version }).lean();
    if (!record) throw new NotFoundError('Theme version');
    return publish(actorId, record.configuration, 'RESTORE');
}

async function restoreToDraft(version) {
    if (!Number.isSafeInteger(version) || version < 1) throw new NotFoundError('Theme version');
    const record = await ThemeHistory.findOne({ scopeKey: SCOPE_KEY, version }).lean();
    if (!record) throw new NotFoundError('Theme version');
    return saveDraft(null, record.configuration);
}

async function history(page = 1) {
    const safePage = Number.isSafeInteger(page) && page > 0 ? Math.min(page, 10000) : 1;
    const rows = await ThemeHistory.find({ scopeKey: SCOPE_KEY }).sort({ version: -1 }).skip((safePage - 1) * 20).limit(20).lean();
    return { items: rows, page: safePage };
}

function presets() {
    return [...new Set([...FREE_PRESETS, ...PRO_PRESETS])].map((id) => ({ id, tier: 'FREE', configuration: preset(id) }));
}

module.exports = { settings, published, getStatus, saveDraft, resetDraft, resetToDefault, publish, restore, restoreToDraft, history, presets,
    validateTheme, eligibility, plan, plans, allowed, SCOPE_KEY };

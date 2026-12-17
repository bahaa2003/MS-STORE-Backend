'use strict';
const { User } = require('../../modules/users/user.model');
const { AuthorizationError } = require('../errors/AppError');
const financialFields = ['walletBalance', 'creditLimit', 'creditUsed', 'balance', 'coins', 'currentBalance', 'currency'];
const accountConfirmationFields = ['status', 'verified'];
const authorizeMutation = async (actorId, targetId, permission, data = {}, adminOnly = false) => {
    const actor = await User.findById(actorId).select('role permissions status deletedAt');
    if (!actor || actor.status !== 'ACTIVE' || actor.deletedAt || !['ADMIN', 'SUPERVISOR'].includes(actor.role)) throw new AuthorizationError();
    if (actor.role === 'ADMIN') return;
    if (adminOnly || !actor.permissions.includes(permission) || ['role', 'permissions', 'isApiEnabled'].some(key => Object.hasOwn(data, key))) throw new AuthorizationError();
    if (financialFields.some(key => Object.hasOwn(data, key)) && !actor.permissions.includes('MANAGE_WALLET')) throw new AuthorizationError();
    if (accountConfirmationFields.some(key => Object.hasOwn(data, key)) && !actor.permissions.includes('CONFIRM_ACCOUNTS')) throw new AuthorizationError();
    const target = await User.findById(targetId).select('role');
    if (target && target.role !== 'CUSTOMER') throw new AuthorizationError('Supervisors may modify customer accounts only.');
};
// Explicit route mounting supplies the account ID; no URL-regex authorization.
const customerTarget = async (req, res, next) => {
    try {
        if (!['GET', 'HEAD'].includes(req.method) && req.user.role === 'SUPERVISOR' && /^[a-f\d]{24}$/i.test(req.params.id)) {
            const target = await User.findById(req.params.id).select('role');
            if (target && target.role !== 'CUSTOMER') throw new AuthorizationError('Supervisors may modify customer accounts only.');
            if (financialFields.some(key => Object.hasOwn(req.body, key)) && !req.user.permissions.includes('MANAGE_WALLET')) throw new AuthorizationError();
            if (accountConfirmationFields.some(key => Object.hasOwn(req.body, key)) && !req.user.permissions.includes('CONFIRM_ACCOUNTS')) throw new AuthorizationError();
            if (['role', 'permissions', 'isApiEnabled'].some(key => Object.hasOwn(req.body, key))) throw new AuthorizationError();
        }
        next();
    } catch (error) { next(error); }
};
const recent = (req, res, next) => {
    try {
        const url = req.originalUrl.split('?')[0];

        const routineRead =
            ['GET', 'HEAD'].includes(req.method) &&
            (
                /^\/api\/admin\/providers\/?$/.test(url) ||
                /^\/api\/admin\/providers\/[a-f0-9]{24}\/balance\/?$/i.test(url) ||
                /^\/api\/admin\/wallets\/?$/.test(url) ||
                /^\/api\/admin\/wallets\/[a-f0-9]{24}\/?$/i.test(url) ||
                /^\/api\/admin\/wallets\/[a-f0-9]{24}\/transactions\/?$/i.test(url)
            );

        if (require('./routinePolicy').isRoutine(req)) return next();

        require('./privileged').recent(req);
        next();
    } catch (error) {
        next(error);
    }
};
module.exports = { authorizeMutation, customerTarget, recent };

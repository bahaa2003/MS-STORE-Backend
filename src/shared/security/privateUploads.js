'use strict';
const { AuthorizationError, NotFoundError } = require('../errors/AppError');
module.exports = (kind) => async (req, res, next) => {
    try {
        if (!/^\/[a-zA-Z0-9._-]+$/.test(req.path)) throw new NotFoundError('File');
        const asset = `/uploads/${kind}${req.path}`;
        const model = kind === 'deposits' ? require('../../modules/deposits/deposit.model').DepositRequest : require('../../modules/targets/target.model').TargetOrder;
        const field = kind === 'deposits' ? 'receiptImage' : 'screenshotProof';
        const permission = kind === 'deposits' ? 'MANAGE_DEPOSITS' : 'MANAGE_TARGETS';
        const record = await model.findOne({ [field]: { $in: [asset, asset.slice(1)] } }).select('userId');
        if (!record) throw new NotFoundError('File');
        if (String(record.userId) !== String(req.user._id) && req.user.role !== 'ADMIN'
            && !(req.user.role === 'SUPERVISOR' && req.user.permissions.includes(permission))) throw new AuthorizationError();
        res.set('Cache-Control', 'private, no-store');
        next();
    } catch (error) { next(error); }
};

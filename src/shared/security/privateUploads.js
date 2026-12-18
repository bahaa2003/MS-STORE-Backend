'use strict';
const { AuthorizationError, NotFoundError } = require('../errors/AppError');
module.exports = (kind) => async (req, res, next) => {
    try {
        if (!/^\/[a-zA-Z0-9._-]+$/.test(req.path)) throw new NotFoundError('File');
        const asset = `/uploads/${kind}${req.path}`;
        const config = {
            deposits: [() => require('../../modules/deposits/deposit.model').DepositRequest, 'receiptImage', 'MANAGE_DEPOSITS'],
            targets: [() => require('../../modules/targets/target.model').TargetOrder, 'screenshotProof', 'MANAGE_TARGETS'],
            'sub-agent-proofs': [() => require('../../modules/subAgentRequests/subAgentRequest.model').SubAgentRequest, 'proofPath', 'MANAGE_USERS'],
            'referral-payout-receipts': [() => require('../../modules/referralPayouts/referralPayout.model').ReferralPayout, 'paymentProofPath', 'MANAGE_WALLET'],
        }[kind];
        if (!config) throw new NotFoundError('File');
        const model = config[0]();
        const field = config[1];
        const permission = config[2];
        const record = await model.findOne({ [field]: { $in: [asset, asset.slice(1)] } }).select('userId');
        if (!record) throw new NotFoundError('File');
        if (String(record.userId) !== String(req.user._id) && req.user.role !== 'ADMIN'
            && !(req.user.role === 'SUPERVISOR' && req.user.permissions.includes(permission))) throw new AuthorizationError();
        res.set('Cache-Control', 'private, no-store');
        next();
    } catch (error) { next(error); }
};

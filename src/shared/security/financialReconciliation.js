'use strict';
const { BusinessRuleError } = require('../errors/AppError');
const assertRefundReconciled = order => {
    if (order.providerOutcome === 'uncertain' || (order.providerDispatchStartedAt && order.providerOutcome !== 'definite')) {
        throw new BusinessRuleError('Supplier outcome requires reconciliation before refund.', 'RECONCILIATION_REQUIRED');
    }
};
module.exports = { assertRefundReconciled };

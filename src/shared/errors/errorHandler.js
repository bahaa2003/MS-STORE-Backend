'use strict';

const { AppError } = require('./AppError');
const config = require('../../config/config');

/**
 * Handle Mongoose CastError (invalid ObjectId etc.)
 */
const handleCastError = (err) =>
    new AppError(`Invalid ${err.path}: ${err.value}`, 400, 'INVALID_ID');

/**
 * Handle Mongoose duplicate key error
 */
const handleDuplicateKeyError = (err) => {
    const isIdempotencyIndex = (
        err?.index === 'unique_user_idempotency_key'
        || String(err?.message || err?.errmsg || '').includes('unique_user_idempotency_key')
        || (err?.keyPattern?.userId === 1 && err?.keyPattern?.idempotencyKey === 1)
    );

    if (isIdempotencyIndex) {
        return new AppError(
            'This purchase key has already been used for a different request.',
            409,
            'IDEMPOTENCY_KEY_REUSED'
        );
    }

    const keyValue = err.keyValue || {};
    const field = Object.keys(keyValue)[0] || 'unknown';
    const value = keyValue[field];
    return new AppError(
        `Duplicate value for field '${field}': '${value}'. Please use a different value.`,
        409,
        'DUPLICATE_KEY'
    );
};

/**
 * Handle Mongoose validation errors
 */
const handleValidationError = (err) => {
    const errors = Object.values(err.errors).map((el) => ({
        field: el.path,
        message: el.message,
    }));
    const appError = new AppError('Validation failed', 400, 'VALIDATION_ERROR');
    appError.errors = errors;
    return appError;
};

/**
 * Handle JWT errors
 */
const handleJWTError = () =>
    new AppError('Invalid token. Please log in again.', 401, 'INVALID_TOKEN');

const handleJWTExpiredError = () =>
    new AppError('Your token has expired. Please log in again.', 401, 'TOKEN_EXPIRED');

/**
 * Send error response in development (full stack trace)
 */
const sendErrorDev = (err, res) => {
    res.status(err.statusCode).json({
        success: false,
        code: err.code,
        message: err.message,
        ...(err.sessionInvalid === true ? { sessionInvalid: true } : {}),
        errors: err.errors || undefined,
        stack: err.stack,
    });
};

/**
 * Send error response in production (safe, no leak)
 */
const sendErrorProd = (err, res, diagnostic) => {
    if (err.isOperational) {
        // Known, safe-to-expose error
        return res.status(err.statusCode).json({
            success: false,
            code: err.code,
            message: err.message,
            ...(err.sessionInvalid === true ? { sessionInvalid: true } : {}),
            errors: err.errors || undefined,
        });
    }

    // Unknown programming error → don't leak details
    console.error('[ERROR] Unhandled application error', diagnostic);
    return res.status(500).json({
        success: false,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Something went wrong. Please try again later.',
    });
};

/**
 * Global error handling middleware
 */
const globalErrorHandler = (err, req, res, next) => {
    err.statusCode = err.statusCode || 500;
    require('../security/securityEvent').write('REQUEST_REJECTED', 'FAILURE', { status: err.statusCode, code: err.code || err.name }).catch(require('../security/securityEvent').failClosed);

    let error = { ...err, message: err.message, stack: err.stack };

    // Transform known Mongoose / JWT errors into AppErrors
    if (err.name === 'CastError') error = handleCastError(err);
    if (err.code === 11000) error = handleDuplicateKeyError(err);
    if (err.name === 'ValidationError' && !err.isOperational) error = handleValidationError(err);
    if (err.name === 'JsonWebTokenError') error = handleJWTError();
    if (err.name === 'NotBeforeError') error = handleJWTError();
    if (err.name === 'TokenExpiredError') error = handleJWTExpiredError();
    if (err.sessionInvalid === true) error.sessionInvalid = true;

    // Authentication throttles provide a bounded, machine-actionable retry
    // window. Emit it once here so every controller using the account limiter
    // has the same HTTP contract. Invalid/missing values are deliberately not
    // reflected into a response header.
    const retryAfter = Number(error.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
        res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
    }

    if (config.env === 'development') {
        sendErrorDev(error, res);
    } else {
        // Never log error messages, request data or arbitrary stack content.
        // Restrict the location to a source-relative JS path and line/column.
        const location = String(err.stack || '').split('\n').map(line => line.match(/(?:^|[\\/])src[\\/]([A-Za-z0-9_./\\-]+\.js):(\d+):(\d+)/)).find(Boolean);
        const safeName = /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(String(err.name || '')) ? err.name : 'Error';
        const requestId = require('../security/requestContext').current()?.id;
        sendErrorProd(error, res, { name: safeName, location: location ? `src/${location[1].replace(/\\/g, '/')}:${location[2]}:${location[3]}` : null, requestId: /^[0-9a-f-]{36}$/i.test(String(requestId || '')) ? requestId : null });
    }
};

module.exports = globalErrorHandler;

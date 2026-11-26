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
        errors: err.errors || undefined,
        stack: err.stack,
    });
};

/**
 * Send error response in production (safe, no leak)
 */
const sendErrorProd = (err, res) => {
    if (err.isOperational) {
        // Known, safe-to-expose error
        return res.status(err.statusCode).json({
            success: false,
            code: err.code,
            message: err.message,
            errors: err.errors || undefined,
        });
    }

    // Unknown programming error → don't leak details
    console.error('[ERROR] Unhandled application error', { name: err.name, code: err.code });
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
    if (err.name === 'TokenExpiredError') error = handleJWTExpiredError();

    if (config.env === 'development') {
        sendErrorDev(error, res);
    } else {
        sendErrorProd(error, res);
    }
};

module.exports = globalErrorHandler;

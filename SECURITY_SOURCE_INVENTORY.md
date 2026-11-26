> Follow-up, 26 November 2026: the unchanged original requirements are saved in [FINAL_INDEPENDENT_SECURITY_REVIEW.md](FINAL_INDEPENDENT_SECURITY_REVIEW.md). P1-06 terminal rejection persistence/status and replay handling were implemented and verified by **125/125 targeted tests across 3 suites**, 0 failures/skips (`security-independent-rejection-lifecycle.json`). The 1,020-case full run and frontend/browser results below remain prior-snapshot evidence; no new full 1,023-case pass is claimed. P1-06 remains OPEN for operator UI and cross-device reconciliation. See the latest progress entry.

> Independent review continuation, 26 November 2026: backend **1,020/1,020 (31 suites)**; security unit **106/106**; security HTTP integration **71/71**, recovery **9/9**, upload content **2/2**, and existing limited egress fixtures **5/5** (included in the backend total); frontend **40/40**, build/lint passed; browser **12/12**; both full dependency audits **0 advisories**. Historical counts/readiness claims below are superseded by [FINAL_INDEPENDENT_REVIEW_RESPONSE.md](FINAL_INDEPENDENT_REVIEW_RESPONSE.md). Protected-client virtual-network TLS/DNS/redirect coverage, OS isolation, exhaustive authorization coverage, audit export/grants, operator idempotency reconciliation UI and live compatibility gates remain OPEN. Production recovery is **NOT READY**. Earlier evidence is preserved.

# Local source inventory

Inventory is path/function/import mapping, not proof that every behavior has been verified. See the audit and test reports.

| File | Lines | Declared functions/classes |
|---|---:|---|
| `src/app.js` | 254 | getAllowedOrigins, dangerous |
| `src/config/config.js` | 122 | parseBoolean, parseNumber |
| `src/config/database.js` | 26 | connectDB |
| `src/config/google.strategy.js` | 101 | email |
| `src/jobs/exchangeRateSync.job.js` | 121 | runOnce, start, stop |
| `src/modules/admin/admin.catalog.controller.js` | 305 |  |
| `src/modules/admin/admin.catalog.routes.js` | 85 |  |
| `src/modules/admin/admin.orders.controller.js` | 94 | resolveAuditContext |
| `src/modules/admin/admin.orders.service.js` | 547 | assertGenericCoinRechargeManualReviewBlocked, resolveAuditContext, listOrders, skip, getOrderById, retryOrder, refundOrder, syncOrderProviderStatus, ps, completeOrder, resolveCoinRechargeManualReview, updateOrderStatus |
| `src/modules/admin/admin.providers.controller.js` | 136 | auditContext |
| `src/modules/admin/admin.providers.service.js` | 370 | listProviders, getProviderById, createProvider, updateProvider, deleteProvider, toggleProvider, getProviderBalance, getCoinRechargeHistory, getProviderLiveProducts, testProviderConnection, getProductPrice, checkProviderOrder |
| `src/modules/admin/admin.routes.js` | 537 | attachTargetAppImage |
| `src/modules/admin/admin.settings.controller.js` | 39 | preventSettingsCache |
| `src/modules/admin/admin.settings.service.js` | 118 | listSettings, getSettingByKey, getSettingValue, getPaymentSettings, find, paymentGroups, invalidateSettingsCache, updateSetting |
| `src/modules/admin/admin.stats.controller.js` | 233 | parseDate, toNumber, roundMoney |
| `src/modules/admin/admin.users.controller.js` | 132 |  |
| `src/modules/admin/admin.users.service.js` | 485 | _findOrFail, listUsers, skip, getUserById, updateUser, deleteUser, listDeletedUsers, restoreUser, updateUserRole, updateUserCurrency, resetUserPassword, updateUserAvatar, updateUserCreditLimit, updateUserPermissions |
| `src/modules/admin/admin.validation.js` | 388 | objectId, validateBody, validateQuery |
| `src/modules/admin/admin.wallet.controller.js` | 70 |  |
| `src/modules/admin/admin.wallet.service.js` | 178 | safeRound, listWallets, skip, getWallet, getTransactionHistory, addFunds, deductFunds, setBalance, adjustNegativeBalancesForInflation, adjustNegativeBalancesForDeflation |
| `src/modules/admin/setting.model.js` | 78 | seedDefaultSettings |
| `src/modules/admin/settings.cache.js` | 38 | clone, get, set, del, clear |
| `src/modules/audit/audit.constants.js` | 178 |  |
| `src/modules/audit/audit.controller.js` | 51 |  |
| `src/modules/audit/audit.model.js` | 165 |  |
| `src/modules/audit/audit.routes.js` | 30 |  |
| `src/modules/audit/audit.service.js` | 221 | sanitize, deepFreeze, _write, createAuditLog, getEntityAuditLogs, skip, getActorAuditLogs |
| `src/modules/auth/auth.controller.js` | 135 | verifyEmail |
| `src/modules/auth/auth.routes.js` | 184 | requireGoogleConfig |
| `src/modules/auth/auth.service.js` | 660 | recordMfaEvent, signToken, signTempToken, _generateVerificationToken, _hashToken, _hashOtp, _generateTwoFactorOtp, _safeCompareHash, register, login, verifyEmail, resendVerification, loginWithGoogle, generate2FASecret, enable2FA, disable2FA, verify2FA |
| `src/modules/auth/auth.validation.js` | 89 |  |
| `src/modules/categories/category.controller.js` | 56 |  |
| `src/modules/categories/category.model.js` | 114 | assignCompatCategoryId |
| `src/modules/categories/category.routes.js` | 27 |  |
| `src/modules/categories/category.service.js` | 161 | listCategories, getCategoryById, createCategory, updateCategory, toggleCategory, deleteCategory |
| `src/modules/categories/category.validation.js` | 38 |  |
| `src/modules/clientCompat/clientCompat.controller.js` | 18 | noStore, getProfile, listProducts, getContent, placeCanonicalOrder, placeOrder, checkOrders |
| `src/modules/clientCompat/clientCompat.errors.js` | 41 | ClientCompatError, mapErrorToCompat, sendCompatError, catchCompat |
| `src/modules/clientCompat/clientCompat.maintenance.js` | 11 | requireCompatOrderingAvailable |
| `src/modules/clientCompat/clientCompat.mappers.js` | 44 | mapStatus, fieldsFor, fieldKey, fieldLabel, fields, quantity, price, orderData, orderPrice, mapProduct, mapCreatedOrder, mapCheckedOrder, parseOrdersQuery |
| `src/modules/clientCompat/clientCompat.routes.js` | 5 |  |
| `src/modules/clientCompat/clientCompat.service.js` | 95 | ensure, ensureProductCompatId, ensureCategoryCompatId, ensureCompatOrderId, priceFor, categories, assignIds, getProfile, listProducts, getContent, normalizeFields, create, listOrders |
| `src/modules/currency/currency.controller.js` | 132 |  |
| `src/modules/currency/currency.model.js` | 125 |  |
| `src/modules/currency/currency.routes.js` | 42 |  |
| `src/modules/currency/currency.service.js` | 322 | seedBaseCurrency, listCurrencies, getCurrencyByCode, upper, updateCurrencyRate, setCurrencyStatus, createCurrency, deleteCurrency |
| `src/modules/deposits/deposit.controller.js` | 229 | cleanupUploadedFile, validateReceiptUpload |
| `src/modules/deposits/deposit.model.js` | 204 | emergencyGuard |
| `src/modules/deposits/deposit.routes.js` | 82 |  |
| `src/modules/deposits/deposit.service.js` | 515 | safeParseJson, normalizeSenderDetails, formatAdminWhatsAppValue, formatSenderDetailsForWhatsApp, notifyAdminWhatsAppNewDeposit, createDepositRequest, approveDeposit, rejectDeposit, listDeposits, skip, listMyDeposits, getDepositById, updatePendingDeposit |
| `src/modules/deposits/deposit.validation.js` | 104 |  |
| `src/modules/groups/group.controller.js` | 77 |  |
| `src/modules/groups/group.model.js` | 58 |  |
| `src/modules/groups/group.routes.js` | 88 |  |
| `src/modules/groups/group.service.js` | 196 | _assertNameUnique, createGroup, listGroups, getGroupById, getHighestPercentageGroup, updateGroupPercentage, updateGroup, deleteGroup, changeUserGroup |
| `src/modules/groups/group.validation.js` | 66 |  |
| `src/modules/me/me.controller.js` | 457 | parsePage, parseLimit, skip |
| `src/modules/me/me.routes.js` | 181 |  |
| `src/modules/notifications/notification.controller.js` | 69 | parsePage, parseLimit |
| `src/modules/notifications/notification.model.js` | 121 |  |
| `src/modules/notifications/notification.routes.js` | 46 |  |
| `src/modules/notifications/notification.service.js` | 575 | _safe, notifyAdminsAndSupervisors, notifyUser, notifyBroadcast, notifyGroup, notifyAccountApproved, notifyDepositApproved, notifyNewDeposit, notifyDepositRejected, notifyTargetApproved, notifyTargetRejected, notifyNewTargetOrder, notifyOrderCompleted, notifyOrderFailed, notifyNewManualOrder, getMyNotifications, skip, markAsRead, markAllAsRead, getUnreadCount, listAllNotifications, adminSendNotification |
| `src/modules/notifications/notification.validation.js` | 125 | validateBody, validateQuery |
| `src/modules/orders/counter.model.js` | 74 | getNextSequence |
| `src/modules/orders/fulfillmentJob.js` | 116 | runOnce, start, stop |
| `src/modules/orders/order.controller.js` | 141 | resolveAuditContext, normalizeCustomInputsPayload, normalizedOrderFieldsValues |
| `src/modules/orders/order.model.js` | 470 | assignCompatOrderId, emergencyGuard |
| `src/modules/orders/order.routes.js` | 70 |  |
| `src/modules/orders/order.service.js` | 1426 | isTransactionUnsupportedError, shouldUseOrderTransactions, abortTransactionQuietly, endSessionQuietly, makeIdempotencyKeyReusedError, normalizeIdempotencyKey, isOrderIdempotencyDuplicateError, getObjectIdString, stableNormalize, stableStringify, getComparableCustomerValues, idempotentRequestMatchesOrder, findExistingIdempotentOrder, resolveIdempotentExistingOrder, normalizeCustomInputsPayload, normalizeOrderInputPayload, normalizedOrderFields, formatAdminWhatsAppValue, formatAdminWhatsAppFields, notifyAdminWhatsAppNewOrder, validateDynamicFieldsInput, normalizedSubmitted, activeFields, remapOrderFieldsInputByAliases, _autoUpdateProductPrice, createOrder, _attemptCreateOrder, hasSubmittedValues, effectiveUnitCost, markOrderAsFailed, processOrderRefund, markOrderAsCompleted, listOrdersForUser, skip, listAllOrders, getOrderById |
| `src/modules/orders/order.validation.js` | 37 |  |
| `src/modules/orders/orderFields.validator.js` | 236 | validateOrderFields, submitted, applyProviderMapping |
| `src/modules/orders/orderFulfillment.service.js` | 1349 | isXenaOrder, isCoinRechargeOrder, isBrandOneCardOrder, logXenaMissingRechargeId, moveXenaMissingIdToManualReview, reconcileXenaMissingProviderOrderIds, refundFailedOrder, executeOrder, processOrderStatusResult, _escapeRegex, pollProcessingOrders, _applyResults |
| `src/modules/orders/orderPolling.job.js` | 177 | runOrderPolling, start, stop |
| `src/modules/orders/orderPolling.service.js` | 544 | chunk, sleep, runWithConcurrency, worker, groupOrdersByProvider, pollProviderGroup, pollPendingOrders, pollProviderGroupWithAdapter |
| `src/modules/orders/pricing.service.js` | 132 | calculateFinalPrice, calculateUserPrice |
| `src/modules/products/product.controller.js` | 140 | sanitizeProductForCustomer, sanitizeProductsForCustomer |
| `src/modules/products/product.model.js` | 526 | assignCompatProductId, computeFinalPrice |
| `src/modules/products/product.routes.js` | 98 |  |
| `src/modules/products/product.serializer.js` | 114 | isXenaLinkedProduct, isCoinRechargeLinkedProduct, enrichPublicOrderField, enrichPublicProductContract, sanitizeProductForCustomer, sanitizeProductsForCustomer |
| `src/modules/products/product.service.js` | 564 | listProducts, skip, getProductById, createProduct, resolvedExecutionType, publishFromProviderProduct, updateProduct, toggleProductStatus, deleteProduct, getExternalProductId |
| `src/modules/products/product.validation.js` | 380 | isPositiveDecimalString, validateDynamicFields |
| `src/modules/providers/adapters/adapter.factory.js` | 201 | _isExplicitMockKey, _resolveAdapterClass, byAdapterType, bySlug, byName, getAdapter, getProviderAdapter, registerAdapter |
| `src/modules/providers/adapters/alkasr.adapter.js` | 389 | _normaliseAlkasrStatus, _buildClient, AlkasrVipAdapter |
| `src/modules/providers/adapters/base.adapter.js` | 275 | toUnifiedStatus |
| `src/modules/providers/adapters/brandOneCard.adapter.js` | 187 | isValidOrderUuid, normaliseStatus, BrandOneCardAdapter |
| `src/modules/providers/adapters/canonicalB2B.adapter.js` | 90 | sanitize, normaliseBaseUrl, errorDetails, uncertain, CanonicalB2BAdapter |
| `src/modules/providers/adapters/coinRecharge.adapter.js` | 209 | CoinRechargeApiError, safeMessage, safeResponse, validateDigits, validateCoins, CoinRechargeAdapter |
| `src/modules/providers/adapters/mock.adapter.js` | 132 | MockProviderAdapter |
| `src/modules/providers/adapters/royalCrown.adapter.js` | 356 | _buildAxiosClient, ProviderAPIError, RoyalCrownAdapter |
| `src/modules/providers/adapters/toros.adapter.js` | 343 | _normaliseTorosStatus, _buildClient, TorosfonAdapter |
| `src/modules/providers/adapters/xena.adapter.js` | 532 | isPositiveSafeInteger, sanitizeErrorBody, XenaApiError, mapRechargeStatus, normalizeOpaqueRechargeId, getRechargePayloadSource, extractXenaRechargeId, extractXenaRechargeStatus, extractXenaRequestId, sanitizeRechargeResponse, normalizeBalanceScalar, extractBalancePayload, normalizeTargetUserPayload, buildClient, XenaRechargeAdapter, worker |
| `src/modules/providers/coinRecharge.constants.js` | 13 |  |
| `src/modules/providers/coinRecharge.service.js` | 53 | assertCoinRechargeProvider, isCoinRechargeProduct, updateProductConfig, verifyTargetForProduct, mergeCoinRechargeProductBehavior |
| `src/modules/providers/provider.controller.js` | 170 |  |
| `src/modules/providers/provider.model.js` | 305 | hasSensitiveUpdate, stripProviderSecrets, redactLeanSecrets |
| `src/modules/providers/provider.routes.js` | 175 |  |
| `src/modules/providers/provider.service.js` | 238 | createProvider, listProviders, getProviderById, updateProvider, deleteProvider, listProviderProducts, skip, publishProduct, updatePublishedProduct, switchingToSync |
| `src/modules/providers/provider.validation.js` | 272 | isPositiveDecimalString, validateDynamicFields |
| `src/modules/providers/providerCatalog.service.js` | 75 |  |
| `src/modules/providers/providerCredentialCrypto.js` | 82 | keyring, binding, isEncrypted, encryptCredential, decryptCredential, redactSecret |
| `src/modules/providers/providerPriceCache.js` | 141 | getLivePrice, invalidate, clearAll, _fetchAndCache |
| `src/modules/providers/providerProduct.model.js` | 138 |  |
| `src/modules/providers/providerProduct.service.js` | 106 | listProviderProducts, skip, getProviderProductById, setTranslatedName |
| `src/modules/providers/providerProductSync.service.js` | 464 | isSyncRunning, runWithConcurrency, worker, _upsertOne, _performSync, syncProviderProducts, syncAllProviders, recalcProductPrices |
| `src/modules/providers/royalCrownProvider.js` | 71 | RoyalCrownProvider, getRoyalCrownProvider |
| `src/modules/providers/statusMapper.js` | 156 | toInternalStatus, isTerminal, requiresRefund |
| `src/modules/providers/sync.service.js` | 33 |  |
| `src/modules/providers/syncProvidersJob.js` | 140 | runOnce, start, stop |
| `src/modules/providers/xena.constants.js` | 36 |  |
| `src/modules/providers/xena.service.js` | 524 | createXenaAuditLog, asOperationalXenaError, maskTargetUid, assertTargetUid, hashTargetUid, logXenaTargetDiagnostic, isXenaProvider, assertXenaProvider, getXenaAdapter, normalizeConnectionStatus, toIsoOrNull, sanitizeXenaConnectionSnapshot, applySafeConnectionSnapshot, challengeConnection, verifyConnection, refreshConnection, updateProductConfig, ensureConnectedForFulfillment, markXenaReauthenticationRequired, isTargetInvalidError, isReauthenticationError, mapXenaTargetVerificationError, verifyTargetForProduct, isXenaProviderProduct, getCanonicalOrderField, mergeXenaProductBehavior |
| `src/modules/targets/target.controller.js` | 59 | parsePage, parseLimit |
| `src/modules/targets/target.model.js` | 167 | emergencyGuard |
| `src/modules/targets/target.routes.js` | 31 |  |
| `src/modules/targets/target.service.js` | 425 | normalizeMethods, assertPaymentMethodAllowed, toMoney, formatAdminWhatsAppValue, notifyAdminWhatsAppNewTargetOrder, createTargetApp, listTargetApps, updateTargetApp, deactivateTargetApp, createTargetOrder, approveTargetOrder, rejectTargetOrder, listTargetOrders, skip, listMyTargetOrders |
| `src/modules/targets/target.validation.js` | 150 | validateBody, validateQuery, objectId |
| `src/modules/users/user.controller.js` | 79 |  |
| `src/modules/users/user.model.js` | 427 | financialEmergency, financialEmergencyUpdate, revokeSensitiveSessions, revokeUpdatedSessions, hasIdentityUpdate, hashApiToken |
| `src/modules/users/user.routes.js` | 84 |  |
| `src/modules/users/user.service.js` | 266 | listUsers, skip, getUserById, approveUser, rejectUser, updateUser, getMyProfile, updateMyProfile, updateMyAvatar |
| `src/modules/users/user.validation.js` | 31 |  |
| `src/modules/wallet/wallet.controller.js` | 74 |  |
| `src/modules/wallet/wallet.routes.js` | 40 |  |
| `src/modules/wallet/wallet.service.js` | 308 | _createTransactionRecord, debitWalletAtomic, available, forcedDebitWallet, refundWalletAtomic, creditWalletDirect, getTransactionHistory, skip |
| `src/modules/wallet/walletTransaction.model.js` | 91 | emergencyGuard |
| `src/modules/whatsapp/whatsapp.controller.js` | 25 |  |
| `src/modules/whatsapp/whatsapp.routes.js` | 17 |  |
| `src/modules/whatsapp/whatsapp.service.js` | 363 | toIso, parseReconnectDelay, resolveDataPath, getClientId, getAuthDataPath, getCacheDataPath, dependenciesAvailable, getAdminDigits, getAdminChatId, setLastError, resetRuntimeState, getStatus, clearReconnectTimer, scheduleReconnect, bindClientEvents, createClient, initializeWhatsAppClient, destroyCurrentClient, reconnectWhatsAppClient, getSessionDirectory, removeDirectorySafely, clearLocalSession, resetWhatsAppClient, destroyWhatsAppClient, formatMetadataForLog, sendAdminNotification |
| `src/scripts/backfillCompatibilityIds.js` | 33 | assign, run |
| `src/scripts/seed.js` | 204 | seed |
| `src/server.js` | 95 | isExplicitlyDisabled, startServer, gracefulShutdown |
| `src/services/currencyConverter.service.js` | 193 | _getCurrency, upper, invalidateCurrencyCache, convertUsdToUserCurrency, convertUserCurrencyToUsd, getConversionRate |
| `src/services/email.service.js` | 277 | _getTransporter, sendEmail, _verificationTemplate, _twoFactorOtpTemplate, sendVerificationEmail, sendTwoFactorOtpEmail |
| `src/services/exchangeRateSync.service.js` | 240 | _rateClient, _fetchJson, syncRates, _getDefaultName, _getDefaultSymbol |
| `src/shared/errors/AppError.js` | 74 | AppError, ValidationError, AuthenticationError, AuthorizationError, NotFoundError, ConflictError, InsufficientFundsError, BusinessRuleError |
| `src/shared/errors/errorHandler.js` | 121 | handleCastError, handleDuplicateKeyError, isIdempotencyIndex, handleValidationError, handleJWTError, handleJWTExpiredError, sendErrorDev, sendErrorProd, globalErrorHandler |
| `src/shared/middlewares/authenticate.js` | 79 |  |
| `src/shared/middlewares/authorize.js` | 25 | authorize |
| `src/shared/middlewares/rateLimiter.js` | 73 | compatRateLimitHandler |
| `src/shared/middlewares/requireActiveUser.js` | 40 | requireActiveUser |
| `src/shared/middlewares/requirePermission.js` | 41 | requirePermission |
| `src/shared/middlewares/resellerAuth.js` | 29 | reply, tokenFrom, normalizeIp, allowed |
| `src/shared/middlewares/upload.js` | 125 | createUpload, fileFilter |
| `src/shared/middlewares/validate.js` | 24 | validate |
| `src/shared/routes/upload.routes.js` | 70 |  |
| `src/shared/security/adminWalletAdjustment.js` | 59 | adjust, replay |
| `src/shared/security/emergency.js` | 23 | fileFrozen, isFrozen, assertExecutionAllowed |
| `src/shared/security/oauthHandoff.js` | 60 | hash, random, cookieName, cookieOptions, cookie, start, validateState, callback, exchange |
| `src/shared/security/privateUploads.js` | 17 |  |
| `src/shared/security/privileged.js` | 40 | recent, guard |
| `src/shared/security/requestContext.js` | 10 | middleware |
| `src/shared/security/securityEvent.js` | 19 | write, failClosed |
| `src/shared/security/supplierHttp.js` | 113 | denied, publicAddress, parseDestination, trustedOrigins, trustedDestination, safeLookup, complete, create, allowed, redactResponse, secretsFor |
| `src/shared/security/tokens.js` | 24 | sign, verify, validateUser |
| `src/shared/security/uploadContent.js` | 32 | invalid, validateUploadContent |
| `src/shared/security/webhookUrl.js` | 40 | isPublicHostname, parseWebhookUrl, isValidWebhookUrl |
| `src/shared/services/receiptAnalyzer.service.js` | 246 | ensureBuffer, average, withTimeout, resolveSettings, analyzeIntegrityAndBlankness, channels, runOptionalOcrValidation, matchedKeywords, analyzeReceiptBuffer |
| `src/shared/startup/defaultSettingsSeed.js` | 10 | startDefaultSettingsSeed |
| `src/shared/utils/apiResponse.js` | 26 | sendSuccess, sendCreated, sendPaginated |
| `src/shared/utils/catchAsync.js` | 11 | catchAsync |
| `src/shared/utils/currencyMath.js` | 70 | convertBalance, usdToLocal, localToUsd |
| `src/shared/utils/decimalPrecision.js` | 109 | toDecimal, toStr, add, subtract, multiply, divide, isPositive, isZero, compare, max, toFiat, computeMarkup |
| `src/tests/activation.test.js` | 453 | uniqueEmail, registerUser |
| `src/tests/adapters.test.js` | 990 | makeFakeAxios, makeXenaAdapter, makeTorosAdapter, makeAlkasrAdapter, makeAxiosForFactory |
| `src/tests/admin.test.js` | 512 | setup, createCoinRechargeManualReviewOrder, walletBefore, runBodyValidation |
| `src/tests/audit.test.js` | 663 | flushAudit, basePayload |
| `src/tests/auth.test.js` | 530 | registerUser, oldHash, newHash, createVerifiedUserWithPassword, requestAndConfirmSetup |
| `src/tests/brandOneCard.adapter.test.js` | 146 | reply, order |
| `src/tests/canonicalB2B.localIntegration.test.js` | 45 | upstreamRequest, listener, startUpstream, stopUpstream, LocalFixtureAdapter |
| `src/tests/canonicalB2BAdapter.test.js` | 20 | make |
| `src/tests/catalog.test.js` | 481 | makeProvider |
| `src/tests/clientCompat.test.js` | 106 | request, get, post, headers, apiUser, product, productRow, row |
| `src/tests/coinRecharge.adapter.test.js` | 82 | makeClient, makeAdapter |
| `src/tests/currency.test.js` | 383 | makeCurrency |
| `src/tests/deposit.test.js` | 688 | flushAudit, ensureGroup, balanceAfterFirst, balanceAfterSecond, before, after |
| `src/tests/fixtures/canonicalB2B.upstreamServer.js` | 40 | reply, syncIndexes, seed, snapshot, start |
| `src/tests/fulfillment.test.js` | 758 | makeMockProvider, makeOrderDoc, balanceBefore, walletBefore |
| `src/tests/globalSetup.js` | 37 |  |
| `src/tests/globalTeardown.js` | 7 |  |
| `src/tests/group.test.js` | 442 | uniqueEmail |
| `src/tests/order.test.js` | 918 | placeOrder, fakeResponse, customerIdForMessage, dropIdempotencyIndexIfExists, index |
| `src/tests/orderFields.test.js` | 611 | err, makeProduct |
| `src/tests/orderFieldsExtended.test.js` | 405 | makeNumField |
| `src/tests/orderPolling.test.js` | 684 | makeProvider, makeProductChain, makeProcessingOrder, makeMockAdapter |
| `src/tests/pricing.test.js` | 322 | placeOrder |
| `src/tests/provider.test.js` | 932 | makeProvider, expectMoney, FakeAdapter, TestAdapter |
| `src/tests/receiptAnalyzer.test.js` | 136 | createSharpMock, loadAnalyzerService |
| `src/tests/safeLocalProductionMode.test.js` | 103 | restore, loadConfig, startWithMocks |
| `src/tests/securityControls.integration.test.js` | 190 | request, customer, uploadAvatar, refundableOrder |
| `src/tests/securityControls.unit.test.js` | 139 |  |
| `src/tests/securityNetworkGuard.js` | 27 | allowed, assertLocal |
| `src/tests/securityUnitEnv.js` | 8 |  |
| `src/tests/supplierEgress.fixture.test.js` | 102 |  |
| `src/tests/syncUpgrades.test.js` | 431 | makeProvider, makeProducts |
| `src/tests/targetApps.test.js` | 185 | flushAudit |
| `src/tests/testHelpers.js` | 201 | connectTestDB, disconnectTestDB, clearCollections, createGroup, createCustomer, createCustomerWithGroup, createProduct, createAdmin, freshUser, freshGroup, countTransactions, getTransactions |
| `src/tests/xenaBackend.test.js` | 1551 | MatrixXenaAdapter, resetFakeAdapter, makeXenaProvider, makeFakeAxios, makeXenaOrderFixture, walletTxCount, listenOnSafePort, attempt, adminToken, customerToken, request, makeXenaProduct |

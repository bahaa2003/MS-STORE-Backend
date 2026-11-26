# FINAL INDEPENDENT SECURITY REVIEW — REMEDIATION AND RELEASE GATES

An external static review has been performed on the security reports, backend/frontend diffs, security modules, and security test source files.

The existing implementation is substantially improved. However, the review identified remaining security, financial integrity, and verification gaps.

Do not restart the original audit. Preserve all existing Codex and Claude changes.

Read SECURITY_PROGRESS.md and SECURITY_CONTINUATION_REPORT.md, then address the following findings directly.

Treat each finding as a review concern requiring validation. Distinguish confirmed defects, test coverage gaps, infrastructure prerequisites, and intentional limitations.

## P0-01 — Real outbound transport verification

Review supplierHttp.js and supplierEgress.fixture.test.js.

The existing TLS fixture uses raw https.get rather than the protected supplier client. The redirect fixture rejects a nonstandard port before receiving any redirect.

Therefore, the existing five passing fixtures do not establish complete connection-level enforcement.

Implement isolated, deterministic tests that exercise the actual protected Axios transport:

- Valid trusted HTTPS connection.
- Invalid TLS certificate and hostname mismatch.
- Redirect rejection after receiving an actual redirect response.
- Mixed public/private DNS responses.
- DNS rebinding between separate requests.
- Connection-time address enforcement.
- Credential containment across rejected destinations.
- Every real supplier adapter and the exchange-rate service.

Use an isolated virtual network and controlled DNS/TLS fixtures. Never contact production suppliers. Do not weaken production policy or introduce runtime security bypasses for testing.

If the environment cannot support a required fixture, mark it unverified rather than claiming success.

## P0-02 — Shared emergency freeze

Review emergency.js and securityEvent.js.

Currently, securityEvent.failClosed changes process.env only inside the affected process.

Ensure audit failure triggers durable, coordinated containment across all API and background workers.

Use an appropriately permissioned shared mechanism, preserving operator-controlled recovery.

Test:

- Multiple independent processes.
- Audit failure in one worker.
- Shared freeze propagation.
- Worker restart while frozen.
- Missing or inaccessible freeze configuration.
- Concurrent financial requests during freeze activation.

Do not automatically thaw financial execution.

## P0-03 — In-flight financial operations

Review all order, wallet, refund, deposit, supplier and recovery paths.

Emergency activation cannot cancel a supplier request that has already left the host.

Implement safe containment and handling of in-flight or uncertain operations:

- Block new financial dispatch.
- Preserve uncertain external outcomes durably.
- Reconcile before retrying or refunding.
- Never assume that a timeout means supplier failure.
- Prevent blind duplicate placement.
- Verify crash/restart safety and consistent local financial state.

Do not claim exactly-once external execution unless the supplier contract actually supports it.

## P0-04 — Crash recovery and multi-worker verification

Add isolated process-kill and restart tests covering:

- Order placement.
- Supplier dispatch with an uncertain outcome.
- Wallet adjustments.
- Refunds.
- Deposit approvals.
- Audit persistence failures.

Verify actual database state, wallet balances, ledger entries, durable operation references and recovery behavior.

Keep unsafe generic supplier retry operations disabled.

## P1-01 — Wallet SET balance validation

Review adminWalletAdjustment.js.

DEDUCT enforces the customer's credit limit, but SET does not enforce the equivalent lower balance boundary.

Validate the intended business rules and prevent unauthorized negative balances beyond allowed credit limits.

Review monetary bounds, rounding, invalid amounts, creditUsed consistency and all adjustment modes.

Add boundary and concurrency regression tests.

## P1-02 — Authorization and MFA coverage

Review every current and legacy privileged route.

Do not rely solely on URL-pattern checks in privileged.js.

Verify that:

- Every privileged mutation has appropriate role and permission checks.
- Supervisor target restrictions hold across alternate routes.
- Direct service calls have appropriate trusted authorization boundaries.
- Sensitive GET operations cannot bypass required controls.
- Every access-token issuance path proves MFA completion when required.
- Session revocation covers sensitive identity and permission changes.

Add actual HTTP integration tests for identified gaps.

## P1-03 — Security audit durability

Review securityEvent.js and legacy audit paths.

Strengthen:

- Durable audit intent and outcome recording.
- Crash-safe handling of incomplete events.
- Accurate actor and correlation attribution.
- Credential and token redaction.
- Shared containment when audit persistence fails.

Document and test the least-privilege database grants and external append-only or immutable audit sink required in staging and production.

Do not describe an ordinary MongoDB collection as tamper-proof.

## P1-04 — Upload and private asset security

Review uploadContent.js, privateUploads.js, PrivateAsset.jsx and relevant frontend/API routes.

Validate actual file content, enforce safe types and resource limits, and prevent active-content execution.

PDF/BMP signature checks alone are not complete malware or content validation.

Review:

- Content-Type and Content-Disposition.
- X-Content-Type-Options.
- Safe PDF handling or isolated download.
- Private receipt ownership.
- Reverse-proxy bypass prevention.
- Blob URL lifecycle.
- Popup opener isolation.
- Session changes and cross-account access.

Preserve legitimate uploaded receipts and incident evidence.

## P1-05 — Test environment isolation

The current securityNetworkGuard.js intercepts selected Node networking functions.

This is useful but not complete OS-level network isolation.

Implement or document a reproducible isolated test environment with:

- No external supplier/payment connectivity.
- Disposable databases.
- Explicit loopback or isolated fixture connectivity.
- No production credentials.
- Network isolation that also covers subprocesses and alternative clients.

Verify isolation before executing tests.

## P1-06 — Financial idempotency lifecycle

Review frontend idempotency.js and backend adminWalletAdjustment.js.

The frontend currently preserves keys in sessionStorage, which is scoped to a browser tab.

Handle uncertain financial operations safely across:

- Tab reload.
- Multiple tabs.
- Session expiration.
- Logout and reauthentication.
- Account switching.
- Device changes where supported.

Use durable server-side operation identity and reconciliation for unresolved operations where needed.

Do not treat two independently authorized legitimate payments of the same amount as duplicates merely because their payloads match.

Do not automatically replay an uncertain operation under another administrator identity.

## P1-07 — Improve frontend test assertions

Correct weak assertions in idempotency.test.js.

Specifically:

- Capture the original key before a failed request and compare it with the retry key.
- Verify that definitive failure creates a genuinely new key when appropriate.
- Verify successful settlement releases the original key without using a reset that masks the actual behavior.
- Test uncertain outcomes across authentication changes and multiple tabs.

Add meaningful integration or browser coverage.

## P1-08 — Emergency response messaging

SecurityBridge.jsx currently states that nothing was executed when emergency mode is reported.

This can be misleading if an earlier operation committed but its result was lost.

Update the message to distinguish a blocked new operation from an unresolved previous financial outcome.

Require status verification before repeating uncertain financial actions.

## P1-09 — Operational compatibility

Verify and document the intentionally changed contracts:

- Node.js >=22.12.0.
- MongoDB replica-set transactions.
- Supplier v2 credential re-provisioning.
- Reseller API token regeneration.
- Existing Google account linking and recovery.
- Disabled unsafe generic retries and bulk debt adjustments.
- Private upload reverse-proxy routing.
- Non-root sandboxed Chromium.

Preserve legitimate functionality wherever it can be implemented safely.

Do not restore vulnerable behavior for compatibility.

## Final verification

After implementing confirmed fixes:

1. Run all existing backend regression suites.
2. Run all security unit and integration suites.
3. Run the new connection-level egress tests.
4. Run multi-worker and process-kill recovery tests.
5. Run all frontend tests, build and lint.
6. Run full-stack browser verification.
7. Run dependency audits for both repositories.
8. Verify no security test was weakened, skipped or replaced with a meaningless assertion.
9. Update all security reports and SECURITY_PROGRESS.md.
10. Clearly reconcile historical and final test counts.

Create FINAL_INDEPENDENT_REVIEW_RESPONSE.md containing a finding-by-finding table:

- Finding ID.
- Confirmed defect or verification gap.
- Implementation changes.
- Exact modified files.
- Test names.
- Actual test results.
- Remaining blockers.
- Production prerequisites.

Use FIXED, VERIFIED, NOT APPLICABLE with evidence, or OPEN. Never mark a finding closed solely because code exists.

## Strict restrictions

Local isolated work only.

- No production SSH or database access.
- No real supplier or payment requests.
- No production secrets.
- No deployment.
- No commit, push or merge.
- No destructive Git commands.
- No incident evidence deletion.
- No weakening of existing security controls.
- No automatic financial recovery or retry against real suppliers.

Continue actual implementation rather than producing another plan.

Minimize unnecessary repository-wide scans and repeated token consumption.

The target is a verified candidate for isolated staging, not unconditional production approval.

Supplier credential revocation, production host integrity, actual infrastructure configuration, migrations and independent financial reconciliation remain mandatory external gates.

Begin immediately.

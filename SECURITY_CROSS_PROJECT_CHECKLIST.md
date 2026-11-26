> Follow-up, 26 November 2026: the unchanged original requirements are saved in [FINAL_INDEPENDENT_SECURITY_REVIEW.md](FINAL_INDEPENDENT_SECURITY_REVIEW.md). P1-06 terminal rejection persistence/status and replay handling were implemented and verified by **125/125 targeted tests across 3 suites**, 0 failures/skips (`security-independent-rejection-lifecycle.json`). The 1,020-case full run and frontend/browser results below remain prior-snapshot evidence; no new full 1,023-case pass is claimed. P1-06 remains OPEN for operator UI and cross-device reconciliation. See the latest progress entry.

> Independent review continuation, 26 November 2026: backend **1,020/1,020 (31 suites)**; security unit **106/106**; security HTTP integration **71/71**, recovery **9/9**, upload content **2/2**, and existing limited egress fixtures **5/5** (included in the backend total); frontend **40/40**, build/lint passed; browser **12/12**; both full dependency audits **0 advisories**. Historical counts/readiness claims below are superseded by [FINAL_INDEPENDENT_REVIEW_RESPONSE.md](FINAL_INDEPENDENT_REVIEW_RESPONSE.md). Protected-client virtual-network TLS/DNS/redirect coverage, OS isolation, exhaustive authorization coverage, audit export/grants, operator idempotency reconciliation UI and live compatibility gates remain OPEN. Production recovery is **NOT READY**. Earlier evidence is preserved.

# Related-project security review checklist

Apply independently to Oscar, Kanz Coins, Ibra, KA, Winnie, Rosetta and every related repository/deployment. This is a reusable checklist, not a claim these projects were inspected.

- [ ] Record baseline commit/build, owners, evidence retention and all alternate API/worker/script entry points.
- [ ] Compare secret fingerprints privately; never collect/display raw secrets. Replace reused JWT, encryption, supplier, database and operational credentials independently.
- [ ] Reject tracked/predictable signing material; scope JWT algorithm/issuer/audience/purpose/expiry; reject pre-MFA tokens at every business path.
- [ ] Verify password reset/change, role/permission/status/MFA edits and explicit termination revoke existing access, refresh and reseller sessions. Test concurrency and stale-document writes.
- [ ] Require verified OAuth email, browser-bound single-use state, explicit account linking, local MFA and no bearer tokens in redirect URLs. Test a real browser against a dedicated staging OAuth client.
- [ ] Map role and permission enforcement on current, legacy and client APIs; test customer/supervisor/admin target boundaries and IDOR with real database records.
- [ ] Require recent authentication for supplier credentials/destinations, passwords, wallet actions and other critical operations. Ensure the actor role comes from the authenticated record.
- [ ] Configure trusted supplier destinations independently of ordinary CRUD; bind encrypted credentials to their reviewed origin and replace them on destination changes.
- [ ] Route every supplier request through one enforced client; validate actual socket DNS/public IPv4+IPv6, disable proxy bypass and unsafe redirects, enforce TLS, response limits and timeouts. Test all adapters and background paths.
- [ ] Use independent versioned encryption keys, authenticated ciphertext and key IDs. Rehearse key rotation, legacy replacement and secure rollback without restoring a compromised signing key.
- [ ] Make balance/ledger/status/idempotency/audit effects transactional; test duplicate/concurrent requests, low balances, crashes and audit/database failures.
- [ ] Treat timeout/uncertain supplier outcomes as unknown; reconcile before retry/refund/re-placement. Preserve stable external references and reject non-idempotent retries.
- [ ] Implement and demonstrate a shared emergency freeze across all API aliases, tests/catalog/balance requests, jobs, recovery and direct financial services. Test multiple workers and in-flight limitations.
- [ ] Authenticate/replay-protect any actual webhook feature; do not assume a stored webhook URL means delivery or replay protection exists.
- [ ] Journal authentication, MFA, revocation, administrative/product/supplier/wallet/order/refund actions and rejected policy events with actor/IP/time/outcome/correlation and sanitized snapshots. Rehearse audit failure and immutable retention.
- [ ] Review Mongo input types/operators/prototype keys/mass assignment, file signatures/active content/path traversal, private attachment ownership and secret serialization including lean/raw paths.
- [ ] Verify explicit CORS/proxy/firewall topology, distributed abuse controls, no production debug/default seeds, least-privilege database role, non-root containers and constrained egress.
- [ ] Run locked-dependency advisory checks, integration/regression/browser/financial contention tests in an isolated replica set with mocked suppliers; record exact counts and any skipped/unexecuted cases.
- [ ] Independently reconcile supplier-side and local ledgers; investigate unknown administrators, products, account resets and configuration changes. Do not reduce response to blocking one source IP.
- [ ] Keep recovery blocked until migration, upstream advisory, infrastructure and integration-test gates are resolved; obtain separate production-change authorization.

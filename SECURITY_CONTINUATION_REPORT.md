> Follow-up, 26 November 2026: the unchanged original requirements are saved in [FINAL_INDEPENDENT_SECURITY_REVIEW.md](FINAL_INDEPENDENT_SECURITY_REVIEW.md). P1-06 terminal rejection persistence/status and replay handling were implemented and verified by **125/125 targeted tests across 3 suites**, 0 failures/skips (`security-independent-rejection-lifecycle.json`). The 1,020-case full run and frontend/browser results below remain prior-snapshot evidence; no new full 1,023-case pass is claimed. P1-06 remains OPEN for operator UI and cross-device reconciliation. See the latest progress entry.

> Independent review continuation, 26 November 2026: backend **1,020/1,020 (31 suites)**; security unit **106/106**; security HTTP integration **71/71**, recovery **9/9**, upload content **2/2**, and existing limited egress fixtures **5/5** (included in the backend total); frontend **40/40**, build/lint passed; browser **12/12**; both full dependency audits **0 advisories**. Historical counts/readiness claims below are superseded by [FINAL_INDEPENDENT_REVIEW_RESPONSE.md](FINAL_INDEPENDENT_REVIEW_RESPONSE.md). Protected-client virtual-network TLS/DNS/redirect coverage, OS isolation, exhaustive authorization coverage, audit export/grants, operator idempotency reconciliation UI and live compatibility gates remain OPEN. Production recovery is **NOT READY**. Earlier evidence is preserved.

# Completed local continuation — 26 November 2026

This is the current evidence. Earlier Codex/Claude reports and failed attempts are preserved as history. No production deployment, server/database access, supplier order or real wallet operation was performed. Local financial operations used disposable MongoDB replica sets only.

## Verified results

| Check | Executed result |
|---|---|
| Complete backend regression | 983/983 passed; 29 suites; 0 failed; 0 skipped; native exit 0 |
| Frontend unit tests | 39/39 passed; 0 failed; 0 skipped |
| Final dedicated security unit suite | 105/105 passed; 0 failed; native exit 0 |
| Full-stack local Chrome browser | 10/10 passed; 0 failed; native exit 0 |
| Frontend TypeScript check | `npm.cmd run lint`, exit 0 |
| Production frontend build | Real API build passed; explicitly configured mock production build rejected for the expected security reason |
| Dependency audit, entire backend and frontend trees | `npm.cmd audit --json`, each exit 0; 0 critical/high/moderate/low advisories at the time checked, including dev tools |
| JavaScript syntax / Git whitespace | 197 source/check-script files passed syntax checks; `git diff --check` passed |
| WhatsApp browser/archive compatibility | Puppeteer 25 launches local Chrome with its sandbox enabled; WhatsApp Client API loads; archiver/glob/minimatch produced two valid ZIP entries. No WhatsApp account initialized |

Counts overlap between targeted and full runs and must not be added. One additional missing-marker-parent case was added after the complete backend run and verified in the final dedicated security unit suite; no 984-case full run is claimed. Zero registry advisories is not a proof of vulnerability-free software.

## Work completed after handover

1. Preserved and reviewed the existing work. Fixed Xena HTTP test flakiness with a loopback Node HTTP client, and made the TLS fixture locate OpenSSL on Windows. Removed a misleading redirect-test label: that fixture proves rejection of a nonstandard port, not a successful public TLS connection.
2. Completed frontend security contracts: Google code exchange/MFA, explicit recent-authentication signal, emergency handling, authenticated Blob receipts, fresh-token retry, safe return route, correct current-password payload and 12–128-character validation.
3. Made wallet request keys survive a tab reload and uncertain outcomes; coalesced concurrent submissions. Real browser verification dropped a committed financial response, reloaded the tab and retried without a second credit.
4. Added actual server-side logout revocation. The frontend retains the old token just long enough to request revocation, then clears local state. An older administrator can terminate its own session without step-up. A network failure produces an explicit revocation warning. API automation credentials are preserved by ordinary logout; explicit all-session termination still clears them.
5. Bounded and atomically consumed MFA setup challenges, and fixed identity pipeline detection so model updates cannot bypass revocation hooks.
6. Added content verification for new uploads: raster signature/format/decoded content and pixel/page limits, bounded BMP headers and PDF signatures. False PNG/HTML uploads are rejected; valid uploads still work. Existing incident uploads and original receipt bytes were preserved. This is not a full PDF malware-analysis service.
7. Eliminated the remaining known dependency advisories in both complete trees. WhatsApp's scoped Puppeteer override is 25.19.0; patched glob/minimatch overrides are covered by regression/archive checks. Frontend i18next and sharp were updated; obsolete to-ico was replaced by a tested local PNG-in-ICO container writer. Compatible lockfile updates were retained.
8. Removed Chromium `--no-sandbox`/`--disable-setuid-sandbox` flags and added an operator-configurable executable path. Production now requires Node >=22.12.0 and a supported sandbox-capable Chrome/Chromium installation.
9. Disabled mock financial providers in production builds. Real API is the default; an unset production API URL uses same-origin `/api`. The reverse proxy must route `/api` and private upload paths to the backend.
10. Fixed the shared financial marker check so a missing/inaccessible parent directory freezes execution even when the environment requests financial execution. The production-mode edge case is verified by the final security unit suite.
11. Required MANAGE_WALLET in addition to user-management rights when supervisors change credit/balance fields through legacy user routes. The cross-permission increase attempt is rejected and leaves the credit limit unchanged.

## Browser scenarios executed against real local frontend/backend

- Puppeteer upgrade launches a sandboxed local browser and WhatsApp API loads
- real Google handoff reaches MFA without a bearer token in the browser URL
- real MFA verification establishes a usable scoped application session
- concurrent browser wallet submissions create a single local financial effect
- lost wallet response and tab reload retain the same idempotency key
- recent-authentication retry updates the token and retains the request key
- emergency freeze blocks the browser financial action without changing balance
- private receipt renders as an authenticated Blob and cross-account access fails
- frontend password request supplies current proof and revokes the old session
- browser logout keeps proof until server revocation completes

Google's upstream identity response and email delivery were mocked; state/cookie/code handoff, MFA, application JWT middleware, financial transactions and receipt authorization were real local code. Non-loopback application/supplier requests were blocked. This does not certify live Google client registration, production TLS cookies, supplier certificates, production DNS or a real WhatsApp session.

## Reproduction and artifacts

Backend regression:
```powershell
$env:MONGOMS_SYSTEM_BINARY=(Resolve-Path 'node_modules/.cache/security-mongodb/mongod.exe').Path
$env:MONGOMS_VERSION='7.0.14'
npm.cmd test -- --json --outputFile=security-current-final.json
```

Browser: `node scripts/security-browser-check.cjs` (requires local Chrome/Edge and the isolated test MongoDB binary). Final security unit command: `.\node_modules\.bin\jest.cmd --config jest.security-unit.config.js --runInBand --json --outputFile=security-unit-current.json`. Frontend: `npm.cmd test`, `npm.cmd run lint`, `npm.cmd run build` with `VITE_DATA_PROVIDER=real`. Negative build: the same build with `VITE_DATA_PROVIDER=mock` must fail. Audit: `npm.cmd audit --json` in each repository.

Current evidence: `security-current-final.json`, `security-unit-current.json`, `security-browser-results.json`, `security-continuation-audit-all.json`, frontend `security-audit-final.json`, `security-tests-current.log`, `security-lint-current.log`, `security-build-verified.log`, `security-mock-build-rejection.log`. Full local logs are retained. Earlier continuation run: 974 passed / 5 failed / 979 total because OpenSSL was absent from PATH; its JSON reporter also failed on the circular spawn error. Fixed the fixture tool lookup and reran rather than skipping tests. A later superseded full run was interrupted after logout code changed; no pass is claimed for it. The preceding complete run of 982 cases is retained in `security-before-financial-permission-check.json`. Browser fixture failures were corrected and rerun; only the final successful artifact is counted.

## Remaining recovery prerequisites

- Rotate/revoke affected supplier credentials independently and provision v2 envelopes under a new independent key; do not restore a compromised JWT signing key. Revoke all historical web/reseller sessions and validate migration/index state on a sanitized copy first.
- Verify the clean production host, database grants/replica-set transactions, trusted origins, real proxy CIDRs, filesystem marker shared by all workers, browser sandbox, TLS and egress firewall. Use the deployment runbook. None of these production conditions was inspected or changed here.
- Reconcile suspect local/supplier transactions before thawing execution. Generic supplier re-placement and unsafe bulk debt operations remain intentionally disabled.
- Verify live Google registration and production cookie behavior in separately authorized staging. Per-adapter successful public TLS/redirect/rebinding fixtures and process-kill/multiworker recovery tests are still incomplete. A complete durable outbox for legacy audit events/external immutable retention is not implemented; transactional wallet/deposit journals and privileged intent logging are implemented.
- Review real WhatsApp login/notifications in isolated staging before enabling that optional integration. The local test deliberately did not sign in or send messages.

Local implementation and documented local verification are complete. Production recovery remains blocked by the prerequisites above. Final readiness: **NOT READY**.

## Claude re-verification — 26 November 2026

Independently re-executed after the Codex pass (local only, loopback guard active, MongoMemoryReplSet, local mongod 7.0.14):

| Command | Result |
|---|---|
| `node node_modules/jest/bin/jest.js --runInBand --json --outputFile=security-verify-final-results.json` | 29/29 suites, **984 passed / 0 failed / 0 skipped**, exit 0 |
| `node node_modules/jest/bin/jest.js --config jest.security-unit.config.js --runInBand` | **105 passed / 0 failed**, exit 0 |
| `npm audit --json` (backend, full tree) | 0 advisories |
| `npm audit --json` (frontend, full tree) | 0 advisories |
| `npx vite build` (frontend) | passed |
| `npm run lint` | exit 0 |
| `npm test` (frontend) | 39 passed / 0 failed |
| `node scripts/security-browser-check.cjs` | 10/10 passed, exit 0 |
| `VITE_DATA_PROVIDER=mock npx vite build` | rejected as intended |
| `git diff --check` | exit 0 |

Additional fix in this pass: the frontend production build failed in Vite's HTML inline-CSS proxy because the workspace path contains non-ASCII characters. The boot-loader `<style>` block was moved verbatim to `src/bootLoader.css` and imported first in `src/main.jsx`; `index.html` now contains no inline style. Visual output is unchanged and the production build passes.

Source review: all real adapters use `shared/security/supplierHttp.js`; no other outbound HTTP client remains in non-test source; the exchange-rate service was migrated to the shared policy; runtime adapter registration is test-only; the emergency freeze is centralized and fail-closed across HTTP, services, models and the transport.

Status: local gates green. Production recovery remains **NOT READY** (supplier credential revocation, production environment integrity, audited migrations and isolated staging all outstanding). No deployment, push or production access occurred.

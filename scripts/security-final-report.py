"""Record executed local evidence; never reads environment secrets or production."""
from pathlib import Path
import json,re,subprocess
root=Path(__file__).resolve().parents[1]
front=root.parent/'MS-STORE-Frontend'
def read(path):
    data=path.read_bytes()
    return data.decode('utf-16') if data.startswith(b'\xff\xfe') else data.decode('utf-8-sig')
def evidence(path): return json.loads(read(path))
reg=evidence(root/'security-current-final.json')
browser=evidence(root/'security-browser-results.json')
unit=evidence(root/'security-unit-current.json')
backend_audit=evidence(root/'security-continuation-audit-all.json')
frontend_audit=evidence(front/'security-audit-final.json')
assert reg['success'] and reg['numFailedTests']==0 and browser['success']
assert unit['success'] and unit['numFailedTests']==0
assert backend_audit['metadata']['vulnerabilities']['total']==0
assert frontend_audit['metadata']['vulnerabilities']['total']==0
assert 'built in' in read(front/'security-build-verified.log')
assert 'Production builds require the real API provider' in read(front/'security-mock-build-rejection.log')
front_tests=re.search(r'tests (\d+)',read(front/'security-tests-current.log')).group(1)
assert re.search(r'fail 0',read(front/'security-tests-current.log'))
report=f'''# Completed local continuation — 26 November 2026

This is the current evidence. Earlier Codex/Claude reports and failed attempts are preserved as history. No production deployment, server/database access, supplier order or real wallet operation was performed. Local financial operations used disposable MongoDB replica sets only.

## Verified results

| Check | Executed result |
|---|---|
| Complete backend regression | {reg['numPassedTests']}/{reg['numTotalTests']} passed; {reg['numTotalTestSuites']} suites; 0 failed; {reg['numPendingTests']} skipped; native exit 0 |
| Frontend unit tests | {front_tests}/{front_tests} passed; 0 failed; 0 skipped |
| Final dedicated security unit suite | {unit['numPassedTests']}/{unit['numTotalTests']} passed; 0 failed; native exit 0 |
| Full-stack local Chrome browser | {browser['passed']}/{browser['passed']} passed; 0 failed; native exit 0 |
| Frontend TypeScript check | `npm.cmd run lint`, exit 0 |
| Production frontend build | Real API build passed; explicitly configured mock production build rejected for the expected security reason |
| Dependency audit, entire backend and frontend trees | `npm.cmd audit --json`, each exit 0; 0 critical/high/moderate/low advisories at the time checked, including dev tools |
| JavaScript syntax / Git whitespace | 197 source/check-script files passed syntax checks; `git diff --check` passed |
| WhatsApp browser/archive compatibility | Puppeteer 25 launches local Chrome with its sandbox enabled; WhatsApp Client API loads; archiver/glob/minimatch produced two valid ZIP entries. No WhatsApp account initialized |

Counts overlap between targeted and full runs and must not be added. One additional missing-marker-parent case was added after the complete backend run and verified in the final dedicated security unit suite; no {reg['numTotalTests']+1}-case full run is claimed. Zero registry advisories is not a proof of vulnerability-free software.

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

{chr(10).join('- '+test['name'] for test in browser['tests'])}

Google's upstream identity response and email delivery were mocked; state/cookie/code handoff, MFA, application JWT middleware, financial transactions and receipt authorization were real local code. Non-loopback application/supplier requests were blocked. This does not certify live Google client registration, production TLS cookies, supplier certificates, production DNS or a real WhatsApp session.

## Reproduction and artifacts

Backend regression:
```powershell
$env:MONGOMS_SYSTEM_BINARY=(Resolve-Path 'node_modules/.cache/security-mongodb/mongod.exe').Path
$env:MONGOMS_VERSION='7.0.14'
npm.cmd test -- --json --outputFile=security-current-final.json
```

Browser: `node scripts/security-browser-check.cjs` (requires local Chrome/Edge and the isolated test MongoDB binary). Final security unit command: `.\\node_modules\\.bin\\jest.cmd --config jest.security-unit.config.js --runInBand --json --outputFile=security-unit-current.json`. Frontend: `npm.cmd test`, `npm.cmd run lint`, `npm.cmd run build` with `VITE_DATA_PROVIDER=real`. Negative build: the same build with `VITE_DATA_PROVIDER=mock` must fail. Audit: `npm.cmd audit --json` in each repository.

Current evidence: `security-current-final.json`, `security-unit-current.json`, `security-browser-results.json`, `security-continuation-audit-all.json`, frontend `security-audit-final.json`, `security-tests-current.log`, `security-lint-current.log`, `security-build-verified.log`, `security-mock-build-rejection.log`. Full local logs are retained. Earlier continuation run: 974 passed / 5 failed / 979 total because OpenSSL was absent from PATH; its JSON reporter also failed on the circular spawn error. Fixed the fixture tool lookup and reran rather than skipping tests. A later superseded full run was interrupted after logout code changed; no pass is claimed for it. The preceding complete run of 982 cases is retained in `security-before-financial-permission-check.json`. Browser fixture failures were corrected and rerun; only the final successful artifact is counted.

## Remaining recovery prerequisites

- Rotate/revoke affected supplier credentials independently and provision v2 envelopes under a new independent key; do not restore a compromised JWT signing key. Revoke all historical web/reseller sessions and validate migration/index state on a sanitized copy first.
- Verify the clean production host, database grants/replica-set transactions, trusted origins, real proxy CIDRs, filesystem marker shared by all workers, browser sandbox, TLS and egress firewall. Use the deployment runbook. None of these production conditions was inspected or changed here.
- Reconcile suspect local/supplier transactions before thawing execution. Generic supplier re-placement and unsafe bulk debt operations remain intentionally disabled.
- Verify live Google registration and production cookie behavior in separately authorized staging. Per-adapter successful public TLS/redirect/rebinding fixtures and process-kill/multiworker recovery tests are still incomplete. A complete durable outbox for legacy audit events/external immutable retention is not implemented; transactional wallet/deposit journals and privileged intent logging are implemented.
- Review real WhatsApp login/notifications in isolated staging before enabling that optional integration. The local test deliberately did not sign in or send messages.

Local implementation and documented local verification are complete. Production recovery remains blocked by the prerequisites above. Final readiness: **NOT READY**.
'''
(root/'SECURITY_CONTINUATION_REPORT.md').write_text(report,encoding='utf-8')
marker='<!-- CURRENT-CONTINUATION -->'
end='<!-- END-CURRENT-CONTINUATION -->'
prefix=f'''{marker}
> Current local verification (26 November 2026): backend {reg['numPassedTests']}/{reg['numTotalTests']} across {reg['numTotalTestSuites']} suites; frontend {front_tests}/{front_tests}; full-stack browser {browser['passed']}/{browser['passed']}; build/lint passed. Both full dependency audits report zero known advisories. These values supersede older counts and frontend blockers below. See [SECURITY_CONTINUATION_REPORT.md](SECURITY_CONTINUATION_REPORT.md) for exact commands, implemented changes and unresolved production prerequisites. No deployment occurred; production recovery is NOT READY.
{end}

'''
for name in ['SECURITY_TEST_REPORT.md','SECURITY_REMEDIATION_REPORT.md','SECURITY_INCIDENT_AUDIT.md','SECURITY_CODEX_HANDOVER_REVIEW.md','SECURITY_PROGRESS.md']:
    p=root/name;s=p.read_text(encoding='utf-8')
    if s.startswith(marker):s=s.split(end,1)[1].lstrip()
    p.write_text(prefix+s,encoding='utf-8')
git=['git','-c','safe.directory='+front.as_posix()]
tracked=subprocess.check_output(git+['diff','--name-only'],cwd=front,text=True,encoding='utf-8').splitlines()
untracked=subprocess.check_output(git+['ls-files','--others','--exclude-standard'],cwd=front,text=True,encoding='utf-8').splitlines()
front_paths=sorted(set(tracked+untracked))
(root/'SECURITY_FRONTEND_CHANGED_FILES.md').write_text('# Frontend security continuation manifest\n\nFrontend baseline: a485a85. Existing Claude changes were preserved. This manifest comes from the current frontend Git diff/untracked inventory; nothing was committed or pushed.\n\n'+'\n'.join('- `'+str(Path('../MS-STORE-Frontend')/name).replace('\\','/')+'`' for name in front_paths)+'\n',encoding='utf-8')
print(f'Recorded backend {reg["numPassedTests"]}, frontend {front_tests}, browser {browser["passed"]}; both dependency trees clean.')

# Independent review isolation and operational gates

This runbook is a staging prerequisite, not permission to access production. No VM, host firewall, production grant, or immutable sink was changed during this continuation.

## Reproducible OS isolation

Use a disposable Windows VM with Node >=22.12.0, the matching offline node_modules trees, MongoDB 7.0.14, Git/OpenSSL, and sandbox-capable Chrome installed before disconnecting its network. Copy a sanitized source snapshot, without .git, .env files, production credentials, existing uploads, or incident evidence. Use only newly generated fixture secrets. Do not run npm install in the isolated VM.

On the hypervisor, explicitly disconnect **every** network adapter on the named disposable VM. For Hyper-V, an operator can use:

```powershell
Get-VMNetworkAdapter -VMName 'MS-STORE-SECURITY-ISOLATED' | Disconnect-VMNetworkAdapter
Get-VMNetworkAdapter -VMName 'MS-STORE-SECURITY-ISOLATED' | Select-Object Name,SwitchName
```

Every SwitchName must be empty. Disable shared host networking, port forwarding, VPN attachment, and host credential mounts. Keep the console available. Inside the VM verify that no external interface has a default route, that a native TCP connection to 192.0.2.1:443 fails, and that a newly bound loopback TCP listener accepts a native client. Repeat the negative probe through a separate process and an alternative client such as curl. Record these results and the hypervisor adapter inventory **before** testing. No process in a VM with no attached network adapter can reach suppliers through an alternative Node client or subprocess. A failed single external probe on a connected host is not equivalent evidence.

Clear inherited proxy/cloud/supplier variables in the test process; reject any .env file other than .env.example. Set MONGOMS_RUNTIME_DOWNLOAD=false and point MONGOMS_SYSTEM_BINARY to the offline executable. Run `node scripts/security-isolation-preflight.cjs`, then the exact commands in FINAL_INDEPENDENT_REVIEW_RESPONSE.md. Jest allocates disposable loopback replica sets and fresh databases; the browser harness generates its own fixture secrets and mocks upstream Google/email. Keep production supplier URLs and credentials out of the VM. Registry dependency audits run separately with registry-only connectivity; they are not supplier integration tests.

The current Windows workspace has no Docker/Podman runtime or installed WSL distribution. Its JavaScript/preloaded Node network guard passed preflight; native/OS-wide isolation was not established. **P1-05 remains OPEN until the VM boundary and native probes are executed and recorded.**

## P0-01 protected transport matrix still required

In a disposable Linux VM/network namespace with no external interface, bind a controlled HTTPS fixture to an otherwise public-unicast test address on a local dummy interface, port 443. Use isolated DNS/hosts configuration and a generated fixture CA trusted only by the test process. Do not add a loopback/private-address exception, alternate adapter, rejectUnauthorized=false, or a test bypass to supplierHttp.js.

Exercise the real Axios HTTP adapter through supplierHttp.create: trusted success; untrusted certificate; SAN mismatch; actual 302 reception without following Location; mixed public/private DNS; public answer followed by private answer on a separate request; socket lookup address selection; and credential absence at every rejected destination. Exercise all seven real adapters and exchangeRateSync through the same protected connection. Record DNS queries, accepted connections, received Authorization/body fields (fixture credentials only), and redirect-destination connection counts. The existing raw-https certificate test and port-refusal test do not fulfill this matrix. This environment could not run it: **P0-01 remains OPEN**.

## Shared freeze and recovery

All API, cron, polling, and recovery processes must reference the same absolute FINANCIAL_EMERGENCY_FILE on a durable shared filesystem. FINANCIAL_EMERGENCY_MODE=false alone cannot enable production without a valid shared marker directory. A missing/inaccessible parent freezes execution. Audit failures create and fsync a restrictive marker; restarts do not remove it. A filesystem outage or failed marker write must alert operators and trigger independently managed egress containment. Test shared storage failure and host power-loss behavior in staging; a local marker test is not a filesystem durability attestation.

On Windows use an operator-owned NTFS directory with narrowly scoped application create/write/read rights and inherited denial of Delete/DeleteChild on the freeze marker; recovery operators use a separate identity. Prove the application can create the marker but cannot delete/rename it, and every worker sees it before enabling execution. On Linux use an appropriately reviewed SELinux/AppArmor policy or equivalent coordinator: an ordinary writable directory does not itself prevent its application owner from unlinking a marker. No application endpoint thaws execution. An operator may remove a marker only after reviewing incomplete intents and reconciling financial/supplier state. Never use the disposable test cleanup as an operational thaw script.

There is an unavoidable interval between the last freeze check and an already in-flight database commit or network packet. Checks occur before dispatch and immediately before the reviewed financial commits. Dispatch fences preserve uncertainty across process death; they do not provide exactly-once supplier execution. Generic placement retries stay disabled. Use provider status/reference reconciliation; absence of a response is not a rejection.

## Audit grants and immutable retention

Create collections/indexes with a separate migration identity before application startup. The application must not have dbOwner, userAdmin, dropDatabase, dropCollection, collMod, or index-management privileges. Grant find/insert on securityevents and auditlogs, with domain read/write privileges restricted to the enumerated domain collections. Do not grant update/remove on either audit journal. Keep migration and emergency operator credentials out of application workers.

In a separately authorized disposable authenticated replica set, authenticate as the application principal and prove journal insert/find succeeds while update, replacement, delete, drop, collMod, grant changes, and index changes fail with Unauthorized. Exercise real application transactions under those grants. Repeat as the separate migration principal to prove required migrations can run. The unauthenticated MongoMemoryReplSet used here cannot establish grant enforcement; **these negative authorization tests remain unexecuted**.

Export committed journals and unmatched privileged INTENT records to an external append-only/immutable sink under a separate identity with retention/object lock; record delivery position and alert on lag. Inject exporter failure and restart it without losing or duplicating operation identity. No complete durable outbox/exporter or immutable sink was implemented in this continuation. MongoDB model hooks and ordinary collections are not tamper-proof. Transactional order/wallet/refund/deposit journals are implemented; unmatched request intents require investigation. **P1-03 remains OPEN.**

## Compatibility and reconciliation

- Node >=22.12.0 and a MongoDB replica set are required. Review all new journal/intent indexes with the migration identity; do not silently fall back to standalone production transactions.
- Replace supplier credentials with destination-bound v2 envelopes under independent keys. Confirm revocation externally. Legacy ciphertext and JWT-derived decryption must remain rejected.
- Regenerate reseller API tokens after sensitive identity changes/session migrations; never restore historical tokens to recover compatibility.
- Existing Google users with a stored googleId retain their path. Email-only collisions require the existing login method and an explicitly authorized account-linking/recovery workflow. Automatic email linking remains disabled; a complete new linking UI is not implemented.
- Generic supplier re-placement and bulk debt adjustment remain disabled. DispatchStartedAt/reference fences cannot be cleared to retry uncertain sales; reconcile first. There is no exactly-once external-execution claim.
- WalletOperationIntent records survive a worker death. GET /api/admin/wallet-operations and /:key are actor-scoped, require wallet permission and recent authentication, and provide COMMITTED/REJECTED/UNKNOWN references. A persisted REJECTED key always replays its original rejection; a new explicitly authorized operation needs a fresh key. Rejection and its audit commit together without a financial effect. UNKNOWN is not a failure or permission to repeat a payment with a fresh key. Use the same original operation and actor after reconciliation. Completed distinct payments of equal amounts remain distinct. Cross-device automatic replay is unsupported; do not transfer unresolved operations to another administrator.
- Browser request keys now use shared localStorage and Web Locks. Browsers without Web Locks refuse financial submission. Do not clear unresolved storage at logout; account identity is part of the operation. Older unscoped sessionStorage entries block new wallet submission until reconciled and explicitly cleared by an operator/user. Private storage is not an immutable ledger.
- Route /uploads/deposits and /uploads/targets through the authenticated backend. The proxy must never expose those directories or cached receipt bytes directly. Verify unauthenticated, cross-account, encoded-path and HEAD/range requests through the actual staging proxy.
- Raster uploads are decoded under resource limits. BMP support is restricted to bounded uncompressed 24/32-bit data with complete pixel bytes. PDFs have structural minimum checks and are isolated downloads, not certified malware-free documents. Existing receipts are preserved. Malware scanning/CDR, if required operationally, needs a separate quarantined service.
- Private Blob images are invalidated and revoked on session change; receipt links download original bytes without creating an opener. Downloads already saved by an authorized user cannot be revoked.
- Chromium must run as a non-root operating-system user with its sandbox enabled. No --no-sandbox or --disable-setuid-sandbox fallback is allowed. The restricted tool process could not launch Chrome; the browser regression was retried outside that process restriction with Chrome's own sandbox intact. Linux/non-root staging behavior remains to be verified.

Supplier revocation, host integrity, actual proxy/firewall/grants, credential/session/index migrations, and independent supplier/financial reconciliation remain external release gates. Production recovery is NOT READY.

# ShipIt — Isolated Build Execution Architecture & Threat Model

## 1. Trust Boundaries

- **Trusted Control Plane (`apps/api` Deployment Worker)**
  - Holds PostgreSQL, Redis, AES-256-GCM secret encryption keys, GitHub App private keys, short-lived installation access tokens, and Docker Engine API credentials/socket access.
  - Verifies project-to-installation links and `/installation/repositories` membership before source download.
  - Downloads and sanitizes GitHub commit tarballs completely in memory/bounded stream without host directory extraction or `git clone`.
  - Decrypts immutable `DeploymentEnvironmentVariable` snapshots in memory immediately before container creation and redacts known secrets from captured stdout/stderr before persistence.
  - Maintains PostgreSQL-authoritative leases (`clock_timestamp()`) and fencing tokens (`workerId` + `leaseToken`).

- **Untrusted Sandbox (`Docker Build Container`)**
  - Fresh disposable container created per deployment execution via structured Docker Engine REST API calls.
  - Executes `installCommand` and `buildCommand` solely inside `/workspace` as fixed unprivileged non-root UID/GID `10001:10001`.
  - **Never** receives: Docker socket/daemon credentials, host environment variables, GitHub App private keys or installation access tokens, PostgreSQL/Redis credentials, host filesystem directory mounts, or privileged/host namespaces.
  - Never executes `startCommand` (no serving/public routing in this phase).

## 2. Enforced Hardening Controls

- Fixed unprivileged non-root `User: "10001:10001"`
- `Privileged: false`
- `CapDrop: ["ALL"]`
- `SecurityOpt: ["no-new-privileges:true"]`
- `ReadonlyRootfs: true`
- `NetworkDisabled: true` and `HostConfig.NetworkMode: "none"` (no outbound network by default)
- Isolated PID/IPC namespaces (never `host`)
- Zero host bind mounts, zero Docker socket mounts, zero devices
- Bounded writable `tmpfs` mounts for `/workspace` (`rw,nosuid,nodev,size=...`) and `/tmp` (`rw,noexec,nosuid,nodev,size=...`)
- Resource limits: `NanoCpus`, `Memory` + equal `MemorySwap`, `PidsLimit`
- Hard execution timeout (`BUILD_SANDBOX_TIMEOUT_MS`) and cooperative worker `AbortSignal` (`SIGKILL` + forced container removal)
- Source archive caps (`maxSourceArchiveBytes`, `maxSourceFiles`, `maxExtractedBytes`) and symlink/hardlink/traversal/device rejection
- Controlled output validation via Docker `GET /containers/{id}/archive` with path/type/file-count/byte limits (raw artifact persistence and serving deferred to dedicated object storage)

## 3. Unsupported Configurations & Runtime Limitations

1. **Nested Docker Builds (`runtime = "DOCKER"`):** Not supported inside a capability-dropped `no-new-privileges` sandbox with no Docker socket. Fails closed with `BUILD_CONFIGURATION_UNSUPPORTED`.
2. **Network-Disabled Package Installation:** Because `NetworkMode: "none"` blocks external network egress, package install commands requiring live registry downloads fail safely unless dependencies are vendored/offline-cached or a dedicated audited egress/mirror mechanism is implemented in a future milestone.
3. **Build Secret Exposure Risk:** Build scripts execute with read access to all environment variables passed into `Env`. Output log redaction reduces accidental secret disclosure in persisted logs, **not** malicious build script behavior (e.g., intentionally encoding or printing secrets outside verbatim matches, or embedding secrets into build artifacts). Network isolation (`none`) and deferring public artifact serving reduce exfiltration paths.
4. **Crash Cleanup & Orphan Reconciliation:** Worker `finally` blocks send `SIGKILL` and force-remove containers after execution, timeout, or cancellation (logging failures without container IDs). Containers are labeled (`shipit.managed=true`, `shipit.deployment_id`, `shipit.project_id`, `shipit.worker_id`, `shipit.attempt_count` — never `leaseToken` or credentials) and reconciled automatically on every `DeploymentWorker` sweep (`runSingleCycle`) after `reclaimExpiredLeasesSafely`. Before removing any candidate container over Docker HTTP, `reconcileOrphanedSandboxContainers` calls `fenceContainerDeploymentForRemovalSafely` in a short `FOR UPDATE OF d SKIP LOCKED` transaction using PostgreSQL `clock_timestamp()`: if the deployment row is currently locked (`LOCKED_OR_IN_FLIGHT`) or holds an unexpired lease for the same `worker_id` + `attempt_count`, the container is spared; if the attempt lease is expired for that container, the transaction atomically reclaims/clears `lease_token` and `worker_id` before committing and authorizing Docker removal (preventing late worker renewal from racing with container removal while never holding DB locks across Docker HTTP calls); if a newer attempt (`attempt_count`) or worker now owns the deployment, the older attempt's container is removed safely without disturbing the active attempt's container. Unlabeled containers (`shipit.managed !== 'true'`) are never touched. Residual limitation: PostgreSQL and Docker Engine do not share 2PC transactions, so if Docker `removeContainer` fails transiently or crashes after fencing commits, cleanup waits until the next sweep (where terminal/superseded status still authorizes removal by distinct container ID).
5. **Remote Docker mTLS & Daemon Compromise Risk:** In `NODE_ENV=production`, remote `DOCKER_HOST` endpoints require `DOCKER_TLS_VERIFY=1` with verified `DOCKER_CERT_PATH` (`ca.pem`, `cert.pem`, `key.pem`); plaintext `http://` and unverified `tcp://` are rejected. Any worker granted Docker daemon access effectively holds host-equivalent privileges over the Docker daemon; isolate the Docker host from API/database networks and use single-use ephemeral workers.
6. **Host-Kernel Residual Risk (Multi-Tenant Production Requirement):** Standard Docker Engine (`runc`) shares the host Linux kernel across containers. Docker alone is **not** a sufficient hostile multi-tenant isolation boundary. Production multi-tenant untrusted builds require stronger hardware/kernel isolation such as **Firecracker microVMs**, **Kata Containers**, or **gVisor (`runsc`)** running on disposable single-use worker hosts without Docker socket exposure to untrusted tenants.

---

## 4. Private Build Artifact Storage & Retrieval (Phase 2.3.3.3)

### Architecture & Provider Selection
- **Provider Abstraction:** Defined `ArtifactStorageProvider` (`putObject`, `headObject`, `getObjectStream`, `deleteObject`) in `apps/api/src/services/artifactStorage.ts`.
  - **Production Adapter (`S3ArtifactStorageAdapter`):** Uses `@aws-sdk/client-s3` against private S3-compatible buckets (AWS S3, Cloudflare R2, MinIO, etc.) with streaming payloads where provided, bounded transient retries (`429`/`5xx`/network timeouts with exponential backoff + jitter), `ChecksumSHA256` verification, and idempotent `DELETE`. No public ACL is ever set.
  - **Local Development/Test Adapter (`LocalArtifactStorageAdapter`):** Writes atomically via temp file + `fs.rename`, blocks symlinks via `lstat`, and enforces root-boundary traversal checks. Rejected fail-closed at startup when `NODE_ENV=production`.
  - **Startup Configuration (`parseArtifactStorageEnv` in `apps/api/src/config/artifactStorage.ts`):**
  - Disabled by default (`ARTIFACT_STORAGE_ENABLED=false`). When enabled, `ARTIFACT_STORAGE_PROVIDER` (`local` or `s3`) is mandatory with zero silent fallback.
  - In `NODE_ENV=production`: `local` is forbidden, S3 `ARTIFACT_S3_ENDPOINT` must use `https://` without embedded credentials, and `ARTIFACT_S3_LIFECYCLE_RULE_CONFIGURED=true` is mandatory as an **operator-provided attestation** confirming an S3 bucket lifecycle backstop is configured. ShipIt does **not** call `GetBucketLifecycleConfiguration` or remotely verify external bucket policies at startup; indefinite application tombstones (`deleted_at = NULL` for failed uploads) remain the primary safeguard, while operators must configure and verify:
    - Prefix scope: `projects/` (or `<ARTIFACT_S3_KEY_PREFIX>/projects/` when `ARTIFACT_S3_KEY_PREFIX` is set).
    - Expiration: expire non-current or orphaned objects matching retention (`>= ARTIFACT_RETENTION_DAYS`, e.g. `30` days), and abort incomplete multipart uploads after `1` day. Notice that mocked unit tests do not verify an external S3 bucket's lifecycle configuration.
  - Local setup requires `ARTIFACT_STORAGE_ENABLED=true`, `ARTIFACT_STORAGE_PROVIDER=local`, and `ARTIFACT_LOCAL_DIR=./.shipit-artifacts`.

### Data Model, Upload Integrity & Lease Fencing
- **Schema (`DeploymentArtifact`):** Additive model indexed on `(project_id, deployment_id, created_at)` and guarded by PostgreSQL partial unique index `deployment_artifacts_one_available_per_deployment_idx` (`WHERE state = 'AVAILABLE'`) so concurrent retries cannot publish conflicting artifacts for the same deployment.
- **Lifecycle States:** `UPLOADING -> AVAILABLE -> EXPIRED -> DELETED`, or `UPLOADING -> FAILED` (terminal object cleanup retains `FAILED` state while setting `deletedAt`).
- **3-Phase Saga (Zero DB Locks During Storage HTTP):**
  1. Worker validates Docker output via `inspectAndPackSandboxOutputArtifact`, repacking regular files into a sanitized canonical USTAR `.tar.gz` bounded by `ARTIFACT_MAX_BYTES` and computing SHA-256.
  2. Short `FOR UPDATE` PostgreSQL transaction (`reserveUploadWithLeaseSafely`) verifies `worker_id`, `lease_token`, `attempt_count`, `!lease_expired` (`clock_timestamp()`), `RUNNING`, and `cancel_requested_at IS NULL`, then persists an `UPLOADING` row using deterministic key `projects/<projectId>/deployments/<deploymentId>/attempts/<attemptCount>/<artifactId>.tar.gz`.
  3. Storage `putObject` + `headObject` execute outside DB transactions with `abortSignal` cancellation/lease-loss support, then `completeWithLeaseSafely` atomically publishes `UPLOADING -> AVAILABLE`, `DEPLOYMENT_ARTIFACT_UPLOADED`, and `DEPLOYMENT_SUCCEEDED` inside a single lease-fenced transaction.

### Authenticated Retrieval & Cleanup
- **API Endpoints (`/api/v1/projects/:projectId/deployments/:deploymentId/artifact` and `.../download` + `/api/projects/...` parity):**
  - Enforces `requireAuth` + `requireProjectPermission('deployment:read', { hideAccessDeniedAsNotFound: true })`.
  - Metadata DTOs omit internal `objectKey`, filesystem paths, bucket/endpoint info, and `workerId`.
  - Chosen design: **Authenticated API streaming** (`Content-Type: application/gzip`, `Content-Disposition: attachment; filename="shipit-artifact-<sha>-<dep>.tar.gz"`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, streaming SHA-256 verification) so revoked project members lose download access immediately without browser CORS complexity or leaked S3 URLs. Presigned URL generation remains a future option if edge offloading is introduced.
- **Orphan & Retention Reconciliation:**
  - `deploymentArtifactService.reconcileOrphanedAndExpiredArtifacts` transitions `AVAILABLE` artifacts whose `expires_at <= clock_timestamp()` to `EXPIRED`, fences dead/superseded/expired `UPLOADING` rows to `FAILED` (`FOR UPDATE SKIP LOCKED`), deletes orphaned/expired/failed objects outside DB transactions, and marks `deletedAt` / `DELETED`.
  - **Indefinite Cleanup Tombstones & Worker Claims (No Time-Based Permanent Retirement for Uploads):** Because a client-side HTTP `AbortSignal.timeout()` cannot cancel a committed remote S3 `PutObject` after payload transmission (nor is the check before `fsp.rename` atomic with the OS rename syscall), no finite application grace period can guarantee zero late object creation. Therefore, `FAILED` / aborted / orphaned upload tombstones are **never** retired based solely on elapsed time: `deleted_at` stays `NULL` indefinitely across `tombstone_checked_at` and `cleanup_attempts`. Each sweep acquires rows via `FOR UPDATE OF a SKIP LOCKED` + a 30s `cleanup_claim_token`/`cleanup_claimed_until` lease (recovering crashed workers cleanly after 30s), runs idempotent `deleteObject` outside DB transactions, and schedules the next verification via bounded exponential backoff (`uploadTimeoutMs + 15s -> 2x -> 4x ...`, capped at 6 hours steady-state). Thus objects appearing 24+ hours after prior successful deletions are still removed by later sweeps. Only `EXPIRED` artifacts (whose uploads had already completed cleanly when published `AVAILABLE`) transition to `DELETED` (`deleted_at` stamped) after storage deletion. `LocalArtifactStorageAdapter` additionally enforces `uploadTimeoutMs` via `AbortSignal.timeout`, cleans `<artifact>.<uuid>.tmp` siblings on `deleteObject`, tracks active in-process `.tmp` paths (`activeTempPaths`), and coordinates `sweepStaleTempFiles` (`DEFAULT_ARTIFACT_STALE_TEMP_MAX_AGE_MS = 120_000`, `61_000..660_000` derived from `ARTIFACT_UPLOAD_TIMEOUT_MS + 60_000`) against PostgreSQL active `UPLOADING` worker leases (`listActiveUploadingObjectKeysSafely`) so slow or paused active workers never lose an active `.tmp` file regardless of `mtime` age, while crashed/abandoned `.tmp` files are recovered once leases expire.
- **Hard-Delete Cascade Guard & Retention Protection:** API project deletion (`DELETE /projects/:id`) performs soft-archival (`archivedAt`), retaining `DeploymentArtifact` tombstones indefinitely. At the database layer, PostgreSQL trigger `deployment_artifacts_prevent_unreconciled_delete` (`BEFORE DELETE` on `deployment_artifacts`, SQLSTATE `23001`) rejects any direct SQL or ORM `ON DELETE CASCADE` (`projects` or `deployments`) deletion while any artifact row has `deleted_at IS NULL`. Completed artifacts (`AVAILABLE` / `EXPIRED`) may be deleted and retired via `deploymentArtifactService.purgeProjectArtifactsForDeletion(projectId)` outside DB transactions; however, `FAILED` upload tombstones are **never** retired merely because a single `deleteObject` call succeeded, and `purgeProjectArtifactsForDeletion` fails closed with `PROJECT_ARTIFACT_CLEANUP_PENDING` (`409`) whenever any unresolved `FAILED` tombstone remains (`deleted_at IS NULL`). External S3 bucket lifecycle expiration rules remain defense-in-depth, never treated as verified at runtime.
- **Known Limitations & Monitoring:**
  - Public deployment hosting/serving and CDN distribution remain deferred.
  - If a project or deployment is hard-deleted via SQL cascade outside normal archiving (`archivedAt`), storage objects without DB rows require periodic storage-bucket lifecycle policies (e.g. S3 lifecycle expiration rules) for reclamation.
  - Monitor `DEPLOYMENT_ARTIFACT_FAILED` events, `reconcileOrphanedAndExpiredArtifacts` failed deletes, and S3 4xx/5xx metrics.

---

## 5. Standalone Worker Process Architecture & Lifecycle (Phase 2.4.1)

- **Process Separation (`server.ts` vs. `worker.ts`):**
  - **Control-Plane API ([server.ts](apps/api/src/server.ts)):** Serves HTTP routes (`/api/v1/...` and `/api/...`), authenticates users, enforces RBAC, enqueues deployments in PostgreSQL, and optionally publishes Redis wake-up nudges. Does **not** run `DeploymentWorker` and does **not** require `DOCKER_HOST`, `DOCKER_CERT_PATH`, `BUILD_SANDBOX_ENABLED=true`, or `WORKER_*` configuration.
  - **Deployment Worker ([worker.ts](apps/api/src/worker.ts)):** Runs `createDeploymentWorker()` independently via PostgreSQL-authoritative `FOR UPDATE SKIP LOCKED` job claiming, `SandboxedDeploymentExecutor`, container orphan reconciliation (`reconcileOrphanedSandboxContainers`), and artifact reconciliation (`reconcileOrphanedAndExpiredArtifacts`).
- **Configuration Isolation & Production Safety (`parseWorkerEnv` in [worker.ts config](apps/api/src/config/worker.ts)):**
  - `WORKER_POLL_INTERVAL_MS` (`500..60000`, default `2000`)
  - `WORKER_LEASE_DURATION_MS` (`10000..600000`, default `60000`)
  - `WORKER_HEARTBEAT_INTERVAL_MS` (`1000..120000`, default `15000`; must satisfy `heartbeatIntervalMs < leaseDurationMs / 2`)
  - `WORKER_REDIS_WAKEUP_ENABLED` (optional boolean; defaults to enabled when `REDIS_URL` is configured, non-fatal fallback to PostgreSQL polling if Redis connect fails transiently at runtime)
  - In `NODE_ENV=production` worker mode, startup fails closed unless `BUILD_SANDBOX_ENABLED=true`, `ARTIFACT_STORAGE_ENABLED=true` (`s3` only; `local` rejected), PostgreSQL health check passes, and Docker daemon `ping()` + pinned `BUILD_SANDBOX_IMAGE` check succeed.
- **Commands:**
  - Development: `npm run worker:dev --workspace=@shipit/api` (`tsx watch src/worker.ts`)
  - Production: `npm run build --workspace=@shipit/api && npm run worker:start --workspace=@shipit/api` (`node dist/worker.js`)
- **Graceful Shutdown & Forced Termination Recovery:**
  - Repeated `SIGINT` / `SIGTERM` signals are deduplicated into one idempotent shutdown sequence:
    1. Calls `worker.stop()`, stopping new deployment claims while waiting cleanly for any in-flight build/upload or reconciliation cycle to persist its outcome with heartbeats kept active.
    2. Disconnects the dedicated Redis wake-up subscriber and shared Redis client only after `worker.stop()` settles.
    3. Disconnects Prisma cleanly and exits (`0` cleanly, `1` if cleanup errors occurred).
  - Never marks in-flight work `SUCCEEDED` or `CANCELLED` solely to exit early. If killed forcibly (`SIGKILL`) before graceful stop finishes, PostgreSQL lease expiration (`lease_expires_at <= clock_timestamp()`), `reclaimExpiredLeasesSafely()`, `reconcileOrphanedSandboxContainers()`, and `reconcileOrphanedAndExpiredArtifacts()` automatically recover stalled deployments, orphan containers, and partial artifacts on surviving/restarted workers.
  - Live S3 integration against an external S3 provider (AWS S3/R2/MinIO) is not run in offline CI; S3 adapter logic was tested with a mock `S3Client` and local storage/worker/API paths were tested against real PostgreSQL and filesystem storage.

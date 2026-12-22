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

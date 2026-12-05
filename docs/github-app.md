# GitHub App Foundation (Phase 2.2.1)

ShipIt integrates with GitHub via a **GitHub App** (not personal access tokens). All GitHub App credentials and private-key operations remain strictly on the backend (`apps/api`).

---

## 1. Environment Variables

All seven variables below are **backend-only** and must never be prefixed with `VITE_` or exposed to the frontend:

| Variable | Required When Enabled | Sensitivity | Description |
| --- | --- | --- | --- |
| `GITHUB_APP_ID` | Yes | Public / App ID | Positive integer App ID assigned by GitHub |
| `GITHUB_APP_CLIENT_ID` | Yes | App Client ID | GitHub App OAuth Client ID (`Iv1....`) |
| `GITHUB_APP_CLIENT_SECRET` | Yes | **Secret (Backend-only)** | GitHub App OAuth Client Secret (min 8 chars) |
| `GITHUB_APP_PRIVATE_KEY` | Yes | **Secret (Backend-only)** | RSA private key in PEM format (supports multiline or `\n`-escaped single line) |
| `GITHUB_APP_NAME` | Yes | Public / Slug | GitHub App URL slug (`[a-zA-Z0-9-]+`) |
| `GITHUB_APP_WEBHOOK_SECRET` | Yes | **Secret (Backend-only)** | Webhook HMAC verification secret (min 8 chars) |
| `GITHUB_APP_CALLBACK_URL` | Yes | Config URL | OAuth callback URL (`http://` or `https://`) |

> **Backend-Only Rule:** `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_APP_WEBHOOK_SECRET` (plus any signed App JWTs or installation tokens) must never be logged, returned in API error payloads, or stored in frontend code.

---

## 2. Running Without GitHub Integration (Local Development)

GitHub App integration is **intentionally optional** during local development:

- Leave **all seven** `GITHUB_APP_*` variables unset or blank in `.env` (this is the default in `.env.example`).
- `apps/api` starts normally with `env.github.enabled === false`.
- Phase 1 authentication and Phase 2.1 project/RBAC APIs continue working without GitHub credentials.
- If **some** `GITHUB_APP_*` variables are set while others are missing or malformed, startup fails fast with an actionable validation error (without echoing secret values).

---

## 3. Creating & Configuring a GitHub App

1. Navigate to **GitHub Settings -> Developer settings -> GitHub Apps -> New GitHub App**.
2. Set:
   - **GitHub App name**: e.g. `shipit-local-dev` (becomes `GITHUB_APP_NAME`)
   - **Homepage URL**: `http://localhost:5173`
   - **Callback URL**: `http://localhost:4000/api/v1/github/callback` (`GITHUB_APP_CALLBACK_URL`)
   - **Webhook**: Configure URL and generate a strong secret (`GITHUB_APP_WEBHOOK_SECRET`)
3. Under **Permissions & events**, configure repository metadata/contents read permissions (scoped to later deployment phases).
4. After creating the app:
   - Copy **App ID** -> `GITHUB_APP_ID`
   - Copy **Client ID** -> `GITHUB_APP_CLIENT_ID`
   - Generate a **Client Secret** -> `GITHUB_APP_CLIENT_SECRET`
   - Generate a **Private Key** (`.pem` file) -> `GITHUB_APP_PRIVATE_KEY`
5. For single-line `.env` files, convert newlines to `\n` and wrap in double quotes:
   ```env
   GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----\n"
   ```

---

## 4. Module Boundaries (`apps/api/src/integrations/github/`)

- `config/github.ts`: Environment parsing, private-key PEM normalization, and RSA key validation.
- `github.types.ts`: Domain contracts and DI interfaces (`GitHubAppAuthProvider`, `GitHubApiClient`, `GitHubInstallationManager`).
- `github.errors.ts`: Secret-redacting error hierarchy (`GitHubConfigurationError`, `GitHubNotConfiguredError`, `GitHubAuthenticationError`, `GitHubApiError`).
- `github.auth.ts`: `GitHubAppAuthService` for `RS256` App JWT signing without exposing private key fields.
- `github.client.ts`: `FetchGitHubApiClient` REST transport with injectable `fetchFn`, API versioning headers, timeouts, and token redaction.
- `github.installation.ts`: `GitHubInstallationService` dependency boundary and OAuth installation flow orchestration.
- `github.state.ts`: `RedisOAuthStateStore` (atomic `GETDEL` single-use state consumption with SHA-256 hashed keys and TTL; required in production via `REDIS_URL`).
- `github.oauth.ts`: `GitHubOAuthService` (`POST https://github.com/login/oauth/access_token` code exchange with strict timeouts and secret redaction).
- `github.identity.ts`: `GitHubIdentityService` (`GET /user` identity retrieval and paginated `GET /user/installations` ownership verification).

## 5. Installation Flow Endpoints (Phase 2.2.2)

- `GET /api/v1/github/status` (authenticated): Returns `{ configured, appName }` without exposing secrets.
- `GET /api/v1/github/install` (authenticated): Generates single-use CSRF `state` bound to `req.auth.userId` and responds `302` to `https://github.com/apps/{app-name}/installations/new?state=...`.
- `POST /api/v1/github/install` (authenticated): Same state generation returning `{ redirectUrl, expiresAt }` for SPA clients using `Authorization: Bearer` headers.
- `GET /api/v1/github/callback`: Validates callback parameters, atomically consumes `state`, exchanges `code`, verifies GitHub user identity and `installation_id` ownership, and rejects spoofing/replay/open redirects.

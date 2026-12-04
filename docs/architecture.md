# ShipIt Architecture — Phase 1 & Phase 2.1

## Monorepo Layout

- `apps/api`: Express + TypeScript REST API (`@shipit/api`)
- `apps/web`: React + TypeScript + Vite SPA (`@shipit/web`)
- `packages/shared`: Shared Zod validation schemas and API DTOs (`@shipit/shared`)

## Backend Layering

1. **Routes** (`src/routes`): Route registration, `validateRequest` Zod middleware, `requireAuth` JWT guard, and `requireProjectPermission` RBAC guard.
2. **Controllers** (`src/controllers`): HTTP transport translation (headers, cookies, status codes, `ApiSuccessResponse` envelope).
3. **Services** (`src/services`): Business rules, password hashing, JWT issuance, refresh-token rotation, project lifecycle, and centralized project authorization (`authorizationService`).
4. **Repositories** (`src/repositories`): Prisma data-access layer and atomic `$transaction` operations.
5. **Middleware** (`src/middleware`): Request ID propagation (`X-Request-Id`), structured Pino request logging, Zod validation, JWT verification, RBAC permission verification, and centralized error mapping.

## Authentication Flow

- **Access tokens**: Short-lived JWT (`15m` default) signed with `JWT_ACCESS_SECRET` and sent in `Authorization: Bearer <token>`.
- **Refresh tokens**: 48-byte cryptographically random opaque tokens stored only as SHA-256 hashes in PostgreSQL (`refresh_tokens.token_hash`), delivered to clients via `HttpOnly`, `SameSite=Lax` cookies scoped to `/api/v1/auth`.
- **Rotation & Reuse Detection**: Each `/api/v1/auth/refresh` atomically revokes the presented token and issues a successor within the same `family_id`. Presenting a previously revoked token revokes the entire token family.

## Project Management & RBAC (Phase 2.1)

- **Atomic Ownership**: Creating a project creates the `Project` record and the `OWNER` `ProjectMember` record in a single Prisma `$transaction`.
- **Non-Destructive Archival**: `DELETE /api/projects/:projectId` (and `/api/v1/projects/:projectId`) sets `projects.archived_at`, removing the project from active queries while preserving referential audit records.
- **Role-Based Access Control**:
  - `OWNER`: Full access, project update & archival, full member/role management (with last-owner protection).
  - `ADMIN`: Read & update project, manage non-owner members (cannot assign or modify `OWNER` privileges, cannot archive project).
  - `DEVELOPER`: Read project & members, permitted for future dev operations, denied administrative updates and member management.
  - `VIEWER`: Read-only access to project & members.

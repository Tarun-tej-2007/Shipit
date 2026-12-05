# ShipIt

ShipIt is a developer-focused deployment platform designed to connect GitHub repositories, configure projects, trigger builds, deploy applications, and monitor deployment logs.

> **Current Status:** Phase 1 — Foundation & Backend Architecture

---

## Technology Stack

**Frontend (`apps/web`)**
- React 19 + TypeScript + Vite
- Tailwind CSS
- React Router
- TanStack Query

**Backend (`apps/api`)**
- Node.js + Express + TypeScript
- PostgreSQL + Prisma ORM
- Zod request & environment validation
- JWT access tokens + bcrypt password hashing + HttpOnly refresh-token rotation
- Pino structured JSON logging
- Redis integration planned for future phases

**Shared (`packages/shared`)**
- Shared Zod schemas and TypeScript API contracts

**Testing**
- Vitest + Supertest

---

## Monorepo Structure

```text
shipit/
  apps/
    api/          # Express + Prisma backend API
    web/          # React + Vite frontend shell
  packages/
    shared/       # Shared Zod schemas & TypeScript contracts
  docs/           # Architecture documentation
  docker-compose.yml
  .env.example
  README.md
```

---

## Prerequisites

- **Node.js** `>= 20.0.0` (tested on Node 24)
- **npm** `>= 10.0.0`
- **Docker & Docker Compose** (for local PostgreSQL) or a local PostgreSQL 16+ instance

---

## Installation

Install all workspace dependencies from the repository root:

```bash
npm install
```

Build the shared workspace package before running type checks or standalone apps:

```bash
npm run build --workspace=@shipit/shared
```

---

## Environment Setup

1. Copy `.env.example` to `.env` at the repository root (and optionally `apps/api/.env` if running API commands directly from `apps/api`):

```bash
cp .env.example .env
```

2. Update `.env` with real values for local development—especially `JWT_ACCESS_SECRET` (minimum 32 characters) and `DATABASE_URL`. Never commit `.env` files or real secrets.

Key variables:
- `NODE_ENV`: `development` | `production` | `test`
- `API_PORT`: API server port (default `4000`)
- `CORS_ORIGIN`: Comma-separated allowed origins (default `http://localhost:5173`)
- `DATABASE_URL`: PostgreSQL connection string
- `JWT_ACCESS_SECRET`: Secret key for signing short-lived JWT access tokens (`>= 32` chars)
- `JWT_ACCESS_EXPIRES_IN`: Access token TTL (default `15m`)
- `REFRESH_TOKEN_TTL_DAYS`: Refresh token TTL in days (default `7`)
- `BCRYPT_SALT_ROUNDS`: bcrypt cost factor (default `12`)
- `VITE_API_URL`: Frontend API base URL (default `http://localhost:4000/api/v1`)

### Optional GitHub App Configuration (Phase 2.2.1)

GitHub App integration is **optional during local development**—leave all `GITHUB_APP_*` variables unset to run ShipIt without GitHub integration. To enable it, configure all 7 backend-only variables (`GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_NAME`, `GITHUB_APP_WEBHOOK_SECRET`, `GITHUB_APP_CALLBACK_URL`). Never expose GitHub secrets to the frontend (`VITE_*`). See [docs/github-app.md](docs/github-app.md) for setup instructions.

---

## Database Setup & Migrations

Start local PostgreSQL via Docker Compose:

```bash
docker compose up -d postgres
```

Generate the Prisma client and apply database migrations:

```bash
npm run db:generate
npm run db:migrate
```

For production deployments (non-interactive migration apply):

```bash
npm run db:migrate:deploy
```

Inspect data with Prisma Studio:

```bash
npm run db:studio
```

---

## Development Commands

Run both API and frontend concurrently:

```bash
npm run dev
```

Or run them independently:

```bash
# Backend API (http://localhost:4000)
npm run dev:api

# Frontend Web (http://localhost:5173)
npm run dev:web
```

Build all workspaces:

```bash
npm run build
```

---

## Verification & Testing Commands

Run backend integration tests (Vitest + Supertest against PostgreSQL):

```bash
npm test
```

Run TypeScript type checking across all workspaces:

```bash
npm run typecheck
```

Run ESLint across the repository:

```bash
npm run lint
```

---

## Phase 1 API Endpoints

- `GET /api/v1/health` — Service & database health check
- `POST /api/v1/auth/register` — Register user, issue access token & HttpOnly refresh cookie
- `POST /api/v1/auth/login` — Authenticate user, issue access token & HttpOnly refresh cookie
- `POST /api/v1/auth/refresh` — Rotate refresh token & issue new access token
- `POST /api/v1/auth/logout` — Revoke current refresh token & clear cookie
- `POST /api/v1/auth/logout-all` — Revoke all refresh tokens for the authenticated user (protected)
- `GET /api/v1/auth/me` — Fetch authenticated user profile (protected)

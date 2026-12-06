-- CreateEnum
CREATE TYPE "GitHubAccountType" AS ENUM ('USER', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "GitHubInstallationStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'DISCONNECTED', 'UNINSTALLED');

-- CreateTable
CREATE TABLE "github_installations" (
    "id" UUID NOT NULL,
    "github_installation_id" BIGINT NOT NULL,
    "app_id" BIGINT NOT NULL,
    "account_id" BIGINT NOT NULL,
    "account_login" TEXT NOT NULL,
    "account_type" "GitHubAccountType" NOT NULL,
    "target_type" TEXT NOT NULL,
    "repository_selection" TEXT NOT NULL DEFAULT 'selected',
    "permissions" JSONB NOT NULL DEFAULT '{}',
    "status" "GitHubInstallationStatus" NOT NULL DEFAULT 'ACTIVE',
    "connected_by_user_id" UUID NOT NULL,
    "connected_github_user_id" BIGINT NOT NULL,
    "connected_github_login" TEXT NOT NULL,
    "suspended_at" TIMESTAMP(3),
    "disconnected_at" TIMESTAMP(3),
    "uninstalled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_installations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_github_installations" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "github_installation_id" UUID NOT NULL,
    "linked_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_github_installations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "github_installations_github_installation_id_key" ON "github_installations"("github_installation_id");

-- CreateIndex
CREATE INDEX "github_installations_connected_by_user_id_status_idx" ON "github_installations"("connected_by_user_id", "status");

-- CreateIndex
CREATE INDEX "github_installations_account_id_idx" ON "github_installations"("account_id");

-- CreateIndex
CREATE INDEX "github_installations_status_idx" ON "github_installations"("status");

-- CreateIndex
CREATE UNIQUE INDEX "project_github_installations_project_id_key" ON "project_github_installations"("project_id");

-- CreateIndex
CREATE INDEX "project_github_installations_github_installation_id_idx" ON "project_github_installations"("github_installation_id");

-- CreateIndex
CREATE INDEX "project_github_installations_linked_by_user_id_idx" ON "project_github_installations"("linked_by_user_id");

-- AddForeignKey
ALTER TABLE "github_installations" ADD CONSTRAINT "github_installations_connected_by_user_id_fkey" FOREIGN KEY ("connected_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_github_installations" ADD CONSTRAINT "project_github_installations_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_github_installations" ADD CONSTRAINT "project_github_installations_github_installation_id_fkey" FOREIGN KEY ("github_installation_id") REFERENCES "github_installations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_github_installations" ADD CONSTRAINT "project_github_installations_linked_by_user_id_fkey" FOREIGN KEY ("linked_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

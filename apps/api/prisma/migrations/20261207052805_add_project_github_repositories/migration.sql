-- CreateEnum
CREATE TYPE "ProjectGitHubRepositorySyncStatus" AS ENUM ('ACTIVE', 'ARCHIVED', 'DISABLED', 'INACCESSIBLE', 'DELETED', 'INSTALLATION_INACTIVE');

-- CreateTable
CREATE TABLE "project_github_repositories" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "project_github_installation_id" UUID NOT NULL,
    "github_installation_id" BIGINT NOT NULL,
    "github_repository_id" BIGINT NOT NULL,
    "owner_login" TEXT NOT NULL,
    "owner_type" "GitHubAccountType" NOT NULL,
    "name" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "description" TEXT,
    "is_private" BOOLEAN NOT NULL,
    "default_branch" TEXT NOT NULL,
    "html_url" TEXT NOT NULL,
    "archived" BOOLEAN NOT NULL DEFAULT false,
    "disabled" BOOLEAN NOT NULL DEFAULT false,
    "sync_status" "ProjectGitHubRepositorySyncStatus" NOT NULL DEFAULT 'ACTIVE',
    "last_synced_at" TIMESTAMP(3) NOT NULL,
    "selected_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_github_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "project_github_repositories_project_id_key" ON "project_github_repositories"("project_id");

-- CreateIndex
CREATE INDEX "project_github_repositories_project_github_installation_id_idx" ON "project_github_repositories"("project_github_installation_id");

-- CreateIndex
CREATE INDEX "project_github_repositories_github_installation_id_idx" ON "project_github_repositories"("github_installation_id");

-- CreateIndex
CREATE INDEX "project_github_repositories_github_repository_id_idx" ON "project_github_repositories"("github_repository_id");

-- CreateIndex
CREATE INDEX "project_github_repositories_selected_by_user_id_idx" ON "project_github_repositories"("selected_by_user_id");

-- CreateIndex
CREATE INDEX "project_github_repositories_sync_status_idx" ON "project_github_repositories"("sync_status");

-- AddForeignKey
ALTER TABLE "project_github_repositories" ADD CONSTRAINT "project_github_repositories_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_github_repositories" ADD CONSTRAINT "project_github_repositories_project_github_installation_id_fkey" FOREIGN KEY ("project_github_installation_id") REFERENCES "project_github_installations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_github_repositories" ADD CONSTRAINT "project_github_repositories_selected_by_user_id_fkey" FOREIGN KEY ("selected_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

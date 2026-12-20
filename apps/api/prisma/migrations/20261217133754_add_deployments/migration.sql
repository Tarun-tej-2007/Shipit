-- CreateEnum
CREATE TYPE "DeploymentStatus" AS ENUM ('QUEUED', 'CANCELLED');

-- CreateTable
CREATE TABLE "deployments" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "environment_id" UUID,
    "environment_type" "ProjectEnvironmentType" NOT NULL,
    "environment_name" TEXT NOT NULL,
    "environment_slug" TEXT NOT NULL,
    "project_github_repository_id" UUID,
    "github_installation_id" BIGINT NOT NULL,
    "github_repository_id" BIGINT NOT NULL,
    "repository_owner" TEXT NOT NULL,
    "repository_name" TEXT NOT NULL,
    "repository_full_name" TEXT NOT NULL,
    "repository_html_url" TEXT NOT NULL,
    "repository_is_private" BOOLEAN NOT NULL,
    "repository_default_branch" TEXT NOT NULL,
    "git_ref" TEXT NOT NULL,
    "commit_sha" TEXT NOT NULL,
    "commit_message" TEXT,
    "status" "DeploymentStatus" NOT NULL DEFAULT 'QUEUED',
    "status_reason" TEXT,
    "framework" "DeploymentFramework" NOT NULL,
    "runtime" "DeploymentRuntime" NOT NULL,
    "runtime_version" TEXT,
    "package_manager" "DeploymentPackageManager",
    "install_command" TEXT,
    "build_command" TEXT,
    "start_command" TEXT,
    "root_directory" TEXT NOT NULL DEFAULT '.',
    "output_directory" TEXT,
    "build_metadata" JSONB NOT NULL DEFAULT '{}',
    "environment_config_overrides" JSONB NOT NULL DEFAULT '{}',
    "idempotency_key" TEXT,
    "request_fingerprint" TEXT,
    "created_by_user_id" UUID NOT NULL,
    "cancelled_by_user_id" UUID,
    "queued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "deployments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "deployments_project_id_created_at_id_idx" ON "deployments"("project_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "deployments_project_id_environment_id_created_at_id_idx" ON "deployments"("project_id", "environment_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "deployments_project_id_status_created_at_id_idx" ON "deployments"("project_id", "status", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "deployments_environment_id_idx" ON "deployments"("environment_id");

-- CreateIndex
CREATE INDEX "deployments_project_github_repository_id_idx" ON "deployments"("project_github_repository_id");

-- CreateIndex
CREATE INDEX "deployments_created_by_user_id_idx" ON "deployments"("created_by_user_id");

-- CreateIndex
CREATE INDEX "deployments_cancelled_by_user_id_idx" ON "deployments"("cancelled_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "deployments_project_id_idempotency_key_key" ON "deployments"("project_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_environment_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "project_environments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_project_github_repository_id_fkey" FOREIGN KEY ("project_github_repository_id") REFERENCES "project_github_repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_cancelled_by_user_id_fkey" FOREIGN KEY ("cancelled_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

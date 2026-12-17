-- CreateEnum
CREATE TYPE "DeploymentFramework" AS ENUM ('NONE', 'NEXTJS', 'VITE', 'REACT', 'NODE', 'EXPRESS', 'NESTJS', 'FASTAPI', 'DJANGO', 'GO', 'RUST', 'DOCKER', 'STATIC', 'CUSTOM');

-- CreateEnum
CREATE TYPE "DeploymentRuntime" AS ENUM ('NODEJS', 'PYTHON', 'GO', 'RUST', 'DOCKER', 'STATIC', 'CUSTOM');

-- CreateEnum
CREATE TYPE "DeploymentPackageManager" AS ENUM ('NPM', 'PNPM', 'YARN', 'BUN', 'PIP', 'POETRY', 'UV', 'GO', 'CARGO', 'NONE');

-- CreateEnum
CREATE TYPE "ProjectEnvironmentType" AS ENUM ('DEVELOPMENT', 'PREVIEW', 'PRODUCTION');

-- CreateTable
CREATE TABLE "project_deployment_configs" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "project_github_repository_id" UUID,
    "github_repository_id" BIGINT,
    "framework" "DeploymentFramework" NOT NULL DEFAULT 'NONE',
    "runtime" "DeploymentRuntime" NOT NULL DEFAULT 'CUSTOM',
    "runtime_version" TEXT,
    "package_manager" "DeploymentPackageManager",
    "install_command" TEXT,
    "build_command" TEXT,
    "start_command" TEXT,
    "root_directory" TEXT NOT NULL DEFAULT '.',
    "output_directory" TEXT,
    "build_metadata" JSONB NOT NULL DEFAULT '{}',
    "updated_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_deployment_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_environments" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "type" "ProjectEnvironmentType" NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "branch" TEXT,
    "auto_deploy" BOOLEAN NOT NULL DEFAULT false,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "deployment_config_overrides" JSONB NOT NULL DEFAULT '{}',
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_environments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "project_environment_variables" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "environment_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "is_secret" BOOLEAN NOT NULL DEFAULT true,
    "encrypted_value" TEXT NOT NULL,
    "encryption_key_id" TEXT NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "updated_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_environment_variables_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "project_deployment_configs_project_id_key" ON "project_deployment_configs"("project_id");

-- CreateIndex
CREATE INDEX "project_deployment_configs_project_github_repository_id_idx" ON "project_deployment_configs"("project_github_repository_id");

-- CreateIndex
CREATE INDEX "project_deployment_configs_github_repository_id_idx" ON "project_deployment_configs"("github_repository_id");

-- CreateIndex
CREATE INDEX "project_deployment_configs_updated_by_user_id_idx" ON "project_deployment_configs"("updated_by_user_id");

-- CreateIndex
CREATE INDEX "project_environments_project_id_idx" ON "project_environments"("project_id");

-- CreateIndex
CREATE INDEX "project_environments_created_by_user_id_idx" ON "project_environments"("created_by_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "project_environments_project_id_type_key" ON "project_environments"("project_id", "type");

-- CreateIndex
CREATE UNIQUE INDEX "project_environments_project_id_slug_key" ON "project_environments"("project_id", "slug");

-- CreateIndex
CREATE UNIQUE INDEX "project_environments_id_project_id_key" ON "project_environments"("id", "project_id");

-- CreateIndex
CREATE INDEX "project_environment_variables_project_id_idx" ON "project_environment_variables"("project_id");

-- CreateIndex
CREATE INDEX "project_environment_variables_environment_id_idx" ON "project_environment_variables"("environment_id");

-- CreateIndex
CREATE INDEX "project_environment_variables_environment_id_project_id_idx" ON "project_environment_variables"("environment_id", "project_id");

-- CreateIndex
CREATE UNIQUE INDEX "project_environment_variables_environment_id_key_key" ON "project_environment_variables"("environment_id", "key");

-- AddForeignKey
ALTER TABLE "project_deployment_configs" ADD CONSTRAINT "project_deployment_configs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_deployment_configs" ADD CONSTRAINT "project_deployment_configs_project_github_repository_id_fkey" FOREIGN KEY ("project_github_repository_id") REFERENCES "project_github_repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_deployment_configs" ADD CONSTRAINT "project_deployment_configs_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environments" ADD CONSTRAINT "project_environments_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environment_variables" ADD CONSTRAINT "project_environment_variables_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environment_variables" ADD CONSTRAINT "project_environment_variables_environment_id_project_id_fkey" FOREIGN KEY ("environment_id", "project_id") REFERENCES "project_environments"("id", "project_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environment_variables" ADD CONSTRAINT "project_environment_variables_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project_environment_variables" ADD CONSTRAINT "project_environment_variables_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CreateEnum
CREATE TYPE "ArtifactStorageProvider" AS ENUM ('LOCAL', 'S3');

-- CreateEnum
CREATE TYPE "DeploymentArtifactState" AS ENUM ('UPLOADING', 'AVAILABLE', 'FAILED', 'DELETED', 'EXPIRED');

-- AlterEnum
ALTER TYPE "DeploymentEventType" ADD VALUE 'DEPLOYMENT_ARTIFACT_UPLOADED';
ALTER TYPE "DeploymentEventType" ADD VALUE 'DEPLOYMENT_ARTIFACT_FAILED';

-- CreateTable
CREATE TABLE "deployment_artifacts" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "deployment_id" UUID NOT NULL,
    "attempt_count" INTEGER NOT NULL,
    "worker_id" TEXT,
    "storage_provider" "ArtifactStorageProvider" NOT NULL,
    "object_key" TEXT NOT NULL,
    "state" "DeploymentArtifactState" NOT NULL DEFAULT 'UPLOADING',
    "sha256_digest" TEXT NOT NULL,
    "manifest_sha256" TEXT NOT NULL,
    "total_bytes" INTEGER NOT NULL,
    "uncompressed_bytes" INTEGER NOT NULL,
    "file_count" INTEGER NOT NULL,
    "output_directory" TEXT NOT NULL,
    "content_type" TEXT NOT NULL DEFAULT 'application/gzip',
    "failure_code" TEXT,
    "failure_message" TEXT,
    "uploaded_at" TIMESTAMP(3),
    "verified_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "deployment_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "deployment_artifacts_object_key_key" ON "deployment_artifacts"("object_key");

-- CreateIndex
CREATE INDEX "deployment_artifacts_project_id_idx" ON "deployment_artifacts"("project_id");

-- CreateIndex
CREATE INDEX "deployment_artifacts_deployment_id_attempt_count_idx" ON "deployment_artifacts"("deployment_id", "attempt_count");

-- CreateIndex
CREATE INDEX "deployment_artifacts_deployment_id_project_id_created_at_idx" ON "deployment_artifacts"("deployment_id", "project_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "deployment_artifacts_state_expires_at_idx" ON "deployment_artifacts"("state", "expires_at");

-- CreateIndex
CREATE INDEX "deployment_artifacts_state_updated_at_idx" ON "deployment_artifacts"("state", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "deployment_artifacts_id_project_id_key" ON "deployment_artifacts"("id", "project_id");

-- Enforce at most one AVAILABLE published artifact per deployment
CREATE UNIQUE INDEX "deployment_artifacts_one_available_per_deployment_idx" ON "deployment_artifacts"("deployment_id") WHERE "state" = 'AVAILABLE';

-- AddForeignKey
ALTER TABLE "deployment_artifacts" ADD CONSTRAINT "deployment_artifacts_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_artifacts" ADD CONSTRAINT "deployment_artifacts_deployment_id_project_id_fkey" FOREIGN KEY ("deployment_id", "project_id") REFERENCES "deployments"("id", "project_id") ON DELETE CASCADE ON UPDATE CASCADE;

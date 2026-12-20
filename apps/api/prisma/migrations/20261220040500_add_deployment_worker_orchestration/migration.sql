-- CreateEnum
CREATE TYPE "DeploymentEventType" AS ENUM ('DEPLOYMENT_QUEUED', 'DEPLOYMENT_CLAIMED', 'DEPLOYMENT_STARTED', 'DEPLOYMENT_LEASE_EXPIRED', 'DEPLOYMENT_RETRY_SCHEDULED', 'DEPLOYMENT_CANCELLATION_REQUESTED', 'DEPLOYMENT_CANCELLED', 'DEPLOYMENT_SUCCEEDED', 'DEPLOYMENT_FAILED');

-- CreateEnum
CREATE TYPE "DeploymentEventActorType" AS ENUM ('USER', 'WORKER', 'SYSTEM');

-- AlterEnum
ALTER TYPE "DeploymentStatus" ADD VALUE 'CLAIMED';
ALTER TYPE "DeploymentStatus" ADD VALUE 'RUNNING';
ALTER TYPE "DeploymentStatus" ADD VALUE 'CANCELLING';
ALTER TYPE "DeploymentStatus" ADD VALUE 'SUCCEEDED';
ALTER TYPE "DeploymentStatus" ADD VALUE 'FAILED';

-- AlterTable
ALTER TABLE "deployments" ADD COLUMN     "attempt_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "cancel_requested_at" TIMESTAMP(3),
ADD COLUMN     "claimed_at" TIMESTAMP(3),
ADD COLUMN     "failure_code" TEXT,
ADD COLUMN     "failure_message" TEXT,
ADD COLUMN     "finished_at" TIMESTAMP(3),
ADD COLUMN     "lease_expires_at" TIMESTAMP(3),
ADD COLUMN     "lease_token" TEXT,
ADD COLUMN     "max_attempts" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "started_at" TIMESTAMP(3),
ADD COLUMN     "worker_id" TEXT;

-- CreateTable
CREATE TABLE "deployment_events" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "deployment_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "dedupe_key" TEXT,
    "type" "DeploymentEventType" NOT NULL,
    "actor_type" "DeploymentEventActorType" NOT NULL,
    "actor_user_id" UUID,
    "worker_id" TEXT,
    "message" TEXT NOT NULL,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deployment_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "deployment_events_project_id_idx" ON "deployment_events"("project_id");

-- CreateIndex
CREATE INDEX "deployment_events_deployment_id_sequence_idx" ON "deployment_events"("deployment_id", "sequence");

-- CreateIndex
CREATE INDEX "deployment_events_deployment_id_project_id_sequence_idx" ON "deployment_events"("deployment_id", "project_id", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "deployment_events_deployment_id_sequence_key" ON "deployment_events"("deployment_id", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "deployment_events_deployment_id_dedupe_key_key" ON "deployment_events"("deployment_id", "dedupe_key");

-- CreateIndex
CREATE INDEX "deployments_status_queued_at_id_idx" ON "deployments"("status", "queued_at", "id");

-- CreateIndex
CREATE INDEX "deployments_status_lease_expires_at_idx" ON "deployments"("status", "lease_expires_at");

-- AddForeignKey
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_deployment_id_project_id_fkey" FOREIGN KEY ("deployment_id", "project_id") REFERENCES "deployments"("id", "project_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_events" ADD CONSTRAINT "deployment_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

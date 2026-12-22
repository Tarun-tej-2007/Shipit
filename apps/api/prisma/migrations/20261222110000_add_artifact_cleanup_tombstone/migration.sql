-- AlterTable
ALTER TABLE "deployment_artifacts"
ADD COLUMN "cleanup_after" TIMESTAMP(3),
ADD COLUMN "tombstone_checked_at" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "deployment_artifacts_state_deleted_at_cleanup_after_idx"
ON "deployment_artifacts"("state", "deleted_at", "cleanup_after");

-- AlterTable
ALTER TABLE "deployment_artifacts"
ADD COLUMN "tombstone_until" TIMESTAMP(3),
ADD COLUMN "cleanup_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "cleanup_claim_token" TEXT,
ADD COLUMN "cleanup_claimed_until" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "deployment_artifacts_state_deleted_at_cleanup_after_cleanup_claimed_until_idx"
ON "deployment_artifacts"("state", "deleted_at", "cleanup_after", "cleanup_claimed_until");

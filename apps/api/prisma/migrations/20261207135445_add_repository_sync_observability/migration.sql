-- CreateEnum
CREATE TYPE "ProjectGitHubRepositorySyncOperationState" AS ENUM ('NEVER_SYNCED', 'IN_PROGRESS', 'SUCCEEDED', 'FAILED');

-- AlterTable
ALTER TABLE "project_github_repositories" ADD COLUMN     "last_sync_attempt_at" TIMESTAMP(3),
ADD COLUMN     "last_sync_attempt_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "last_sync_error_code" TEXT,
ADD COLUMN     "last_sync_failed_at" TIMESTAMP(3),
ADD COLUMN     "last_sync_succeeded_at" TIMESTAMP(3),
ADD COLUMN     "sync_operation_state" "ProjectGitHubRepositorySyncOperationState" NOT NULL DEFAULT 'NEVER_SYNCED',
ADD COLUMN     "sync_retryable" BOOLEAN NOT NULL DEFAULT false;

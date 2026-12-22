-- AlterTable
ALTER TABLE "deployments"
ADD COLUMN "build_duration_ms" INTEGER,
ADD COLUMN "build_logs" TEXT,
ADD COLUMN "build_logs_truncated" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "output_summary" JSONB;

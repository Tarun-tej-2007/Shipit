-- CreateEnum
CREATE TYPE "GitHubWebhookDeliveryOutcome" AS ENUM ('PROCESSED', 'IGNORED_UNSUPPORTED_EVENT', 'IGNORED_UNKNOWN_INSTALLATION');

-- CreateTable
CREATE TABLE "github_webhook_deliveries" (
    "id" UUID NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "action" TEXT,
    "github_installation_id" BIGINT,
    "outcome" "GitHubWebhookDeliveryOutcome" NOT NULL,
    "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "github_webhook_deliveries_delivery_id_key" ON "github_webhook_deliveries"("delivery_id");

-- CreateIndex
CREATE INDEX "github_webhook_deliveries_event_action_idx" ON "github_webhook_deliveries"("event", "action");

-- CreateIndex
CREATE INDEX "github_webhook_deliveries_github_installation_id_idx" ON "github_webhook_deliveries"("github_installation_id");

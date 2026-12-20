-- CreateTable
CREATE TABLE "deployment_environment_variables" (
    "id" UUID NOT NULL,
    "project_id" UUID NOT NULL,
    "deployment_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "is_secret" BOOLEAN NOT NULL DEFAULT true,
    "encrypted_value" TEXT NOT NULL,
    "encryption_key_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deployment_environment_variables_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "deployment_environment_variables_project_id_idx" ON "deployment_environment_variables"("project_id");

-- CreateIndex
CREATE INDEX "deployment_environment_variables_deployment_id_idx" ON "deployment_environment_variables"("deployment_id");

-- CreateIndex
CREATE INDEX "deployment_environment_variables_deployment_id_project_id_idx" ON "deployment_environment_variables"("deployment_id", "project_id");

-- CreateIndex
CREATE UNIQUE INDEX "deployment_environment_variables_deployment_id_key_key" ON "deployment_environment_variables"("deployment_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX "deployments_id_project_id_key" ON "deployments"("id", "project_id");

-- AddForeignKey
ALTER TABLE "deployment_environment_variables" ADD CONSTRAINT "deployment_environment_variables_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deployment_environment_variables" ADD CONSTRAINT "deployment_environment_variables_deployment_id_project_id_fkey" FOREIGN KEY ("deployment_id", "project_id") REFERENCES "deployments"("id", "project_id") ON DELETE CASCADE ON UPDATE CASCADE;

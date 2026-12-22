-- Prevent SQL/Prisma hard-deletes or ON DELETE CASCADE from dropping deployment_artifacts rows
-- whose storage cleanup or persistent tombstone has not been explicitly reconciled (deleted_at IS NULL).

CREATE OR REPLACE FUNCTION prevent_unreconciled_deployment_artifact_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.deleted_at IS NULL THEN
    RAISE EXCEPTION 'Cannot hard-delete deployment artifact % (%) in state % before storage cleanup completes (deleted_at IS NULL)', OLD.id, OLD.object_key, OLD.state
      USING ERRCODE = '23001';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER deployment_artifacts_prevent_unreconciled_delete
BEFORE DELETE ON "deployment_artifacts"
FOR EACH ROW
EXECUTE FUNCTION prevent_unreconciled_deployment_artifact_delete();

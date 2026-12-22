-- Existing DISPATCHED requests may already have reached GitHub. Leave the
-- reservation proof absent so that no consumer can send them again.
CREATE TYPE "ExecutionCancellationDispatchPhase" AS ENUM
  ('RESERVED', 'SEND_STARTED', 'ACKNOWLEDGED', 'ABORTED');

ALTER TABLE "ExecutionCancellationRequest"
  ADD COLUMN "dispatchPhase" "ExecutionCancellationDispatchPhase",
  ADD COLUMN "dispatchBindingHash" TEXT,
  ADD COLUMN "dispatchStallCount" INTEGER,
  ADD CONSTRAINT "ExecutionCancellationRequest_dispatch_proof_check" CHECK (
    ("dispatchPhase" IS NULL AND "dispatchBindingHash" IS NULL AND "dispatchStallCount" IS NULL)
    OR
    ("dispatchPhase" IS NOT NULL AND "status" <> 'REQUESTED'
      AND "dispatchBindingHash" IS NOT NULL AND "dispatchBindingHash" ~ '^[0-9a-f]{64}$'
      AND ("dispatchStallCount" IS NULL OR "dispatchStallCount" >= 0))
  );

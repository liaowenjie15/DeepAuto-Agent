CREATE TYPE "LarkMessageKind" AS ENUM ('CHAT', 'TASK_CONTROL');
ALTER TYPE "LarkDeliveryState" ADD VALUE 'SKIPPED';

ALTER TABLE "LarkMessage"
  ADD COLUMN "kind" "LarkMessageKind" NOT NULL DEFAULT 'CHAT',
  ADD COLUMN "cancelledAt" TIMESTAMP(3),
  ADD COLUMN "publicTaskId" TEXT NOT NULL DEFAULT ('T_' || replace(gen_random_uuid()::text, '-', ''));

CREATE UNIQUE INDEX "LarkMessage_publicTaskId_key" ON "LarkMessage"("publicTaskId");
CREATE INDEX "LarkMessage_appId_tenantKey_kind_processingState_createdAt_idx"
  ON "LarkMessage"("appId", "tenantKey", "kind", "processingState", "createdAt");

CREATE TABLE "TaskControlRequest" (
  "id" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "publicTaskId" TEXT,
  "page" INTEGER NOT NULL DEFAULT 1,
  "targetTaskId" TEXT,
  "targetAttemptNumber" INTEGER,
  "outcome" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "TaskControlRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TaskControlRequest_messageId_fkey" FOREIGN KEY ("messageId")
    REFERENCES "LarkMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TaskControlRequest_messageId_key" ON "TaskControlRequest"("messageId");
CREATE INDEX "TaskControlRequest_workspaceId_actorId_createdAt_idx"
  ON "TaskControlRequest"("workspaceId", "actorId", "createdAt");
CREATE INDEX "TaskControlRequest_action_createdAt_idx" ON "TaskControlRequest"("action", "createdAt");

-- Existing events retain their original classification. In particular, an old
-- chat containing command-like text must never become a new cancellation.

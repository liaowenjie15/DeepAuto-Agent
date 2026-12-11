CREATE TYPE "LarkNotificationState" AS ENUM ('PENDING', 'CLAIMED', 'SENT', 'UNKNOWN', 'SKIPPED');
CREATE TABLE "ExecutionProgress" (
  "id" TEXT NOT NULL PRIMARY KEY, "executionId" TEXT NOT NULL,
  "attemptId" TEXT NOT NULL, "sequence" INTEGER NOT NULL, "phase" TEXT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExecutionProgress_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "Execution"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ExecutionProgress_executionId_sequence_key" ON "ExecutionProgress"("executionId", "sequence");
CREATE INDEX "ExecutionProgress_executionId_receivedAt_idx" ON "ExecutionProgress"("executionId", "receivedAt");
CREATE TABLE "LarkNotification" (
  "id" TEXT NOT NULL PRIMARY KEY, "messageId" TEXT NOT NULL, "workspaceId" TEXT NOT NULL,
  "kind" TEXT NOT NULL, "version" TEXT NOT NULL, "state" "LarkNotificationState" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "claimedAt" TIMESTAMP(3),
  "sentAt" TIMESTAMP(3), "providerMessageId" TEXT,
  CONSTRAINT "LarkNotification_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "LarkMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "LarkNotification_messageId_kind_version_key" ON "LarkNotification"("messageId", "kind", "version");
CREATE INDEX "LarkNotification_workspaceId_state_createdAt_idx" ON "LarkNotification"("workspaceId", "state", "createdAt");
CREATE INDEX "LarkNotification_messageId_createdAt_idx" ON "LarkNotification"("messageId", "createdAt");
ALTER TABLE "LarkMessage" ADD COLUMN "progressScannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "TaskControlRequest" ADD COLUMN "notificationMode" TEXT;
CREATE TABLE "LarkProgressPreference" (
  "id" TEXT NOT NULL PRIMARY KEY, "workspaceId" TEXT NOT NULL, "actorId" TEXT NOT NULL,
  "conversationKey" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "LarkProgressPreference_workspaceId_actorId_conversationKey_key"
  ON "LarkProgressPreference"("workspaceId", "actorId", "conversationKey");

ALTER TABLE "Execution" ADD COLUMN "remoteObservedAt" TIMESTAMP(3), ADD COLUMN "remoteActive" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "LarkMessage_progressScannedAt_id_idx" ON "LarkMessage"("progressScannedAt", "id");

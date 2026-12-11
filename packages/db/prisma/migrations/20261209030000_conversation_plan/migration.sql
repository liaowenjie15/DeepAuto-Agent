ALTER TABLE "LarkMessage" ADD COLUMN "contextSource" TEXT NOT NULL DEFAULT 'UNCLASSIFIED';
ALTER TABLE "TaskControlRequest" ADD COLUMN "publicPlanId" TEXT;
ALTER TYPE "LarkMessageKind" ADD VALUE 'PLAN_EXECUTION';
ALTER TYPE "LarkMessageKind" ADD VALUE 'CONVERSATION';
ALTER TYPE "LarkMessageKind" ADD VALUE 'PLAN_CONTROL';
ALTER TABLE "LarkMessage" ADD COLUMN "ingressSequence" BIGSERIAL NOT NULL;
CREATE UNIQUE INDEX "LarkMessage_ingressSequence_key" ON "LarkMessage"("ingressSequence");
ALTER TABLE "TaskControlRequest" ADD COLUMN "resultEncrypted" TEXT,
  ADD COLUMN "receiptState" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "receiptClaimedAt" TIMESTAMP(3), ADD COLUMN "receiptMessageId" TEXT;
CREATE TABLE "ConversationContext" (
  "id" TEXT NOT NULL PRIMARY KEY, "workspaceId" TEXT NOT NULL, "appId" TEXT NOT NULL,
  "tenantKey" TEXT NOT NULL, "actorId" TEXT NOT NULL, "senderOpenId" TEXT NOT NULL,
  "conversationKey" TEXT NOT NULL, "policyVersion" TEXT NOT NULL, "version" INTEGER NOT NULL DEFAULT 0,
  "phase" TEXT NOT NULL DEFAULT 'DISCUSSING', "stateEncrypted" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "conversation_context_scope_key" ON "ConversationContext"("workspaceId", "appId", "tenantKey", "actorId", "conversationKey");
CREATE TABLE "ConversationPlan" (
  "id" TEXT NOT NULL PRIMARY KEY, "publicId" TEXT NOT NULL DEFAULT ('P_' || replace(gen_random_uuid()::text, '-', '')),
  "contextId" TEXT NOT NULL, "version" INTEGER NOT NULL, "sourceInvocationId" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'WORK_STATE', "state" TEXT NOT NULL DEFAULT 'AWAITING_EXECUTION',
  "repositoryId" TEXT NOT NULL, "repository" TEXT NOT NULL, "baseRef" TEXT NOT NULL, "baseSha" TEXT NOT NULL,
  "allowedAction" TEXT NOT NULL DEFAULT 'repository.change-pr.v1', "risk" TEXT NOT NULL DEFAULT 'high',
  "policyVersion" TEXT NOT NULL, "contentEncrypted" TEXT NOT NULL, "contentHash" TEXT NOT NULL,
  "scopeHash" TEXT NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ConversationPlan_contextId_fkey" FOREIGN KEY ("contextId") REFERENCES "ConversationContext"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ConversationPlan_publicId_key" ON "ConversationPlan"("publicId");
CREATE UNIQUE INDEX "ConversationPlan_sourceInvocationId_key" ON "ConversationPlan"("sourceInvocationId");
CREATE UNIQUE INDEX "ConversationPlan_contextId_version_key" ON "ConversationPlan"("contextId", "version");
CREATE TABLE "PlanConfirmation" (
  "id" TEXT NOT NULL PRIMARY KEY, "planId" TEXT NOT NULL, "confirmationInvocationId" TEXT NOT NULL,
  "jobId" TEXT NOT NULL, "actorId" TEXT NOT NULL, "contentHash" TEXT NOT NULL, "scopeHash" TEXT NOT NULL,
  "executionInstructionEncrypted" TEXT NOT NULL, "consumedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlanConfirmation_planId_fkey" FOREIGN KEY ("planId") REFERENCES "ConversationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PlanConfirmation_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PlanConfirmation_planId_key" ON "PlanConfirmation"("planId");
CREATE UNIQUE INDEX "PlanConfirmation_confirmationInvocationId_key" ON "PlanConfirmation"("confirmationInvocationId");
CREATE UNIQUE INDEX "PlanConfirmation_jobId_key" ON "PlanConfirmation"("jobId");

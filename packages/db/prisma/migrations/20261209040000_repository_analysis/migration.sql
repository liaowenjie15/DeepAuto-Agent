ALTER TYPE "LarkProcessingState" ADD VALUE 'WAITING_ANALYSIS';
ALTER TYPE "LarkMessageKind" ADD VALUE 'REPOSITORY_ANALYSIS';
CREATE TABLE "RepositoryAnalysis" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "publicId" TEXT NOT NULL DEFAULT ('A_' || replace(gen_random_uuid()::text, '-', '')),
  "jobId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "appId" TEXT NOT NULL,
  "tenantKey" TEXT NOT NULL,
  "senderOpenId" TEXT NOT NULL,
  "conversationKey" TEXT NOT NULL,
  "repositoryId" TEXT NOT NULL,
  "repository" TEXT NOT NULL,
  "fixedCommit" TEXT NOT NULL,
  "policyVersion" TEXT NOT NULL,
  "budgetHash" TEXT NOT NULL,
  "budget" JSONB NOT NULL,
  "requestEncrypted" TEXT NOT NULL,
  "reportEncrypted" TEXT,
  "viewEncrypted" TEXT,
  "receiptState" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
  "receiptClaimedAt" TIMESTAMP(3),
  "checkpointEncrypted" TEXT,
  "resultStatus" TEXT,
  "parentId" TEXT,
  "rootId" TEXT NOT NULL,
  "segment" INTEGER NOT NULL DEFAULT 1,
  "inputReserved" INTEGER NOT NULL DEFAULT 0,
  "outputReserved" INTEGER NOT NULL DEFAULT 0,
  "modelCalls" INTEGER NOT NULL DEFAULT 0,
  "softLimitReached" BOOLEAN NOT NULL DEFAULT false,
  "startedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "RepositoryAnalysis_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "RepositoryAnalysis_limits_check" CHECK ("segment" BETWEEN 1 AND 3 AND "inputReserved" >= 0 AND "outputReserved" >= 0 AND "modelCalls" BETWEEN 0 AND 20)
);
CREATE UNIQUE INDEX "RepositoryAnalysis_publicId_key" ON "RepositoryAnalysis"("publicId");
CREATE UNIQUE INDEX "RepositoryAnalysis_jobId_key" ON "RepositoryAnalysis"("jobId");
CREATE UNIQUE INDEX "RepositoryAnalysis_parentId_key" ON "RepositoryAnalysis"("parentId");
CREATE INDEX "RepositoryAnalysis_workspaceId_actorId_conversationKey_createdAt_idx" ON "RepositoryAnalysis"("workspaceId", "actorId", "conversationKey", "createdAt");
CREATE INDEX "RepositoryAnalysis_rootId_idx" ON "RepositoryAnalysis"("rootId");
CREATE TABLE "AnalysisModelReservation" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "analysisId" TEXT NOT NULL,
  "inputTokens" INTEGER NOT NULL,
  "outputTokens" INTEGER NOT NULL,
  "settledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AnalysisModelReservation_analysisId_fkey" FOREIGN KEY ("analysisId") REFERENCES "RepositoryAnalysis"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "AnalysisModelReservation_tokens_check" CHECK ("inputTokens" > 0 AND "outputTokens" > 0)
);

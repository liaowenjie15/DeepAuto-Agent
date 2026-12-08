CREATE TYPE "PrReviewExecutionStatus" AS ENUM (
    'PENDING',
    'RUNNING',
    'COMPLETED',
    'INCOMPLETE',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT'
);

CREATE TABLE "PrReviewExecution" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "providerRepositoryId" TEXT NOT NULL,
    "repositoryFullName" TEXT NOT NULL,
    "pullRequestNumber" INTEGER NOT NULL,
    "baseSha" TEXT NOT NULL,
    "headSha" TEXT NOT NULL,
    "reviewVersion" INTEGER NOT NULL DEFAULT 1,
    "sourceEventId" TEXT NOT NULL,
    "status" "PrReviewExecutionStatus" NOT NULL DEFAULT 'PENDING',
    "statusReason" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PrReviewExecution_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PrReviewExecution_sourceEventId_key"
ON "PrReviewExecution"("sourceEventId");

CREATE UNIQUE INDEX "pr_review_execution_subject_key"
ON "PrReviewExecution"(
    "workspaceId",
    "providerRepositoryId",
    "pullRequestNumber",
    "baseSha",
    "headSha",
    "reviewVersion"
);

CREATE INDEX "PrReviewExecution_status_createdAt_idx"
ON "PrReviewExecution"("status", "createdAt");

CREATE INDEX "PrReviewExecution_workspaceId_actorId_createdAt_idx"
ON "PrReviewExecution"("workspaceId", "actorId", "createdAt");

ALTER TABLE "PrReviewExecution"
ADD CONSTRAINT "PrReviewExecution_actorId_workspaceId_fkey"
FOREIGN KEY ("actorId", "workspaceId") REFERENCES "WorkspaceMember"("id", "workspaceId")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PrReviewExecution"
ADD CONSTRAINT "PrReviewExecution_workspaceId_providerRepositoryId_fkey"
FOREIGN KEY ("workspaceId", "providerRepositoryId") REFERENCES "WorkspaceRepository"("workspaceId", "providerRepositoryId")
ON DELETE CASCADE ON UPDATE CASCADE;

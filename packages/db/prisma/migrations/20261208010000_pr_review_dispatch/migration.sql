ALTER TYPE "PrReviewExecutionStatus" ADD VALUE 'DISPATCHING';

ALTER TABLE "PrReviewExecution"
ADD COLUMN "providerActorId" TEXT,
ADD COLUMN "bootstrapHash" TEXT,
ADD COLUMN "bootstrapExpiresAt" TIMESTAMP(3),
ADD COLUMN "externalRunId" BIGINT,
ADD COLUMN "externalRunAttempt" INTEGER,
ADD COLUMN "result" JSONB;

CREATE UNIQUE INDEX "PrReviewExecution_externalRunId_key"
ON "PrReviewExecution"("externalRunId");

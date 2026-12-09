CREATE TYPE "PrReviewPublicationStatus" AS ENUM (
  'PENDING', 'CLAIMED', 'PUBLISHED', 'STALE', 'UNKNOWN', 'FAILED'
);

ALTER TABLE "PrReviewExecution"
ADD COLUMN "publicationStatus" "PrReviewPublicationStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "publicationMarker" TEXT,
ADD COLUMN "publishedReviewId" BIGINT,
ADD COLUMN "publicationClaimedAt" TIMESTAMP(3),
ADD COLUMN "publicationFinishedAt" TIMESTAMP(3),
ADD COLUMN "publicationReason" TEXT;

CREATE UNIQUE INDEX "PrReviewExecution_publicationMarker_key"
ON "PrReviewExecution"("publicationMarker");

CREATE UNIQUE INDEX "PrReviewExecution_publishedReviewId_key"
ON "PrReviewExecution"("publishedReviewId");

CREATE INDEX "PrReviewExecution_publicationStatus_createdAt_idx"
ON "PrReviewExecution"("publicationStatus", "createdAt");

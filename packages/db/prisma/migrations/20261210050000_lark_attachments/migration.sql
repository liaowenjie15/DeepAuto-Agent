ALTER TYPE "LarkMessageKind" ADD VALUE 'ATTACHMENT';
ALTER TYPE "LarkMessageKind" ADD VALUE 'ARTIFACT_CONTROL';
CREATE TABLE "InboundAttachment" (
  "id" TEXT PRIMARY KEY, "publicId" TEXT NOT NULL DEFAULT ('F_' || replace(gen_random_uuid()::text, '-', '')),
  "messageId" TEXT NOT NULL REFERENCES "LarkMessage"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "workspaceId" TEXT NOT NULL, "actorId" TEXT NOT NULL, "index" INTEGER NOT NULL, "kind" TEXT NOT NULL,
  "referenceEncrypted" TEXT NOT NULL, "state" TEXT NOT NULL DEFAULT 'PENDING', "claimGeneration" INTEGER NOT NULL DEFAULT 0,
  "claimedAt" TIMESTAMP(3), "objectKey" TEXT, "detectedType" TEXT, "size" INTEGER, "sha256" TEXT,
  "held" BOOLEAN NOT NULL DEFAULT false, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL, "deletedAt" TIMESTAMP(3),
  CONSTRAINT "InboundAttachment_size_check" CHECK ("size" IS NULL OR "size" BETWEEN 1 AND 10485760)
);
CREATE UNIQUE INDEX "InboundAttachment_publicId_key" ON "InboundAttachment"("publicId");
CREATE UNIQUE INDEX "InboundAttachment_objectKey_key" ON "InboundAttachment"("objectKey");
CREATE UNIQUE INDEX "InboundAttachment_messageId_index_key" ON "InboundAttachment"("messageId", "index");
CREATE INDEX "InboundAttachment_workspaceId_actorId_createdAt_idx" ON "InboundAttachment"("workspaceId", "actorId", "createdAt");
CREATE INDEX "InboundAttachment_state_expiresAt_idx" ON "InboundAttachment"("state", "expiresAt");
CREATE TABLE "AttachmentTurn" (
  "id" TEXT PRIMARY KEY, "messageId" TEXT NOT NULL UNIQUE REFERENCES "LarkMessage"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sourceMessageId" TEXT NOT NULL, "attachmentIds" JSONB NOT NULL DEFAULT '[]', "state" TEXT NOT NULL DEFAULT 'CLAIMED',
  "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "finishedAt" TIMESTAMP(3)
);
CREATE TABLE "TaskArtifact" (
  "id" TEXT PRIMARY KEY, "publicId" TEXT NOT NULL DEFAULT ('AR_' || replace(gen_random_uuid()::text, '-', '')),
  "messageId" TEXT NOT NULL REFERENCES "LarkMessage"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "workspaceId" TEXT NOT NULL, "actorId" TEXT NOT NULL, "repositoryId" TEXT NOT NULL,
  "sourceAnalysisId" TEXT, "jobId" TEXT, "attemptId" TEXT, "producerKey" TEXT NOT NULL,
  "name" TEXT NOT NULL, "mediaType" TEXT NOT NULL, "objectKey" TEXT NOT NULL,
  "size" INTEGER NOT NULL CHECK ("size" BETWEEN 1 AND 20971520), "sha256" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'READY', "held" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "expiresAt" TIMESTAMP(3) NOT NULL, "deletedAt" TIMESTAMP(3)
);
CREATE UNIQUE INDEX "TaskArtifact_publicId_key" ON "TaskArtifact"("publicId");
CREATE UNIQUE INDEX "TaskArtifact_objectKey_key" ON "TaskArtifact"("objectKey");
CREATE UNIQUE INDEX "TaskArtifact_producerKey_key" ON "TaskArtifact"("producerKey");
CREATE INDEX "TaskArtifact_workspaceId_actorId_createdAt_idx" ON "TaskArtifact"("workspaceId", "actorId", "createdAt");
CREATE INDEX "TaskArtifact_state_expiresAt_idx" ON "TaskArtifact"("state", "expiresAt");
CREATE TABLE "ArtifactDelivery" (
  "id" TEXT PRIMARY KEY, "messageId" TEXT NOT NULL UNIQUE REFERENCES "LarkMessage"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "artifactId" TEXT NOT NULL REFERENCES "TaskArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "workspaceId" TEXT NOT NULL, "actorId" TEXT NOT NULL,
  "uploadState" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING', "uploadClaimedAt" TIMESTAMP(3), "providerKeyEncrypted" TEXT,
  "sendState" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING', "sendClaimedAt" TIMESTAMP(3), "providerMessageId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ArtifactDelivery_workspaceId_uploadState_sendState_createdAt_idx" ON "ArtifactDelivery"("workspaceId", "uploadState", "sendState", "createdAt");
CREATE TABLE "ArtifactTransferSession" (
  "id" TEXT PRIMARY KEY, "executionId" TEXT NOT NULL, "attemptId" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL, "actorId" TEXT NOT NULL, "messageId" TEXT NOT NULL, "slot" INTEGER NOT NULL CHECK ("slot" BETWEEN 1 AND 3),
  "tokenHash" TEXT NOT NULL UNIQUE, "manifest" JSONB NOT NULL, "state" TEXT NOT NULL DEFAULT 'PENDING',
  "expiresAt" TIMESTAMP(3) NOT NULL, "usedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ArtifactTransferSession_executionId_slot_key" ON "ArtifactTransferSession"("executionId", "slot");
CREATE INDEX "ArtifactTransferSession_workspaceId_state_expiresAt_idx" ON "ArtifactTransferSession"("workspaceId", "state", "expiresAt");
CREATE TABLE "AttachmentRetentionPolicy" (
  "workspaceId" TEXT PRIMARY KEY, "hold" BOOLEAN NOT NULL DEFAULT true, "version" INTEGER NOT NULL DEFAULT 1,
  "updatedAt" TIMESTAMP(3) NOT NULL
);

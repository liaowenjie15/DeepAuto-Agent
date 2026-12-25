CREATE TYPE "DocCommentState" AS ENUM ('QUEUED', 'CLAIMED', 'WAITING_REPOSITORY', 'WAITING_CONFIRMATION', 'WAITING_PR', 'COMPLETED', 'FAILED', 'UNKNOWN');
CREATE TYPE "PrMergeState" AS ENUM ('REVIEWING', 'READY', 'ACCEPTED', 'CHECKING', 'MERGING', 'MERGED', 'ALREADY_MERGED', 'REJECTED', 'EXPIRED', 'UNKNOWN');
CREATE TYPE "MergeOwnerKind" AS ENUM ('EXPLICIT', 'TASK', 'MODULE', 'DEFAULT', 'PERIODIC');

ALTER TABLE "WorkspaceRepository" ADD COLUMN "repositoryFullName" TEXT;
ALTER TABLE "Job" ADD COLUMN "prepareMergeCard" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "Job_pending_merge_idx" ON "Job" ("prepareMergeCard", "status", "updatedAt");

CREATE TABLE "LarkDocComment" (
    "id" TEXT NOT NULL,
    "invocationId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "senderOpenId" TEXT NOT NULL,
    "botOpenId" TEXT NOT NULL,
    "fileType" TEXT NOT NULL,
    "fileDigest" TEXT NOT NULL,
    "fileTokenEncrypted" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "replyId" TEXT NOT NULL,
    "deliveryDigest" TEXT NOT NULL,
    "state" "DocCommentState" NOT NULL DEFAULT 'QUEUED',
    "claimedAt" TIMESTAMP(3),
    "contentDigest" TEXT,
    "privateChatId" TEXT,
    "rootMessageId" TEXT,
    "opener" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
    "prompt" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
    "progress" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
    "documentReply" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
    "privateReply" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
    "repositoryId" TEXT,
    "repository" TEXT,
    "pullRequestNumber" INTEGER,
    "headRef" TEXT,
    "headSha" TEXT,
    "authorizationId" TEXT,
    "confirmationId" TEXT,
    "deliveryClaimedAt" TIMESTAMP(3),
    "productChange" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LarkDocComment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LarkDocComment_invocationId_key" ON "LarkDocComment" ("invocationId");
CREATE UNIQUE INDEX "LarkDocComment_deliveryDigest_key" ON "LarkDocComment" ("deliveryDigest");
CREATE UNIQUE INDEX "LarkDocComment_authorizationId_key" ON "LarkDocComment" ("authorizationId");
CREATE UNIQUE INDEX "LarkDocComment_confirmationId_key" ON "LarkDocComment" ("confirmationId");
CREATE UNIQUE INDEX "doc_comment_entry_key" ON "LarkDocComment" ("workspaceId", "appId", "tenantKey", "fileDigest", "commentId", "replyId");
CREATE UNIQUE INDEX "doc_comment_thread_key" ON "LarkDocComment" ("appId", "tenantKey", "rootMessageId");
CREATE INDEX "doc_comment_poll_idx" ON "LarkDocComment" ("workspaceId", "appId", "tenantKey", "state", "createdAt");

CREATE TABLE "WorkspaceMergeOwner" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "kind" "MergeOwnerKind" NOT NULL,
    "key" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WorkspaceMergeOwner_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WorkspaceMergeOwner_workspaceId_kind_key_key" ON "WorkspaceMergeOwner" ("workspaceId", "kind", "key");

CREATE TABLE "PrMergeRequest" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "originId" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "headRef" TEXT NOT NULL,
    "baseRef" TEXT NOT NULL,
    "ownerId" TEXT,
    "ownerReason" TEXT,
    "state" "PrMergeState" NOT NULL DEFAULT 'REVIEWING',
    "clickId" TEXT,
    "clickDeliveryId" TEXT,
    "clickOpenId" TEXT,
    "clickBindingId" TEXT,
    "clickBindingVersion" INTEGER,
    "authorizationId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "checkedAt" TIMESTAMP(3),
    "mergeSha" TEXT,
    "reason" TEXT,
    "cleanup" "LarkDeliveryState" NOT NULL DEFAULT 'SKIPPED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PrMergeRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PrMergeRequest_reviewId_key" ON "PrMergeRequest" ("reviewId");
CREATE UNIQUE INDEX "PrMergeRequest_clickId_key" ON "PrMergeRequest" ("clickId");
CREATE UNIQUE INDEX "PrMergeRequest_authorizationId_key" ON "PrMergeRequest" ("authorizationId");
CREATE INDEX "pr_merge_poll_idx" ON "PrMergeRequest" ("workspaceId", "appId", "tenantKey", "state", "checkedAt");

CREATE TABLE "PrMergeCardDelivery" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "chatId" TEXT,
    "parentMessageId" TEXT,
    "recipientOpenId" TEXT,
    "messageId" TEXT,
    "delivery" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
    "updateState" "LarkDeliveryState" NOT NULL DEFAULT 'PENDING',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PrMergeCardDelivery_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PrMergeCardDelivery_messageId_key" ON "PrMergeCardDelivery" ("messageId");
CREATE UNIQUE INDEX "PrMergeCardDelivery_requestId_location_key" ON "PrMergeCardDelivery" ("requestId", "location");

ALTER TABLE "LarkDocComment"
    ADD CONSTRAINT "LarkDocComment_invocationId_fkey" FOREIGN KEY ("invocationId") REFERENCES "Invocation" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "LarkDocComment_confirmationId_fkey" FOREIGN KEY ("confirmationId") REFERENCES "Invocation" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "LarkDocComment_authorizationId_fkey" FOREIGN KEY ("authorizationId") REFERENCES "GitHubAuthorizationSnapshot" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "doc_comment_head_pair" CHECK (("headRef" IS NULL) = ("headSha" IS NULL)),
    ADD CONSTRAINT "doc_comment_confirmed_job" CHECK ("state" <> 'WAITING_PR' OR ("authorizationId" IS NOT NULL AND "confirmationId" IS NOT NULL AND "repositoryId" IS NOT NULL AND ("pullRequestNumber" IS NULL) = ("headSha" IS NULL)));
ALTER TABLE "WorkspaceMergeOwner" ADD CONSTRAINT "WorkspaceMergeOwner_memberId_workspaceId_fkey" FOREIGN KEY ("memberId", "workspaceId") REFERENCES "WorkspaceMember" ("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PrMergeRequest"
    ADD CONSTRAINT "PrMergeRequest_originId_fkey" FOREIGN KEY ("originId") REFERENCES "Invocation" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "PrMergeRequest_clickId_fkey" FOREIGN KEY ("clickId") REFERENCES "Invocation" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "PrMergeRequest_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "PrReviewExecution" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "PrMergeRequest_authorizationId_fkey" FOREIGN KEY ("authorizationId") REFERENCES "GitHubAuthorizationSnapshot" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "merge_human_click" CHECK ("state" NOT IN ('ACCEPTED','CHECKING','MERGING','MERGED','UNKNOWN') OR ("clickId" IS NOT NULL AND "clickDeliveryId" IS NOT NULL AND "clickOpenId" IS NOT NULL AND "clickBindingId" IS NOT NULL AND "clickBindingVersion" IS NOT NULL)),
    ADD CONSTRAINT "merge_authorized" CHECK ("state" NOT IN ('MERGING','MERGED') OR "authorizationId" IS NOT NULL);
ALTER TABLE "PrMergeCardDelivery"
    ADD CONSTRAINT "PrMergeCardDelivery_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "PrMergeRequest" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    ADD CONSTRAINT "merge_delivery_location" CHECK (("parentMessageId" IS NULL) <> ("recipientOpenId" IS NULL));

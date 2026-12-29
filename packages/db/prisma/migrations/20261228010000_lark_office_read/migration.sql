-- AlterEnum
ALTER TYPE "LarkProcessingState" ADD VALUE 'WAITING_OAUTH';

-- AlterTable
ALTER TABLE "LarkOAuthState" ADD COLUMN     "appId" TEXT,
ADD COLUMN     "expectedOpenId" TEXT,
ADD COLUMN     "officeRead" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "resumeMessageId" TEXT,
ADD COLUMN     "sequence" BIGSERIAL NOT NULL;

-- AlterTable
ALTER TABLE "LarkUserConnection" ADD COLUMN     "grantSequence" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "officeRead" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "LarkMessage" ADD COLUMN     "officeContextEncrypted" TEXT,
ADD COLUMN     "officeTopicId" TEXT,
ADD COLUMN     "officeFollowup" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "officeDirectChatId" TEXT,
ADD COLUMN     "officeExpiresAt" TIMESTAMP(3),
ADD COLUMN     "officeGrant" BIGINT,
ADD COLUMN     "officeQueuedAt" TIMESTAMP(3),
ADD COLUMN     "officeReplyTo" TEXT;

-- CreateTable
CREATE TABLE "LarkOfficePolicy" (
    "workspaceId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "LarkOfficePolicy_pkey" PRIMARY KEY ("workspaceId","appId","tenantKey")
);

-- CreateIndex
CREATE UNIQUE INDEX "LarkOAuthState_sequence_key" ON "LarkOAuthState"("sequence");

-- CreateIndex
CREATE UNIQUE INDEX "LarkOAuthState_resumeMessageId_key" ON "LarkOAuthState"("resumeMessageId");

-- CreateIndex
CREATE INDEX "LarkOAuthState_workspaceId_actorId_appId_tenantKey_idx" ON "LarkOAuthState"("workspaceId", "actorId", "appId", "tenantKey");

-- CreateIndex
CREATE INDEX "LarkMessage_office_history_idx" ON "LarkMessage"("appId", "tenantKey", "senderOpenId", "officeExpiresAt");

-- CreateIndex
CREATE INDEX "LarkMessage_officeExpiresAt_idx" ON "LarkMessage"("officeExpiresAt");

-- AddForeignKey
ALTER TABLE "LarkOfficePolicy" ADD CONSTRAINT "LarkOfficePolicy_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LarkOAuthState" ADD CONSTRAINT "LarkOAuthState_resumeMessageId_fkey" FOREIGN KEY ("resumeMessageId") REFERENCES "LarkMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 保留已有连接及密文，新增只读连接独立刷新，不覆盖先前写入授权。
CREATE UNIQUE INDEX "LarkUserConnection_owner_purpose_key" ON "LarkUserConnection"("workspaceId", "actorId", "appId", "tenantKey", "officeRead");
DROP INDEX "LarkUserConnection_workspaceId_actorId_appId_tenantKey_key";

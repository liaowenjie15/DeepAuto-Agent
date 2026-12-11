CREATE TABLE "LarkBaseDraft" (
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "conversationKey" TEXT NOT NULL,
    "senderOpenId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "state" TEXT NOT NULL,
    "encryptedPlan" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "executionInvocationId" TEXT,
    CONSTRAINT "LarkBaseDraft_pkey" PRIMARY KEY ("workspaceId", "actorId", "appId", "tenantKey", "conversationKey"),
    CONSTRAINT "LarkBaseDraft_state_check" CHECK ("state" IN ('DRAFT', 'RUNNING', 'PARTIAL', 'UNKNOWN', 'COMPLETED', 'CANCELLED')),
    CONSTRAINT "LarkBaseDraft_member_fkey" FOREIGN KEY ("actorId", "workspaceId") REFERENCES "WorkspaceMember"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE
);

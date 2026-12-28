ALTER TYPE "LarkMessageKind" ADD VALUE 'FEEDBACK';
ALTER TYPE "LarkProcessingState" ADD VALUE 'RECORDED';

CREATE TABLE "LarkFeedbackChat" (
    "workspaceId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "tenantKey" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    CONSTRAINT "LarkFeedbackChat_pkey" PRIMARY KEY ("workspaceId", "appId", "tenantKey"),
    CONSTRAINT "LarkFeedbackChat_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

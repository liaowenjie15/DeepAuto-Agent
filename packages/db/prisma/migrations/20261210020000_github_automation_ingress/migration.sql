CREATE TYPE "GitHubAuthorizationSource" AS ENUM ('FEISHU_OAUTH', 'GITHUB_WEBHOOK');
CREATE TYPE "GitHubAutomationTargetKind" AS ENUM ('PULL_REQUEST', 'NEW_PULL_REQUEST');
CREATE TYPE "GitHubAutomationRequestState" AS ENUM ('QUEUED');

ALTER TYPE "LarkMessageKind" ADD VALUE 'GITHUB_AUTOMATION';
ALTER TABLE "GitHubAuthorizationSnapshot"
  ADD COLUMN "source" "GitHubAuthorizationSource" NOT NULL DEFAULT 'FEISHU_OAUTH',
  ALTER COLUMN "githubIdentityBindingId" DROP NOT NULL,
  ALTER COLUMN "bindingVersion" DROP NOT NULL;

CREATE TABLE "GitHubAutomationRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "invocationId" TEXT NOT NULL,
  "larkMessageId" TEXT,
  "workspaceId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "authorizationSnapshotId" TEXT NOT NULL,
  "repository" TEXT NOT NULL,
  "repositoryId" TEXT NOT NULL,
  "targetKind" "GitHubAutomationTargetKind" NOT NULL,
  "pullRequestNumber" INTEGER,
  "state" "GitHubAutomationRequestState" NOT NULL DEFAULT 'QUEUED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GitHubAutomationRequest_invocationId_fkey" FOREIGN KEY ("invocationId") REFERENCES "Invocation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GitHubAutomationRequest_larkMessageId_fkey" FOREIGN KEY ("larkMessageId") REFERENCES "LarkMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GitHubAutomationRequest_actorId_workspaceId_fkey" FOREIGN KEY ("actorId", "workspaceId") REFERENCES "WorkspaceMember"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "GitHubAutomationRequest_authorizationSnapshotId_fkey" FOREIGN KEY ("authorizationSnapshotId") REFERENCES "GitHubAuthorizationSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "GitHubAutomationRequest_invocationId_key" ON "GitHubAutomationRequest"("invocationId");
CREATE UNIQUE INDEX "GitHubAutomationRequest_larkMessageId_key" ON "GitHubAutomationRequest"("larkMessageId");
CREATE INDEX "GitHubAutomationRequest_workspaceId_actorId_state_createdAt_idx" ON "GitHubAutomationRequest"("workspaceId", "actorId", "state", "createdAt");
CREATE INDEX "GitHubAutomationRequest_repositoryId_targetKind_createdAt_idx" ON "GitHubAutomationRequest"("repositoryId", "targetKind", "createdAt");

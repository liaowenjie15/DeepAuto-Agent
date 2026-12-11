CREATE TYPE "GitHubRepositoryPermission" AS ENUM ('WRITE', 'MAINTAIN', 'ADMIN');

CREATE TABLE "GitHubOAuthState" (
    "stateHash" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "expectedLarkOpenId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GitHubOAuthState_pkey" PRIMARY KEY ("stateHash")
);

CREATE TABLE "GitHubIdentityBinding" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "githubUserId" TEXT NOT NULL,
    "githubLogin" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "invalidatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GitHubIdentityBinding_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "GitHubAuthorizationSnapshot" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "githubIdentityBindingId" TEXT NOT NULL,
    "bindingVersion" INTEGER NOT NULL,
    "githubUserId" TEXT NOT NULL,
    "githubLogin" TEXT NOT NULL,
    "repository" TEXT NOT NULL,
    "repositoryId" TEXT NOT NULL,
    "permission" "GitHubRepositoryPermission" NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GitHubAuthorizationSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "GitHubOAuthState_expiresAt_idx" ON "GitHubOAuthState"("expiresAt");
CREATE UNIQUE INDEX "GitHubIdentityBinding_actorId_workspaceId_key" ON "GitHubIdentityBinding"("actorId", "workspaceId");
CREATE UNIQUE INDEX "GitHubIdentityBinding_workspaceId_githubUserId_key" ON "GitHubIdentityBinding"("workspaceId", "githubUserId");
CREATE INDEX "GitHubIdentityBinding_workspaceId_githubUserId_invalidatedAt_idx" ON "GitHubIdentityBinding"("workspaceId", "githubUserId", "invalidatedAt");
CREATE INDEX "GitHubAuthorizationSnapshot_workspaceId_actorId_repositoryId_expiresAt_idx" ON "GitHubAuthorizationSnapshot"("workspaceId", "actorId", "repositoryId", "expiresAt");
CREATE INDEX "GitHubAuthorizationSnapshot_githubIdentityBindingId_createdAt_idx" ON "GitHubAuthorizationSnapshot"("githubIdentityBindingId", "createdAt");

ALTER TABLE "GitHubOAuthState" ADD CONSTRAINT "GitHubOAuthState_actorId_workspaceId_fkey"
  FOREIGN KEY ("actorId", "workspaceId") REFERENCES "WorkspaceMember"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GitHubIdentityBinding" ADD CONSTRAINT "GitHubIdentityBinding_actorId_workspaceId_fkey"
  FOREIGN KEY ("actorId", "workspaceId") REFERENCES "WorkspaceMember"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GitHubAuthorizationSnapshot" ADD CONSTRAINT "GitHubAuthorizationSnapshot_actorId_workspaceId_fkey"
  FOREIGN KEY ("actorId", "workspaceId") REFERENCES "WorkspaceMember"("id", "workspaceId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GitHubAuthorizationSnapshot" ADD CONSTRAINT "GitHubAuthorizationSnapshot_githubIdentityBindingId_fkey"
  FOREIGN KEY ("githubIdentityBindingId") REFERENCES "GitHubIdentityBinding"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

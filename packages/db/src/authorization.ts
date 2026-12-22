import type { InboundInvocation, Invocation } from '@deepauto/contracts';
import type {
  MemberRole,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';

export type AuthorizedInvocation = Invocation & {
  memberRole: MemberRole;
};

export function isGitHubCommentAuthorId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value))
  );
}

// Serialize the two local authorization facts with account rebinding and
// repository disablement until the admission/claim transaction commits.
export async function lockGitHubCommentAuthority(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    actorId: string;
    repositoryId?: string | null;
    githubCommentAuthorId?: string | null;
  },
): Promise<boolean> {
  const { workspaceId, actorId, repositoryId, githubCommentAuthorId } = input;
  if (
    !workspaceId ||
    !actorId ||
    !repositoryId ||
    !isGitHubCommentAuthorId(githubCommentAuthorId)
  )
    return false;
  const matches = await tx.$queryRaw<Array<{ matched: number }>>`
    SELECT 1 AS matched
    FROM "WorkspaceMember" AS m
    JOIN "WorkspaceRepository" AS repo ON repo."workspaceId" = m."workspaceId"
    WHERE m."workspaceId" = ${workspaceId} AND m."id" = ${actorId}
      AND m."active" AND m."githubUserId" = ${githubCommentAuthorId}
      AND repo."enabled" AND repo."providerRepositoryId" = ${repositoryId}
    FOR SHARE OF m, repo
  `;
  return matches.length === 1;
}

export async function authorizeInboundInvocation(
  prisma: PrismaClient,
  invocation: InboundInvocation,
): Promise<AuthorizedInvocation | null> {
  const member = await prisma.workspaceMember.findFirst({
    where: {
      workspaceId: invocation.workspaceId,
      active: true,
      ...(invocation.source === 'feishu'
        ? { larkOpenId: invocation.providerActorId }
        : { githubUserId: invocation.providerActorId }),
    },
    select: { id: true, role: true },
  });

  if (!member) return null;

  if (invocation.source === 'github') {
    if (!invocation.repositoryId) return null;
    const repository = await prisma.workspaceRepository.findUnique({
      where: {
        workspaceId_providerRepositoryId: {
          workspaceId: invocation.workspaceId,
          providerRepositoryId: invocation.repositoryId,
        },
      },
      select: { enabled: true },
    });
    if (!repository?.enabled) return null;
  }

  return {
    source: invocation.source,
    workspaceId: invocation.workspaceId,
    actorId: member.id,
    memberRole: member.role,
    conversationKey: invocation.conversationKey,
    anchor: invocation.anchor,
    instruction: invocation.instruction,
    sourceEventId: invocation.sourceEventId,
    receivedAt: invocation.receivedAt,
  };
}

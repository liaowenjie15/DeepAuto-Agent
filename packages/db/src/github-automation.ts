import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { createAuthorizedLarkJob } from './lark-pull-request';

// 旧链接、评审和授权占位没有可控制的 Job，不能进入进度通知、任务列表或回执扫描。
export const admittedDevelopmentMessage = {
  OR: [
    { kind: { not: 'GITHUB_AUTOMATION' } },
    {
      kind: 'GITHUB_AUTOMATION',
      chatType: 'GROUP',
      githubAutomationRequest: { is: { developmentBaseSha: { not: null } } },
      invocation: {
        source: 'FEISHU',
        anchor: 'MESSAGE',
        job: { is: { capabilityId: 'repository.change-pr.v1' } },
      },
    },
  ],
} satisfies Prisma.LarkMessageWhereInput;

export const developmentTargetSelect = {
  id: true,
  invocationId: true,
  larkMessageId: true,
  actorId: true,
  workspaceId: true,
  repository: true,
  repositoryId: true,
  targetKind: true,
  pullRequestNumber: true,
  developmentBaseSha: true,
  headSha: true,
  headRef: true,
  authorizationSnapshotId: true,
} satisfies Prisma.GitHubAutomationRequestSelect;

export type DevelopmentTarget = Prisma.GitHubAutomationRequestGetPayload<{
  select: typeof developmentTargetSelect;
}>;

export function matchesDevelopmentTarget(
  t: DevelopmentTarget,
  scope: {
    workspaceId: string;
    actorId: string;
    invocationId: string;
    repositoryId: string | null;
    messageId: string;
  },
) {
  return (
    t.invocationId === scope.invocationId &&
    t.larkMessageId === scope.messageId &&
    t.actorId === scope.actorId &&
    t.workspaceId === scope.workspaceId &&
    t.repositoryId === scope.repositoryId &&
    !!t.developmentBaseSha &&
    /^[a-f0-9]{40}$/.test(t.developmentBaseSha) &&
    (t.targetKind === 'PULL_REQUEST'
      ? t.pullRequestNumber !== null &&
        t.pullRequestNumber > 0 &&
        !!t.headSha &&
        /^[a-f0-9]{40}$/.test(t.headSha) &&
        !!t.headRef &&
        t.headRef !== 'main'
      : t.targetKind === 'NEW_PULL_REQUEST' &&
        t.pullRequestNumber === null &&
        t.headRef === null &&
        t.headSha === null)
  );
}

export type GitHubAutomationTarget =
  | { kind: 'PULL_REQUEST'; pullRequestNumber: number }
  | { kind: 'NEW_PULL_REQUEST' };

function validRepository(value: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(value);
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

type AutomationRequestInput = {
  invocationId: string;
  larkMessageId?: string;
  workspaceId: string;
  actorId: string;
  authorizationSnapshotId: string;
  repository: string;
  repositoryId: string;
  target: GitHubAutomationTarget;
  development?: {
    appId: string;
    tenantKey: string;
    originalInstruction: string;
    instruction: string;
    chatId: string;
    senderOpenId: string;
    baseSha: string;
    headSha: string | null;
    headRef: string | null;
    canAccept(): boolean;
  };
};

function validInput(input: AutomationRequestInput): boolean {
  return (
    input.invocationId.length > 0 &&
    (!input.larkMessageId || input.larkMessageId.length > 0) &&
    input.workspaceId.length > 0 &&
    input.actorId.length > 0 &&
    input.authorizationSnapshotId.length > 0 &&
    validRepository(input.repository) &&
    /^\d+$/.test(input.repositoryId) &&
    (input.target.kind !== 'PULL_REQUEST' ||
      (Number.isSafeInteger(input.target.pullRequestNumber) &&
        input.target.pullRequestNumber >= 1))
  );
}

function matchesRequest(
  existing: {
    invocationId: string;
    larkMessageId: string | null;
    workspaceId: string;
    actorId: string;
    repository: string;
    repositoryId: string;
    targetKind: string;
    pullRequestNumber: number | null;
  },
  input: AutomationRequestInput,
): boolean {
  return (
    existing.invocationId === input.invocationId &&
    existing.larkMessageId === (input.larkMessageId ?? null) &&
    existing.workspaceId === input.workspaceId &&
    existing.actorId === input.actorId &&
    existing.repository === input.repository &&
    existing.repositoryId === input.repositoryId &&
    existing.targetKind === input.target.kind &&
    existing.pullRequestNumber ===
      (input.target.kind === 'PULL_REQUEST'
        ? input.target.pullRequestNumber
        : null)
  );
}

/**
 * Persists the immutable Stage 2 admission target. Every foreign key is read
 * in the same transaction before insertion so a caller cannot bind a valid
 * invocation to another member, workspace, or repository authorization.
 */
export async function createOrGetGitHubAutomationRequest(
  prisma: PrismaClient,
  input: AutomationRequestInput,
): Promise<{ id: string; created: boolean } | null> {
  if (!validInput(input)) return null;

  return prisma.$transaction(async (tx) => {
    const dev = input.development;
    if (dev) {
      // 锁定首次消息。SDK 重投只复用已受理的原请求，旧记录不能因此取得执行资格。
      if (!input.larkMessageId || !dev.canAccept()) return null;
      const [owner] = await tx.$queryRaw<{ id: string }[]>`
        SELECT i.id FROM "Invocation" i JOIN "LarkMessage" m ON m."invocationId"=i.id
        WHERE i.id=${input.invocationId} AND i."workspaceId"=${input.workspaceId}
          AND i."actorId"=${input.actorId} AND i.source='FEISHU' AND i.anchor='MESSAGE'
          AND m.id=${input.larkMessageId} AND m."chatType"='GROUP' AND m."kind"='GITHUB_AUTOMATION'
          AND m."appId"=${dev.appId} AND m."tenantKey"=${dev.tenantKey} AND m."chatId"=${dev.chatId}
          AND m."senderOpenId"=${dev.senderOpenId} AND i."sourceEventId"=concat(m."appId", ':',m."tenantKey",':',m."messageId")
        FOR UPDATE OF i,m`;
      if (!owner) return null;
      const prior = await tx.gitHubAutomationRequest.findUnique({
        where: { invocationId: input.invocationId },
        select: developmentTargetSelect,
      });
      if (prior)
        return prior.developmentBaseSha && matchesRequest(prior, input)
          ? { id: prior.id, created: false }
          : null;
    }
    const [invocation, larkMessage, snapshot] = await Promise.all([
      tx.invocation.findUnique({
        where: { id: input.invocationId },
        select: {
          source: true,
          instruction: true,
          workspaceId: true,
          actorId: true,
          repositoryId: true,
        },
      }),
      input.larkMessageId
        ? tx.larkMessage.findUnique({
            where: { id: input.larkMessageId },
            select: { invocationId: true, contextSource: true },
          })
        : Promise.resolve(null),
      tx.gitHubAuthorizationSnapshot.findUnique({
        where: { id: input.authorizationSnapshotId },
        select: {
          workspaceId: true,
          actorId: true,
          repository: true,
          repositoryId: true,
          permission: true,
          source: true,
          githubUserId: true,
          githubIdentityBindingId: true,
          bindingVersion: true,
          expiresAt: true,
        },
      }),
    ]);

    if (
      !invocation ||
      invocation.workspaceId !== input.workspaceId ||
      invocation.actorId !== input.actorId ||
      (invocation.repositoryId !== null &&
        invocation.repositoryId !== input.repositoryId) ||
      (input.larkMessageId &&
        (!larkMessage ||
          larkMessage.invocationId !== input.invocationId ||
          invocation.source !== 'FEISHU')) ||
      (!input.larkMessageId && invocation.source !== 'GITHUB') ||
      !snapshot ||
      snapshot.workspaceId !== input.workspaceId ||
      snapshot.actorId !== input.actorId ||
      snapshot.repository !== input.repository ||
      snapshot.repositoryId !== input.repositoryId ||
      !['WRITE', 'MAINTAIN', 'ADMIN'].includes(snapshot.permission) ||
      snapshot.expiresAt <= new Date()
    ) {
      return null;
    }

    if (dev) {
      if (
        invocation.repositoryId !== null ||
        invocation.instruction !== '' ||
        !dev.instruction.trim() ||
        larkMessage?.contextSource !==
          'GITHUB_AUTOMATION_ROUTE:' +
            createHash('sha256')
              .update(dev.originalInstruction)
              .digest('hex') ||
        snapshot.source !== 'FEISHU_OAUTH' ||
        !snapshot.githubIdentityBindingId ||
        !snapshot.bindingVersion ||
        !/^[a-f0-9]{40}$/.test(dev.baseSha) ||
        (input.target.kind === 'PULL_REQUEST'
          ? !dev.headSha ||
            !dev.headRef ||
            dev.headRef === 'main' ||
            !/^[a-f0-9]{40}$/.test(dev.headSha)
          : dev.headRef !== null || dev.headSha !== null)
      )
        return null;
      const [grant] = await tx.$queryRaw<{ id: string }[]>`
        SELECT b.id FROM "GitHubIdentityBinding" b
        JOIN "WorkspaceMember" m ON m.id=b."actorId" AND m."workspaceId"=b."workspaceId"
        JOIN "WorkspaceRepository" r ON r."workspaceId"=m."workspaceId"
        WHERE m.active AND m.role IN ('OPERATOR','ADMIN') AND m."larkOpenId"=${dev.senderOpenId}
          AND m.id=${input.actorId} AND m."workspaceId"=${input.workspaceId}
          AND b.id=${snapshot.githubIdentityBindingId} AND b.version=${snapshot.bindingVersion} AND b."invalidatedAt" IS NULL
          AND b."githubUserId"=${snapshot.githubUserId} AND m."githubUserId"=b."githubUserId"
          AND r.enabled AND r."providerRepositoryId"=${input.repositoryId}
          AND (r."repositoryFullName" IS NULL OR r."repositoryFullName"=${input.repository})
          FOR SHARE OF b,m,r`;
      if (!grant) return null;
    }
    try {
      const request = await tx.gitHubAutomationRequest.create({
        data: {
          invocationId: input.invocationId,
          larkMessageId: input.larkMessageId,
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          authorizationSnapshotId: input.authorizationSnapshotId,
          repository: input.repository,
          repositoryId: input.repositoryId,
          targetKind: input.target.kind,
          ...(dev && {
            developmentBaseSha: dev.baseSha,
            headSha: dev.headSha,
            headRef: dev.headRef,
          }),
          pullRequestNumber:
            input.target.kind === 'PULL_REQUEST'
              ? input.target.pullRequestNumber
              : null,
        },
        select: { id: true },
      });
      if (dev) {
        const queued = await createAuthorizedLarkJob(tx, {
          mode: 'automation',
          requestId: request.id,
          instruction: dev.instruction,
          invocationId: input.invocationId,
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          appId: dev.appId,
          tenantKey: dev.tenantKey,
          repository: input.repository,
          repositoryId: input.repositoryId,
        });
        if (!queued?.created || !dev.canAccept())
          throw new Error('DEVELOPMENT_ADMISSION_LOST');
      }
      return { id: request.id, created: true };
    } catch (error) {
      if (dev || !isUniqueConstraintError(error)) throw error;

      const existing = await tx.gitHubAutomationRequest.findFirst({
        where: {
          OR: [
            { invocationId: input.invocationId },
            ...(input.larkMessageId
              ? [{ larkMessageId: input.larkMessageId }]
              : []),
          ],
        },
        select: {
          id: true,
          invocationId: true,
          larkMessageId: true,
          workspaceId: true,
          actorId: true,
          repository: true,
          repositoryId: true,
          targetKind: true,
          pullRequestNumber: true,
        },
      });
      if (!existing || !matchesRequest(existing, input)) {
        throw new Error('GitHub automation request identity conflict');
      }
      return { id: existing.id, created: false };
    }
  });
}

/**
 * Creates (or safely reuses) the durable GitHub invocation for a verified
 * comment identity. A webhook delivery can be retried under a new delivery
 * UUID, so the normalized comment idempotency key—not the delivery ID—is the
 * durable uniqueness boundary. This deliberately records no raw payload and
 * uses only verified normalized values supplied by the gateway.
 */
export async function createOrGetGitHubAutomationInvocation(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    repositoryId: string;
    conversationKey: string;
    anchor: 'pull-request' | 'comment';
    instruction: string;
    idempotencyKey: string;
    receivedAt: string;
  },
): Promise<{ id: string; created: boolean } | null> {
  if (
    !input.workspaceId ||
    !input.actorId ||
    !/^\d+$/.test(input.repositoryId) ||
    !input.conversationKey ||
    !input.instruction.trim() ||
    !/^github:(?:comment|review-comment):\d+$/u.test(input.idempotencyKey) ||
    Number.isNaN(new Date(input.receivedAt).getTime())
  ) {
    return null;
  }

  try {
    const invocation = await prisma.invocation.create({
      data: {
        source: 'GITHUB',
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        conversationKey: input.conversationKey,
        anchor: input.anchor === 'pull-request' ? 'PULL_REQUEST' : 'COMMENT',
        instruction: input.instruction.trim(),
        repositoryId: input.repositoryId,
        sourceEventId: input.idempotencyKey,
        receivedAt: new Date(input.receivedAt),
      },
      select: { id: true },
    });
    return { id: invocation.id, created: true };
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
    const existing = await prisma.invocation.findUnique({
      where: {
        source_sourceEventId: {
          source: 'GITHUB',
          sourceEventId: input.idempotencyKey,
        },
      },
      select: {
        id: true,
        workspaceId: true,
        actorId: true,
        repositoryId: true,
        conversationKey: true,
        anchor: true,
        instruction: true,
      },
    });
    const expectedAnchor =
      input.anchor === 'pull-request' ? 'PULL_REQUEST' : 'COMMENT';
    if (
      !existing ||
      existing.workspaceId !== input.workspaceId ||
      existing.actorId !== input.actorId ||
      existing.repositoryId !== input.repositoryId ||
      existing.conversationKey !== input.conversationKey ||
      existing.anchor !== expectedAnchor ||
      existing.instruction !== input.instruction.trim()
    ) {
      throw new Error('GitHub automation invocation identity conflict');
    }
    return { id: existing.id, created: false };
  }
}

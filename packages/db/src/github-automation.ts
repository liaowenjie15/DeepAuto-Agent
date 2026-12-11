import type { PrismaClient } from './generated/prisma/client';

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
    const [invocation, larkMessage, snapshot] = await Promise.all([
      tx.invocation.findUnique({
        where: { id: input.invocationId },
        select: {
          source: true,
          workspaceId: true,
          actorId: true,
          repositoryId: true,
        },
      }),
      input.larkMessageId
        ? tx.larkMessage.findUnique({
            where: { id: input.larkMessageId },
            select: { invocationId: true },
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
          pullRequestNumber:
            input.target.kind === 'PULL_REQUEST'
              ? input.target.pullRequestNumber
              : null,
        },
        select: { id: true },
      });
      return { id: request.id, created: true };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;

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

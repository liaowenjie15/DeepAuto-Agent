import type { PrismaClient } from './generated/prisma/client';

export type CreatePrReviewExecutionInput = {
  workspaceId: string;
  actorId: string;
  providerActorId: string;
  providerRepositoryId: string;
  repositoryFullName: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  sourceEventId: string;
};

export type PrReviewExecutionCreation =
  | { status: 'unauthorized' }
  | { status: 'accepted'; executionId: string; created: boolean };

export type PrReviewDeliveryLookup = {
  workspaceId: string;
  actorId: string;
  providerActorId: string;
  providerRepositoryId: string;
  repositoryFullName: string;
  pullRequestNumber: number;
  sourceEventId: string;
};

const reviewVersion = 1;
const shaPattern = /^[a-f0-9]{40}$/i;

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function assertInput(input: CreatePrReviewExecutionInput): void {
  if (
    !input.workspaceId ||
    !input.actorId ||
    !input.providerActorId ||
    !input.providerRepositoryId ||
    !input.sourceEventId ||
    !/^[^/\s]+\/[^/\s]+$/.test(input.repositoryFullName) ||
    !Number.isInteger(input.pullRequestNumber) ||
    input.pullRequestNumber <= 0 ||
    !shaPattern.test(input.baseSha) ||
    !shaPattern.test(input.headSha)
  ) {
    throw new Error('Invalid PR review execution input');
  }
}

export async function findPrReviewDelivery(
  prisma: PrismaClient,
  input: PrReviewDeliveryLookup,
): Promise<'absent' | 'duplicate' | 'conflict'> {
  const existing = await prisma.prReviewExecution.findFirst({
    where: {
      workspaceId: input.workspaceId,
      sourceEventId: input.sourceEventId,
    },
    select: {
      actorId: true,
      providerActorId: true,
      providerRepositoryId: true,
      repositoryFullName: true,
      pullRequestNumber: true,
    },
  });
  if (!existing) return 'absent';
  return existing.actorId === input.actorId &&
    existing.providerActorId === input.providerActorId &&
    existing.providerRepositoryId === input.providerRepositoryId &&
    existing.repositoryFullName === input.repositoryFullName &&
    existing.pullRequestNumber === input.pullRequestNumber
    ? 'duplicate'
    : 'conflict';
}

export async function createOrGetPrReviewExecution(
  prisma: PrismaClient,
  input: CreatePrReviewExecutionInput,
): Promise<PrReviewExecutionCreation> {
  assertInput(input);
  try {
    return await prisma.$transaction(async (transaction) => {
      const member = await transaction.workspaceMember.findFirst({
        where: {
          id: input.actorId,
          workspaceId: input.workspaceId,
          githubUserId: input.providerActorId,
          active: true,
        },
        select: { id: true },
      });
      if (!member) return { status: 'unauthorized' as const };

      const repository = await transaction.workspaceRepository.findUnique({
        where: {
          workspaceId_providerRepositoryId: {
            workspaceId: input.workspaceId,
            providerRepositoryId: input.providerRepositoryId,
          },
        },
        select: { enabled: true },
      });
      if (!repository?.enabled) return { status: 'unauthorized' as const };

      const execution = await transaction.prReviewExecution.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: member.id,
          providerActorId: input.providerActorId,
          providerRepositoryId: input.providerRepositoryId,
          repositoryFullName: input.repositoryFullName,
          pullRequestNumber: input.pullRequestNumber,
          baseSha: input.baseSha,
          headSha: input.headSha,
          reviewVersion,
          sourceEventId: input.sourceEventId,
        },
        select: { id: true },
      });
      await transaction.auditEvent.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: member.id,
          action: 'github.pr_review_execution_created',
          metadata: {
            providerRepositoryId: input.providerRepositoryId,
            pullRequestNumber: input.pullRequestNumber,
            baseSha: input.baseSha,
            headSha: input.headSha,
            reviewVersion,
            sourceEventId: input.sourceEventId,
          },
        },
      });
      return {
        status: 'accepted' as const,
        executionId: execution.id,
        created: true,
      };
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;

    const delivered = await prisma.prReviewExecution.findUnique({
      where: { sourceEventId: input.sourceEventId },
      select: {
        id: true,
        workspaceId: true,
        actorId: true,
        providerActorId: true,
        providerRepositoryId: true,
        repositoryFullName: true,
        pullRequestNumber: true,
      },
    });
    if (delivered) {
      if (
        delivered.workspaceId !== input.workspaceId ||
        delivered.actorId !== input.actorId ||
        delivered.providerActorId !== input.providerActorId ||
        delivered.providerRepositoryId !== input.providerRepositoryId ||
        delivered.repositoryFullName !== input.repositoryFullName ||
        delivered.pullRequestNumber !== input.pullRequestNumber
      ) {
        throw new Error('Conflicting PR review delivery identity');
      }
      return {
        status: 'accepted',
        executionId: delivered.id,
        created: false,
      };
    }

    const existing = await prisma.prReviewExecution.findFirst({
      where: {
        workspaceId: input.workspaceId,
        providerRepositoryId: input.providerRepositoryId,
        pullRequestNumber: input.pullRequestNumber,
        baseSha: input.baseSha,
        headSha: input.headSha,
        reviewVersion,
      },
      select: {
        id: true,
        providerActorId: true,
        repositoryFullName: true,
      },
    });
    if (
      !existing ||
      existing.repositoryFullName !== input.repositoryFullName ||
      existing.providerActorId !== input.providerActorId
    ) {
      throw new Error('Conflicting PR review execution identity');
    }
    return {
      status: 'accepted',
      executionId: existing.id,
      created: false,
    };
  }
}

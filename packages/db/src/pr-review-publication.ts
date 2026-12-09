import { createHash } from 'node:crypto';
import { type PrReviewResult, prReviewResultSchema } from '@deepauto/contracts';
import type { PrismaClient } from './generated/prisma/client';
import { createOrGetPrReviewExecution } from './pr-review-execution';

export type ClaimedPrReviewPublication = {
  id: string;
  workspaceId: string;
  actorId: string;
  providerActorId: string;
  providerRepositoryId: string;
  repositoryFullName: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
  marker: string;
  result: PrReviewResult;
};

export async function claimNextPrReviewPublication(
  prisma: PrismaClient,
  repository: { id: string; fullName: string },
  now = new Date(),
): Promise<ClaimedPrReviewPublication | null> {
  const pending = await prisma.prReviewExecution.findFirst({
    where: {
      providerRepositoryId: repository.id,
      publicationStatus: 'PENDING',
      status: { in: ['COMPLETED', 'INCOMPLETE'] },
    },
    orderBy: { createdAt: 'asc' },
    include: { member: true, repository: true },
  });
  if (!pending) return null;
  const authorized =
    pending.repositoryFullName === repository.fullName &&
    pending.repository.enabled &&
    pending.member.active &&
    pending.providerActorId !== null &&
    pending.member.githubUserId === pending.providerActorId &&
    pending.member.workspaceId === pending.workspaceId &&
    pending.repository.workspaceId === pending.workspaceId;
  if (!authorized || !pending.result) {
    await prisma.prReviewExecution.updateMany({
      where: { id: pending.id, publicationStatus: 'PENDING' },
      data: {
        publicationStatus: 'FAILED',
        publicationReason:
          'Review publication authorization or result is invalid',
        publicationFinishedAt: now,
      },
    });
    return null;
  }
  const parsed = prReviewResultSchema.safeParse(pending.result);
  if (
    !parsed.success ||
    parsed.data.subject.workspaceId !== pending.workspaceId ||
    parsed.data.subject.actorId !== pending.actorId ||
    parsed.data.subject.repositoryId !== pending.providerRepositoryId ||
    parsed.data.subject.pullRequestNumber !== pending.pullRequestNumber ||
    parsed.data.subject.baseSha !== pending.baseSha ||
    parsed.data.subject.headSha !== pending.headSha
  ) {
    await prisma.prReviewExecution.updateMany({
      where: { id: pending.id, publicationStatus: 'PENDING' },
      data: {
        publicationStatus: 'FAILED',
        publicationReason:
          'Review result does not match its authorized subject',
        publicationFinishedAt: now,
      },
    });
    return null;
  }
  const key = [
    pending.workspaceId,
    pending.providerRepositoryId,
    pending.pullRequestNumber,
    pending.baseSha,
    pending.headSha,
    pending.reviewVersion,
  ].join(':');
  const marker = `<!-- deepauto-pr-review:${createHash('sha256').update(key).digest('hex')} -->`;
  const claimed = await prisma.prReviewExecution.updateMany({
    where: {
      id: pending.id,
      publicationStatus: 'PENDING',
      status: { in: ['COMPLETED', 'INCOMPLETE'] },
    },
    data: {
      publicationStatus: 'CLAIMED',
      publicationMarker: marker,
      publicationClaimedAt: now,
    },
  });
  return claimed.count === 1
    ? {
        id: pending.id,
        workspaceId: pending.workspaceId,
        actorId: pending.actorId,
        providerActorId: pending.providerActorId!,
        providerRepositoryId: pending.providerRepositoryId,
        repositoryFullName: pending.repositoryFullName,
        pullRequestNumber: pending.pullRequestNumber,
        baseSha: pending.baseSha,
        headSha: pending.headSha,
        marker,
        result: parsed.data,
      }
    : null;
}

export async function finishPrReviewPublication(
  prisma: PrismaClient,
  claim: ClaimedPrReviewPublication,
  outcome:
    | { status: 'PUBLISHED'; reviewId: bigint }
    | { status: 'STALE' | 'UNKNOWN' | 'FAILED'; reason: string },
  now = new Date(),
): Promise<boolean> {
  return prisma.$transaction(async (transaction) => {
    const updated = await transaction.prReviewExecution.updateMany({
      where: {
        id: claim.id,
        workspaceId: claim.workspaceId,
        actorId: claim.actorId,
        providerRepositoryId: claim.providerRepositoryId,
        publicationStatus: 'CLAIMED',
        publicationMarker: claim.marker,
      },
      data: {
        publicationStatus: outcome.status,
        publishedReviewId:
          outcome.status === 'PUBLISHED' ? outcome.reviewId : null,
        publicationReason:
          outcome.status === 'PUBLISHED' ? null : outcome.reason,
        publicationFinishedAt: now,
      },
    });
    if (updated.count === 1)
      await transaction.auditEvent.create({
        data: {
          workspaceId: claim.workspaceId,
          actorId: claim.actorId,
          action: 'github.pr_review_publication_finished',
          metadata: {
            executionId: claim.id,
            status: outcome.status,
            ...(outcome.status === 'PUBLISHED'
              ? { reviewId: outcome.reviewId.toString() }
              : {}),
          },
        },
      });
    return updated.count === 1;
  });
}

export async function isPrReviewPublicationAuthorized(
  prisma: PrismaClient,
  claim: ClaimedPrReviewPublication,
): Promise<boolean> {
  const current = await prisma.prReviewExecution.findFirst({
    where: {
      id: claim.id,
      workspaceId: claim.workspaceId,
      actorId: claim.actorId,
      providerRepositoryId: claim.providerRepositoryId,
      publicationStatus: 'CLAIMED',
      publicationMarker: claim.marker,
      member: { active: true, githubUserId: claim.providerActorId },
      repository: { enabled: true },
    },
    select: { repositoryFullName: true, baseSha: true, headSha: true },
  });
  if (!current) return false;
  return (
    current.repositoryFullName === claim.repositoryFullName &&
    current.baseSha === claim.baseSha &&
    current.headSha === claim.headSha
  );
}

export async function createReviewForUpdatedPr(
  prisma: PrismaClient,
  claim: Pick<
    ClaimedPrReviewPublication,
    | 'id'
    | 'workspaceId'
    | 'actorId'
    | 'providerActorId'
    | 'providerRepositoryId'
    | 'repositoryFullName'
    | 'pullRequestNumber'
  >,
  target: { baseSha: string; headSha: string },
): Promise<void> {
  await createOrGetPrReviewExecution(prisma, {
    workspaceId: claim.workspaceId,
    actorId: claim.actorId,
    providerActorId: claim.providerActorId,
    providerRepositoryId: claim.providerRepositoryId,
    repositoryFullName: claim.repositoryFullName,
    pullRequestNumber: claim.pullRequestNumber,
    baseSha: target.baseSha,
    headSha: target.headSha,
    sourceEventId: `pr-review-refresh:${claim.id}:${target.baseSha}:${target.headSha}`,
  });
}

export async function findUncertainPrReviewPublications(
  prisma: PrismaClient,
  providerRepositoryId: string,
) {
  return prisma.prReviewExecution.findMany({
    where: {
      providerRepositoryId,
      publicationStatus: { in: ['CLAIMED', 'UNKNOWN'] },
      status: { in: ['COMPLETED', 'INCOMPLETE'] },
    },
    select: {
      id: true,
      workspaceId: true,
      actorId: true,
      providerActorId: true,
      providerRepositoryId: true,
      repositoryFullName: true,
      pullRequestNumber: true,
      baseSha: true,
      headSha: true,
      publicationMarker: true,
      publicationClaimedAt: true,
      member: { select: { active: true, githubUserId: true } },
      repository: { select: { enabled: true } },
    },
  });
}

export async function confirmUncertainPrReviewPublication(
  prisma: PrismaClient,
  input: {
    id: string;
    workspaceId: string;
    actorId: string;
    providerRepositoryId: string;
    marker: string;
    reviewId: bigint;
  },
): Promise<void> {
  await prisma.$transaction(async (transaction) => {
    const current = await transaction.prReviewExecution.findFirst({
      where: {
        id: input.id,
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        providerRepositoryId: input.providerRepositoryId,
        publicationMarker: input.marker,
        publicationStatus: { in: ['CLAIMED', 'UNKNOWN'] },
      },
      select: { workspaceId: true, actorId: true },
    });
    if (!current) return;
    const updated = await transaction.prReviewExecution.updateMany({
      where: {
        id: input.id,
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        providerRepositoryId: input.providerRepositoryId,
        publicationMarker: input.marker,
        publicationStatus: { in: ['CLAIMED', 'UNKNOWN'] },
      },
      data: {
        publicationStatus: 'PUBLISHED',
        publishedReviewId: input.reviewId,
        publicationReason: null,
        publicationFinishedAt: new Date(),
      },
    });
    if (updated.count === 1)
      await transaction.auditEvent.create({
        data: {
          workspaceId: current.workspaceId,
          actorId: current.actorId,
          action: 'github.pr_review_publication_reconciled',
          metadata: {
            executionId: input.id,
            reviewId: input.reviewId.toString(),
          },
        },
      });
  });
}

export async function markUnconfirmedPrReviewPublicationUnknown(
  prisma: PrismaClient,
  input: {
    id: string;
    workspaceId: string;
    actorId: string;
    providerRepositoryId: string;
    marker: string;
    claimedAt: Date;
  },
  now = new Date(),
): Promise<void> {
  if (input.claimedAt.getTime() > now.getTime() - 60 * 60 * 1000) return;
  await prisma.prReviewExecution.updateMany({
    where: {
      id: input.id,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      providerRepositoryId: input.providerRepositoryId,
      publicationMarker: input.marker,
      publicationStatus: 'CLAIMED',
      publicationClaimedAt: input.claimedAt,
    },
    data: {
      publicationStatus: 'UNKNOWN',
      publicationReason:
        'Publication claim has no confirmed GitHub Review; read-only reconciliation continues',
      publicationFinishedAt: now,
    },
  });
}

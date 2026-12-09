import { createHash, randomBytes } from 'node:crypto';
import {
  isSafeExecutionSummary,
  type PrReviewResult,
  prReviewResultSchema,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';

const bootstrapLifetimeMs = 20 * 60 * 1000;
const personalAddressPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;

function hashCapability(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export type ClaimedPrReview = {
  id: string;
  repositoryFullName: string;
  bootstrapCapability: string;
};

export async function claimNextPrReview(
  prisma: PrismaClient,
  repository: { id: string; fullName: string },
  now = new Date(),
): Promise<ClaimedPrReview | null> {
  const pending = await prisma.prReviewExecution.findFirst({
    where: { status: 'PENDING', providerRepositoryId: repository.id },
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
  if (!authorized) {
    await prisma.prReviewExecution.updateMany({
      where: { id: pending.id, status: 'PENDING' },
      data: {
        status: 'FAILED',
        statusReason: 'Review authorization is no longer valid',
        finishedAt: now,
      },
    });
    return null;
  }
  const capability = randomBytes(48).toString('base64url');
  const claimed = await prisma.prReviewExecution.updateMany({
    where: { id: pending.id, status: 'PENDING' },
    data: {
      status: 'DISPATCHING',
      bootstrapHash: hashCapability(capability),
      bootstrapExpiresAt: new Date(now.getTime() + bootstrapLifetimeMs),
      startedAt: now,
    },
  });
  return claimed.count === 1
    ? {
        id: pending.id,
        repositoryFullName: pending.repositoryFullName,
        bootstrapCapability: capability,
      }
    : null;
}

export async function recordPrReviewDispatchOutcome(
  prisma: PrismaClient,
  executionId: string,
  dispatched: boolean,
): Promise<void> {
  // A failed network call may have reached GitHub. Never redispatch this record automatically.
  await prisma.prReviewExecution.updateMany({
    where: { id: executionId, status: 'DISPATCHING' },
    data: {
      ...(dispatched ? { status: 'RUNNING' as const } : {}),
      statusReason: dispatched
        ? null
        : 'Workflow dispatch outcome is unknown; manual reconciliation is required',
    },
  });
}

export async function consumePrReviewBootstrap(
  prisma: PrismaClient,
  input: {
    executionId: string;
    capability: string;
    runId: bigint;
    runAttempt: number;
    repositoryId: string;
  },
  now = new Date(),
): Promise<{
  workspaceId: string;
  actorId: string;
  repositoryId: string;
  repositoryFullName: string;
  pullRequestNumber: number;
  baseSha: string;
  headSha: string;
} | null> {
  const current = await prisma.prReviewExecution.findFirst({
    where: {
      id: input.executionId,
      providerRepositoryId: input.repositoryId,
      status: { in: ['DISPATCHING', 'RUNNING'] },
      member: { active: true },
      repository: { enabled: true },
    },
    include: { member: true },
  });
  if (
    !current?.bootstrapHash ||
    !current.bootstrapExpiresAt ||
    !current.providerActorId ||
    current.member.githubUserId !== current.providerActorId ||
    current.bootstrapExpiresAt <= now ||
    current.bootstrapHash !== hashCapability(input.capability) ||
    current.externalRunId !== null ||
    !Number.isInteger(input.runAttempt) ||
    input.runAttempt <= 0
  )
    return null;
  const accepted = await prisma.prReviewExecution.updateMany({
    where: {
      id: current.id,
      bootstrapHash: current.bootstrapHash,
      externalRunId: null,
      status: { in: ['DISPATCHING', 'RUNNING'] },
    },
    data: {
      bootstrapHash: null,
      bootstrapExpiresAt: null,
      externalRunId: input.runId,
      externalRunAttempt: input.runAttempt,
      status: 'RUNNING',
      statusReason: null,
    },
  });
  if (accepted.count !== 1) return null;
  return {
    workspaceId: current.workspaceId,
    actorId: current.actorId,
    repositoryId: current.providerRepositoryId,
    repositoryFullName: current.repositoryFullName,
    pullRequestNumber: current.pullRequestNumber,
    baseSha: current.baseSha,
    headSha: current.headSha,
  };
}

export async function getActivePrReviewRun(
  prisma: PrismaClient,
  executionId: string,
  runId: bigint,
  runAttempt: number,
): Promise<boolean> {
  const current = await prisma.prReviewExecution.findFirst({
    where: {
      id: executionId,
      status: 'RUNNING',
      externalRunId: runId,
      externalRunAttempt: runAttempt,
      member: { active: true },
      repository: { enabled: true },
    },
    include: { member: true },
  });
  return Boolean(
    current?.providerActorId &&
      current.member.githubUserId === current.providerActorId,
  );
}

export async function acceptPrReviewCallback(
  prisma: PrismaClient,
  input: {
    executionId: string;
    runId: bigint;
    runAttempt: number;
    result: PrReviewResult;
  },
  now = new Date(),
): Promise<boolean> {
  const result = prReviewResultSchema.parse(input.result);
  const current = await prisma.prReviewExecution.findFirst({
    where: {
      id: input.executionId,
      status: 'RUNNING',
      externalRunId: input.runId,
      externalRunAttempt: input.runAttempt,
      member: { active: true },
      repository: { enabled: true },
    },
    include: { member: true },
  });
  if (
    !current?.providerActorId ||
    current.member.githubUserId !== current.providerActorId
  )
    return false;
  const subject = result.subject;
  if (
    subject.workspaceId !== current.workspaceId ||
    subject.actorId !== current.actorId ||
    subject.repositoryId !== current.providerRepositoryId ||
    subject.pullRequestNumber !== current.pullRequestNumber ||
    subject.baseSha !== current.baseSha ||
    subject.headSha !== current.headSha
  )
    return false;
  const texts = [
    result.statusReason,
    ...result.coverage.map((item) => item.reason),
    ...result.findings.flatMap((item) => [item.body, item.suggestion]),
    ...result.testGaps.map((item) => item.behavior),
    ...result.checks.map((item) => item.reason),
    ...result.subject.changedFiles.map((item) => item.path),
    ...result.testGaps.map((item) => item.suggestedTestPath),
  ].filter((value): value is string => Boolean(value));
  if (
    texts.some(
      (value) =>
        !isSafeExecutionSummary(value) || personalAddressPattern.test(value),
    )
  )
    return false;
  const status =
    result.status === 'completed'
      ? 'COMPLETED'
      : result.status === 'incomplete'
        ? 'INCOMPLETE'
        : 'FAILED';
  const accepted = await prisma.prReviewExecution.updateMany({
    where: {
      id: current.id,
      status: 'RUNNING',
      externalRunId: input.runId,
      externalRunAttempt: input.runAttempt,
    },
    data: {
      status,
      statusReason: result.statusReason ?? null,
      result: result as Prisma.InputJsonValue,
      finishedAt: now,
    },
  });
  return accepted.count === 1;
}

export async function failPrReviewRun(
  prisma: PrismaClient,
  input: { executionId: string; runId: bigint; runAttempt: number },
  now = new Date(),
): Promise<boolean> {
  const failed = await prisma.prReviewExecution.updateMany({
    where: {
      id: input.executionId,
      status: 'RUNNING',
      externalRunId: input.runId,
      externalRunAttempt: input.runAttempt,
    },
    data: {
      status: 'FAILED',
      statusReason: 'Review workflow failed before producing a valid result',
      finishedAt: now,
    },
  });
  return failed.count === 1;
}

export async function findUnfinishedPrReviewRuns(prisma: PrismaClient): Promise<
  Array<{
    executionId: string;
    runId: bigint;
  }>
> {
  const current = await prisma.prReviewExecution.findMany({
    where: { status: 'RUNNING', externalRunId: { not: null } },
    orderBy: { updatedAt: 'asc' },
    select: { id: true, externalRunId: true },
  });
  return current.flatMap((item) =>
    item.externalRunId
      ? [{ executionId: item.id, runId: item.externalRunId }]
      : [],
  );
}

export async function finishPrReviewWithoutCallback(
  prisma: PrismaClient,
  input: { executionId: string; runId: bigint; conclusion: string | null },
  now = new Date(),
): Promise<void> {
  const status =
    input.conclusion === 'timed_out'
      ? 'TIMED_OUT'
      : input.conclusion === 'cancelled'
        ? 'CANCELLED'
        : 'FAILED';
  await prisma.prReviewExecution.updateMany({
    where: {
      id: input.executionId,
      externalRunId: input.runId,
      status: 'RUNNING',
    },
    data: {
      status,
      statusReason: 'Review workflow finished without an accepted result',
      finishedAt: now,
    },
  });
}

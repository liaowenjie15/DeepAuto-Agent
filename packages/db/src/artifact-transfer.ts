import { createHash, randomBytes } from 'node:crypto';
import {
  type ArtifactManifest,
  artifactManifestSchema,
  executionCapabilitySnapshotSchema,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import {
  type AttachmentConfiguration,
  authorizeAttachmentMessage,
} from './lark-attachment';

const tokenHash = (token: string) =>
  createHash('sha256').update(token).digest('hex');
export async function authorizedArtifactExecution(
  tx: Prisma.TransactionClient,
  config: AttachmentConfiguration,
  identity: { executionId: string; runId: bigint; runAttempt: number },
) {
  const execution = await tx.execution.findFirst({
    where: {
      id: identity.executionId,
      status: 'RUNNING',
      externalRunId: identity.runId,
      externalRunAttempt: identity.runAttempt,
      cancellationRequest: { is: null },
      callbackClaim: { usedAt: null, expiresAt: { gt: new Date() } },
      capabilityId: {
        in: ['repository.change-pr.v1', 'repository.analyze.v1'],
      },
      attempt: {
        status: 'RUNNING',
        job: { status: 'RUNNING', cancelledAt: null },
      },
    },
    include: {
      attempt: {
        include: {
          job: { include: { invocation: { include: { larkMessage: true } } } },
        },
      },
    },
  });
  if (
    !execution ||
    execution.attempt.job.invocation.repositoryId !== config.repositoryId ||
    execution.attempt.number !== execution.attempt.job.currentAttemptNumber ||
    !executionCapabilitySnapshotSchema.safeParse({
      id: execution.capabilityId,
      policy: execution.capabilityPolicy,
      policyHash: execution.capabilityPolicyHash,
    }).success
  )
    return null;
  const message = execution.attempt.job.invocation.larkMessage;
  if (
    !message ||
    !(await authorizeAttachmentMessage(tx, config, message.id, false))
  )
    return null;
  return {
    execution,
    message,
    actorId: execution.attempt.job.invocation.actorId,
  };
}
export async function createArtifactTransferSession(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  identity: { executionId: string; runId: bigint; runAttempt: number },
  manifestInput: ArtifactManifest,
  slot: number,
) {
  const manifest = artifactManifestSchema.parse(manifestInput);
  // First remote collector supports bounded reports, not arbitrary media output.
  if (
    !['text/plain', 'text/markdown'].includes(manifest.mediaType) ||
    !Number.isInteger(slot) ||
    slot < 1 ||
    slot > 3
  )
    return null;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${config.workspaceId} FOR UPDATE`;
    const active = await authorizedArtifactExecution(tx, config, identity);
    if (
      !active ||
      (await tx.artifactTransferSession.findUnique({
        where: {
          executionId_slot: { executionId: identity.executionId, slot },
        },
      }))
    )
      return null;
    if (
      (await tx.artifactTransferSession.count({
        where: {
          workspaceId: config.workspaceId,
          state: { in: ['PENDING', 'CLAIMED'] },
          expiresAt: { gt: new Date() },
        },
      })) >= 3
    )
      return null;
    const reserved = await tx.artifactTransferSession.aggregate({
      where: {
        workspaceId: config.workspaceId,
        createdAt: { gte: new Date(Date.now() - 86400_000) },
      },
      _count: true,
    });
    if (reserved._count >= 100) return null;
    const accessToken = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    const session = await tx.artifactTransferSession.create({
      data: {
        executionId: identity.executionId,
        attemptId: active.execution.attemptId,
        workspaceId: config.workspaceId,
        actorId: active.actorId,
        messageId: active.message.id,
        slot,
        tokenHash: tokenHash(accessToken),
        manifest,
        expiresAt,
      },
    });
    return { id: session.id, accessToken, expiresAt };
  });
}
export async function claimArtifactTransfer(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  id: string,
  token: string,
) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return prisma.$transaction(async (tx) => {
    const row = await tx.artifactTransferSession.findFirst({
      where: {
        id,
        workspaceId: config.workspaceId,
        tokenHash: tokenHash(token),
        state: 'PENDING',
        expiresAt: { gt: new Date() },
      },
    });
    if (!row) return null;
    const execution = await tx.execution.findUnique({
      where: { id: row.executionId },
      select: { externalRunId: true, externalRunAttempt: true },
    });
    if (!execution?.externalRunId || !execution.externalRunAttempt) return null;
    const active = await authorizedArtifactExecution(tx, config, {
      executionId: row.executionId,
      runId: execution.externalRunId,
      runAttempt: execution.externalRunAttempt,
    });
    if (
      !active ||
      active.execution.attemptId !== row.attemptId ||
      active.actorId !== row.actorId ||
      active.message.id !== row.messageId
    )
      return null;
    const claimed = await tx.artifactTransferSession.updateMany({
      where: { id: row.id, state: 'PENDING', tokenHash: tokenHash(token) },
      data: { state: 'CLAIMED', usedAt: new Date() },
    });
    return claimed.count === 1
      ? { ...row, manifest: artifactManifestSchema.parse(row.manifest) }
      : null;
  });
}

export async function finalizeArtifactTransfer(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  sessionId: string,
  artifactId: string,
) {
  return prisma.$transaction(async (tx) => {
    const session = await tx.artifactTransferSession.findFirst({
      where: {
        id: sessionId,
        workspaceId: config.workspaceId,
        state: 'CLAIMED',
        expiresAt: { gt: new Date() },
      },
    });
    if (!session) return false;
    const attempt = await tx.jobAttempt.findUnique({
      where: { id: session.attemptId },
      select: { jobId: true },
    });
    if (!attempt) return false;
    await tx.$queryRaw`SELECT "id" FROM "Job" WHERE "id" = ${attempt.jobId} FOR UPDATE`;
    const execution = await tx.execution.findUnique({
      where: { id: session.executionId },
      select: { externalRunId: true, externalRunAttempt: true },
    });
    if (!execution?.externalRunId || !execution.externalRunAttempt)
      return false;
    const active = await authorizedArtifactExecution(tx, config, {
      executionId: session.executionId,
      runId: execution.externalRunId,
      runAttempt: execution.externalRunAttempt,
    });
    if (
      !active ||
      active.actorId !== session.actorId ||
      active.execution.attemptId !== session.attemptId ||
      active.message.id !== session.messageId
    )
      return false;
    const artifact = await tx.taskArtifact.updateMany({
      where: {
        id: artifactId,
        workspaceId: config.workspaceId,
        actorId: session.actorId,
        messageId: session.messageId,
        attemptId: session.attemptId,
        jobId: attempt.jobId,
        state: 'STAGING',
        producerKey: `runner-artifact:${session.executionId}:${session.slot}`,
      },
      data: { state: 'READY' },
    });
    if (artifact.count !== 1) return false;
    const finished = await tx.artifactTransferSession.updateMany({
      where: {
        id: session.id,
        workspaceId: config.workspaceId,
        state: 'CLAIMED',
        expiresAt: { gt: new Date() },
      },
      data: { state: 'COMPLETED' },
    });
    if (finished.count !== 1) throw new Error('Artifact transfer claim lost');
    return true;
  });
}

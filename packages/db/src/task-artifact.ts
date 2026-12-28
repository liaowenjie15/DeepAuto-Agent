import {
  type ArtifactManifest,
  artifactManifestSchema,
  repositoryAnalysisResultSchema,
} from '@deepauto/contracts';
import type { PrismaClient } from './generated/prisma/client';
import {
  type AttachmentConfiguration,
  authorizeAttachmentMessage,
} from './lark-attachment';
import {
  analysisAAD,
  renderRepositoryAnalysis,
} from './lark-repository-analysis';

export async function registerTaskArtifact(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  input: {
    id: string;
    messageId: string;
    objectKey: string;
    manifest: ArtifactManifest;
    producerKey: string;
    sourceAnalysisId?: string;
    jobId?: string;
    attemptId?: string;
    staging?: boolean;
  },
) {
  const manifest = artifactManifestSchema.parse(input.manifest);
  if (
    !/^[a-f0-9-]{36}$/.test(input.objectKey) ||
    !/^[\p{L}\p{N}_. -]+$/u.test(manifest.name)
  )
    return null;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${config.workspaceId} FOR UPDATE`;
    const message = await authorizeAttachmentMessage(
      tx,
      config,
      input.messageId,
      false,
    );
    if (!message || message.contextSource === 'FEEDBACK') return null;
    const existing = await tx.taskArtifact.findUnique({
      where: { producerKey: input.producerKey },
    });
    if (existing) {
      const source = await tx.larkMessage.findFirst({
        where: {
          id: existing.messageId,
          appId: config.appId,
          tenantKey: config.tenantKey,
          senderOpenId: message.senderOpenId,
          chatId: message.chatId,
          invocation: {
            workspaceId: config.workspaceId,
            actorId: message.invocation.actorId,
            conversationKey: message.invocation.conversationKey,
          },
        },
        select: { id: true },
      });
      return source &&
        existing.workspaceId === config.workspaceId &&
        existing.actorId === message.invocation.actorId &&
        existing.repositoryId === config.repositoryId &&
        existing.state === 'READY' &&
        !existing.deletedAt &&
        existing.expiresAt > new Date()
        ? { artifact: existing, created: false }
        : null;
    }
    if (input.jobId) {
      await tx.$queryRaw`SELECT "id" FROM "Job" WHERE "id" = ${input.jobId} FOR UPDATE`;
      const attempt =
        input.attemptId &&
        (await tx.jobAttempt.findFirst({
          where: {
            id: input.attemptId,
            jobId: input.jobId,
            status: 'RUNNING',
            execution: {
              status: 'RUNNING',
              cancellationRequest: { is: null },
              callbackClaim: { usedAt: null, expiresAt: { gt: new Date() } },
            },
            job: {
              status: 'RUNNING',
              cancelledAt: null,
              invocationId: message.invocationId,
              invocation: {
                workspaceId: config.workspaceId,
                actorId: message.invocation.actorId,
              },
            },
          },
        }));
      if (!attempt) return null;
      const job = await tx.job.findUnique({
        where: { id: input.jobId },
        select: { currentAttemptNumber: true },
      });
      if (job?.currentAttemptNumber !== attempt.number) return null;
    }
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const daily = await tx.taskArtifact.aggregate({
      where: { workspaceId: config.workspaceId, createdAt: { gte: day } },
      _sum: { size: true },
      _count: true,
    });
    const stored = await tx.taskArtifact.aggregate({
      where: { workspaceId: config.workspaceId, deletedAt: null },
      _sum: { size: true },
    });
    const inbound = await tx.inboundAttachment.findMany({
      where: {
        workspaceId: config.workspaceId,
        deletedAt: null,
        state: { in: ['READY', 'DOWNLOADING', 'UNKNOWN'] },
      },
      select: { size: true, kind: true },
    });
    if (
      daily._count >= 100 ||
      (daily._sum.size ?? 0) + manifest.size > 200 * 1024 * 1024 ||
      (stored._sum.size ?? 0) +
        inbound.reduce(
          (sum, item) =>
            sum +
            (item.size ??
              (item.kind === 'image' ? 10 * 1024 * 1024 : 1024 * 1024)),
          0,
        ) +
        manifest.size >
        1024 * 1024 * 1024
    )
      return null;
    const artifact = await tx.taskArtifact.create({
      data: {
        id: input.id,
        messageId: message.id,
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        repositoryId: config.repositoryId,
        name: manifest.name,
        mediaType: manifest.mediaType,
        size: manifest.size,
        sha256: manifest.sha256,
        state: input.staging ? 'STAGING' : 'READY',
        objectKey: input.objectKey,
        producerKey: input.producerKey,
        sourceAnalysisId: input.sourceAnalysisId,
        jobId: input.jobId,
        attemptId: input.attemptId,
        expiresAt: new Date(Date.now() + 30 * 86400_000),
      },
    });
    await tx.auditEvent.create({
      data: {
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        action: 'lark.artifact_registered',
        metadata: { mediaType: manifest.mediaType, size: manifest.size },
      },
    });
    return { artifact, created: true };
  });
}
export async function getAnalysisForArtifact(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  messageId: string,
  publicId: string,
) {
  return prisma.$transaction(async (tx) => {
    const message = await authorizeAttachmentMessage(tx, config, messageId);
    if (!message) return null;
    const analysis = await tx.repositoryAnalysis.findFirst({
      where: {
        publicId,
        feedbackAuthorizationId: null,
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        appId: config.appId,
        tenantKey: config.tenantKey,
        senderOpenId: message.senderOpenId,
        conversationKey: message.invocation.conversationKey,
        repositoryId: config.repositoryId,
        resultStatus: { in: ['completed', 'incomplete'] },
        reportEncrypted: { not: null },
      },
    });
    if (!analysis?.reportEncrypted) return null;
    const report = repositoryAnalysisResultSchema.parse(
      JSON.parse(
        config.cipher.decrypt(
          analysis.reportEncrypted,
          analysisAAD(analysis, 'report'),
        ),
      ),
    );
    return {
      id: analysis.id,
      report,
      text: renderRepositoryAnalysis(report, analysis.publicId),
    };
  });
}
export async function queueArtifactDelivery(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  messageId: string,
  publicId: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${config.workspaceId} FOR UPDATE`;
    const message = await authorizeAttachmentMessage(tx, config, messageId);
    if (!message) return null;
    const artifact = await tx.taskArtifact.findFirst({
      where: {
        publicId,
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        repositoryId: config.repositoryId,
        state: 'READY',
        deletedAt: null,
        expiresAt: { gt: new Date() },
        message: {
          appId: config.appId,
          tenantKey: config.tenantKey,
          senderOpenId: message.senderOpenId,
          chatId: message.chatId,
          invocation: {
            workspaceId: config.workspaceId,
            conversationKey: message.invocation.conversationKey,
          },
        },
      },
    });
    if (!artifact) return null;
    const previous = await tx.artifactDelivery.findUnique({
      where: { messageId },
    });
    if (previous) return previous.artifactId === artifact.id ? artifact : null;
    // Explicit retrieval is bounded. UNKNOWN prior delivery for this artifact is
    // never bypassed by sending the same public command as a new invocation.
    const unknown = await tx.artifactDelivery.findFirst({
      where: {
        artifactId: artifact.id,
        workspaceId: config.workspaceId,
        OR: [
          { uploadState: { in: ['PENDING', 'UNKNOWN', 'CLAIMED'] } },
          { sendState: { in: ['PENDING', 'UNKNOWN', 'CLAIMED'] } },
        ],
      },
    });
    if (unknown) return null;
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    if (
      (await tx.artifactDelivery.count({
        where: {
          workspaceId: config.workspaceId,
          actorId: message.invocation.actorId,
          createdAt: { gte: day },
        },
      })) >= 30
    )
      return null;
    const uploaded = await tx.artifactDelivery.findFirst({
      where: {
        artifactId: artifact.id,
        workspaceId: config.workspaceId,
        uploadState: 'SENT',
        providerKeyEncrypted: { not: null },
      },
      orderBy: { createdAt: 'desc' },
    });
    const delivery = await tx.artifactDelivery.create({
      data: {
        messageId,
        artifactId: artifact.id,
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        uploadState: uploaded ? 'SENT' : 'PENDING',
      },
    });
    if (uploaded?.providerKeyEncrypted)
      await tx.artifactDelivery.update({
        where: { id: delivery.id },
        data: {
          providerKeyEncrypted: config.cipher.encrypt(
            config.cipher.decrypt(
              uploaded.providerKeyEncrypted,
              `artifact-provider-key.v1:${config.workspaceId}:${uploaded.id}`,
            ),
            `artifact-provider-key.v1:${config.workspaceId}:${delivery.id}`,
          ),
        },
      });
    return artifact;
  });
}
export async function claimArtifactDelivery(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
) {
  return prisma.$transaction(async (tx) => {
    if (!config.enabled) return null;
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${config.workspaceId} FOR UPDATE`;
    const rows = await tx.artifactDelivery.findMany({
      where: {
        workspaceId: config.workspaceId,
        message: { appId: config.appId, tenantKey: config.tenantKey },
        OR: [
          { uploadState: 'PENDING' },
          { uploadState: 'SENT', sendState: 'PENDING' },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: 5,
      include: {
        artifact: { include: { message: { include: { invocation: true } } } },
      },
    });
    for (const row of rows) {
      const other = await tx.artifactDelivery.findFirst({
        where: {
          artifactId: row.artifactId,
          workspaceId: config.workspaceId,
          id: { not: row.id },
          OR: [
            { uploadState: { in: ['CLAIMED', 'UNKNOWN'] } },
            { sendState: { in: ['CLAIMED', 'UNKNOWN'] } },
          ],
        },
        select: { id: true },
      });
      if (other) {
        await tx.artifactDelivery.updateMany({
          where: { id: row.id, sendState: 'PENDING' },
          data: {
            sendState: 'SKIPPED',
            uploadState:
              row.uploadState === 'PENDING' ? 'SKIPPED' : row.uploadState,
          },
        });
        continue;
      }
      const message = await authorizeAttachmentMessage(
        tx,
        config,
        row.messageId,
        false,
      );
      const source = row.artifact.message;
      if (
        !message ||
        row.artifact.state !== 'READY' ||
        row.artifact.expiresAt <= new Date() ||
        row.artifact.deletedAt ||
        row.actorId !== message.invocation.actorId ||
        source.appId !== config.appId ||
        source.tenantKey !== config.tenantKey ||
        source.senderOpenId !== message.senderOpenId ||
        source.chatId !== message.chatId ||
        source.invocation.conversationKey !== message.invocation.conversationKey
      ) {
        await tx.artifactDelivery.updateMany({
          where: {
            id: row.id,
            uploadState: row.uploadState,
            sendState: row.sendState,
          },
          data: {
            uploadState:
              row.uploadState === 'PENDING' ? 'SKIPPED' : row.uploadState,
            sendState: 'SKIPPED',
          },
        });
        continue;
      }
      const phase = row.uploadState === 'PENDING' ? 'upload' : 'send';
      const claimed = await tx.artifactDelivery.updateMany({
        where: {
          id: row.id,
          uploadState: row.uploadState,
          sendState: row.sendState,
        },
        data:
          phase === 'upload'
            ? { uploadState: 'CLAIMED', uploadClaimedAt: new Date() }
            : { sendState: 'CLAIMED', sendClaimedAt: new Date() },
      });
      if (claimed.count !== 1) continue;
      return {
        ...row,
        phase,
        anchor: {
          appId: source.appId,
          tenantKey: source.tenantKey,
          chatId: source.chatId,
          messageId: source.messageId,
        },
      };
    }
    return null;
  });
}
export async function finishArtifactUpload(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  id: string,
  key?: string,
) {
  await prisma.artifactDelivery.updateMany({
    where: {
      id,
      workspaceId: config.workspaceId,
      uploadState: 'CLAIMED',
      message: { appId: config.appId, tenantKey: config.tenantKey },
    },
    data: key
      ? {
          uploadState: 'SENT',
          providerKeyEncrypted: config.cipher.encrypt(
            key,
            `artifact-provider-key.v1:${config.workspaceId}:${id}`,
          ),
        }
      : { uploadState: 'UNKNOWN' },
  });
}
export async function finishArtifactSend(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  id: string,
  providerMessageId?: string,
) {
  await prisma.artifactDelivery.updateMany({
    where: {
      id,
      workspaceId: config.workspaceId,
      sendState: 'CLAIMED',
      message: { appId: config.appId, tenantKey: config.tenantKey },
    },
    data: {
      sendState: providerMessageId ? 'SENT' : 'UNKNOWN',
      providerMessageId,
    },
  });
}

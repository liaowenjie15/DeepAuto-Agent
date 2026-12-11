import type { PrivateArtifactStorage } from './artifact-storage';
import type { PrismaClient } from './generated/prisma/client';
import type { AttachmentConfiguration } from './lark-attachment';

// Authorized policy management uses a server-authenticated active ADMIN, never
// a model/caller text identity. Holding applies to the entire workspace.
export async function setAttachmentRetentionHold(
  prisma: PrismaClient,
  workspaceId: string,
  authenticatedActorId: string,
  hold: boolean,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
    if (
      !(await tx.workspaceMember.findFirst({
        where: {
          id: authenticatedActorId,
          workspaceId,
          active: true,
          role: 'ADMIN',
        },
        select: { id: true },
      }))
    )
      return false;
    await tx.attachmentRetentionPolicy.upsert({
      where: { workspaceId },
      create: { workspaceId, hold },
      update: { hold, version: { increment: 1 } },
    });
    await tx.auditEvent.create({
      data: {
        workspaceId,
        actorId: authenticatedActorId,
        action: hold
          ? 'attachment.retention_held'
          : 'attachment.retention_released',
        metadata: { scope: 'workspace' },
      },
    });
    return true;
  });
}
export async function sweepExpiredAttachmentObjects(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  storage: PrivateArtifactStorage,
) {
  return prisma.$transaction(
    async (tx) => {
      // Hold writers, claims and deletion share this lock. Only encrypted object
      // bodies expire here, never Invocation/idempotency/audit/provider claims.
      await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${config.workspaceId} FOR UPDATE`;
      const policy = await tx.attachmentRetentionPolicy.findUnique({
        where: { workspaceId: config.workspaceId },
      });
      if (!policy || policy.hold) return;
      const now = new Date();
      const safeMessage = {
        appId: config.appId,
        tenantKey: config.tenantKey,
        processingState: { in: ['COMPLETED' as const, 'FAILED' as const] },
        finalReply: { in: ['SENT' as const, 'SKIPPED' as const] },
        attachmentTurn: { isNot: { state: { in: ['CLAIMED', 'UNKNOWN'] } } },
        invocation: {
          workspaceId: config.workspaceId,
          OR: [
            { job: { is: null } },
            {
              job: {
                status: {
                  in: [
                    'COMPLETED' as const,
                    'FAILED' as const,
                    'CANCELLED' as const,
                  ],
                },
                attempts: { none: { status: 'RUNNING' as const } },
              },
            },
          ],
        },
      };
      const inbound = await tx.inboundAttachment.findMany({
        where: {
          workspaceId: config.workspaceId,
          held: false,
          expiresAt: { lte: now },
          deletedAt: null,
          state: 'READY',
          message: safeMessage,
        },
        take: 5,
        orderBy: { expiresAt: 'asc' },
      });
      for (const row of inbound) {
        const inUse = await tx.attachmentTurn.findFirst({
          where: {
            sourceMessageId: row.messageId,
            OR: [
              { state: { in: ['CLAIMED', 'UNKNOWN'] } },
              {
                message: {
                  invocation: {
                    job: { status: { in: ['QUEUED', 'RUNNING'] } },
                  },
                },
              },
            ],
          },
          select: { id: true },
        });
        if (inUse || !row.objectKey) continue;
        await storage.remove(row.objectKey);
        await tx.inboundAttachment.update({
          where: { id: row.id },
          data: { state: 'EXPIRED', deletedAt: now },
        });
        await tx.auditEvent.create({
          data: {
            workspaceId: config.workspaceId,
            action: 'attachment.object_expired',
            metadata: { kind: 'inbound' },
          },
        });
      }
      const artifacts = await tx.taskArtifact.findMany({
        where: {
          workspaceId: config.workspaceId,
          held: false,
          expiresAt: { lte: now },
          deletedAt: null,
          state: 'READY',
          message: safeMessage,
          deliveries: {
            none: {
              OR: [
                { uploadState: { in: ['PENDING', 'CLAIMED', 'UNKNOWN'] } },
                { sendState: { in: ['PENDING', 'CLAIMED', 'UNKNOWN'] } },
              ],
            },
          },
        },
        take: 5,
        orderBy: { expiresAt: 'asc' },
      });
      for (const row of artifacts) {
        await storage.remove(row.objectKey);
        await tx.taskArtifact.update({
          where: { id: row.id },
          data: { state: 'EXPIRED', deletedAt: now },
        });
        await tx.auditEvent.create({
          data: {
            workspaceId: config.workspaceId,
            action: 'attachment.object_expired',
            metadata: { kind: 'artifact' },
          },
        });
      }
    },
    { timeout: 15_000 },
  );
}
export async function markStaleAttachmentWorkUnknown(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
) {
  const before = new Date(Date.now() - 10 * 60_000);
  await prisma.taskArtifact.updateMany({
    where: {
      workspaceId: config.workspaceId,
      message: { appId: config.appId, tenantKey: config.tenantKey },
      state: 'STAGING',
      createdAt: { lt: before },
    },
    data: { state: 'UNKNOWN', held: true },
  });
  await prisma.artifactTransferSession.updateMany({
    where: {
      workspaceId: config.workspaceId,
      state: 'CLAIMED',
      usedAt: { lt: before },
    },
    data: { state: 'UNKNOWN' },
  });
  await prisma.inboundAttachment.updateMany({
    where: {
      workspaceId: config.workspaceId,
      message: { appId: config.appId, tenantKey: config.tenantKey },
      state: 'DOWNLOADING',
      claimedAt: { lt: before },
    },
    data: { state: 'UNKNOWN', claimGeneration: { increment: 1 }, held: true },
  });
  await prisma.attachmentTurn.updateMany({
    where: {
      state: 'CLAIMED',
      claimedAt: { lt: before },
      message: {
        appId: config.appId,
        tenantKey: config.tenantKey,
        invocation: { workspaceId: config.workspaceId },
      },
    },
    data: { state: 'UNKNOWN', finishedAt: new Date() },
  });
  await prisma.larkMessage.updateMany({
    where: {
      appId: config.appId,
      tenantKey: config.tenantKey,
      kind: { in: ['ATTACHMENT', 'ARTIFACT_CONTROL'] },
      processingState: 'CLAIMED',
      processingStartedAt: { lt: before },
      invocation: { workspaceId: config.workspaceId, job: { is: null } },
    },
    data: { processingState: 'UNKNOWN', processingFinishedAt: new Date() },
  });
  await prisma.larkMessage.updateMany({
    where: {
      appId: config.appId,
      tenantKey: config.tenantKey,
      kind: { in: ['ATTACHMENT', 'ARTIFACT_CONTROL'] },
      finalReply: 'CLAIMED',
      finalReplyAt: { lt: before },
      invocation: { workspaceId: config.workspaceId },
    },
    data: { finalReply: 'UNKNOWN' },
  });
  await prisma.artifactDelivery.updateMany({
    where: {
      workspaceId: config.workspaceId,
      message: { appId: config.appId, tenantKey: config.tenantKey },
      uploadState: 'CLAIMED',
      uploadClaimedAt: { lt: before },
    },
    data: { uploadState: 'UNKNOWN' },
  });
  await prisma.artifactDelivery.updateMany({
    where: {
      workspaceId: config.workspaceId,
      message: { appId: config.appId, tenantKey: config.tenantKey },
      sendState: 'CLAIMED',
      sendClaimedAt: { lt: before },
    },
    data: { sendState: 'UNKNOWN' },
  });
}

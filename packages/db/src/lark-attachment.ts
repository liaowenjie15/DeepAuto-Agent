import { randomUUID } from 'node:crypto';
import {
  type InboundAttachmentReference,
  inboundAttachmentReferenceSchema,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { authorizeLarkFeedback } from './lark-feedback';
import type { LarkTokenCipher } from './lark-token-cipher';

export type AttachmentConfiguration = {
  enabled: boolean;
  workspaceId: string;
  appId: string;
  tenantKey: string;
  repositoryId: string;
  allowedGroupChatIds: readonly string[];
  cipher: LarkTokenCipher;
};

export function inboundAttachmentData(
  owner: Pick<
    AttachmentConfiguration,
    'workspaceId' | 'appId' | 'tenantKey' | 'cipher'
  > & { actorId: string; messageId: string },
  references: readonly InboundAttachmentReference[],
) {
  const { workspaceId, actorId, appId, tenantKey, messageId, cipher } = owner;
  return references.map((reference, index) => ({
    workspaceId,
    actorId,
    index,
    kind: reference.kind,
    referenceEncrypted: cipher.encrypt(
      JSON.stringify(inboundAttachmentReferenceSchema.parse(reference)),
      JSON.stringify([
        'attachment-reference.v1',
        workspaceId,
        actorId,
        appId,
        tenantKey,
        messageId,
        index,
      ]),
    ),
    expiresAt: new Date(Date.now() + 7 * 86400_000),
  }));
}

export async function registerFeedbackAttachments(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  id: string,
  references: readonly InboundAttachmentReference[],
) {
  if (
    !references.length ||
    references.length > 3 ||
    new Set(references.map((row) => row.resourceKey)).size !== references.length
  )
    return false;
  return prisma.$transaction(async (tx) => {
    const message = await authorizeAttachmentMessage(tx, config, id);
    if (
      !message ||
      message.kind !== 'FEEDBACK' ||
      message.contextSource !== 'FEEDBACK'
    )
      return false;
    const rows = inboundAttachmentData(
      {
        ...config,
        actorId: message.invocation.actorId,
        messageId: message.messageId,
      },
      references,
    );
    const created = await tx.inboundAttachment.createMany({
      data: rows.map((row) => ({ ...row, messageId: id })),
    });
    return created.count === rows.length;
  });
}
export function attachmentObjectContext(
  row: { workspaceId: string; actorId: string; id: string },
  kind: 'inbound' | 'artifact',
) {
  return JSON.stringify([
    'attachment-storage.v1',
    kind,
    row.workspaceId,
    row.actorId,
    row.id,
  ]);
}
export async function authorizeAttachmentMessage(
  tx: Prisma.TransactionClient,
  config: AttachmentConfiguration,
  messageId: string,
  claimed = true,
) {
  if (!config.enabled) return null;
  const message = await tx.larkMessage.findFirst({
    where: {
      id: messageId,
      appId: config.appId,
      tenantKey: config.tenantKey,
      ...(claimed ? { processingState: 'CLAIMED' as const } : {}),
      invocation: {
        workspaceId: config.workspaceId,
        source: 'FEISHU',
        OR: [{ repositoryId: null }, { repositoryId: config.repositoryId }],
      },
    },
    include: { invocation: true },
  });
  if (
    !message ||
    message.cancelledAt ||
    (message.contextSource === 'FEEDBACK' &&
      !(await authorizeLarkFeedback(tx, config, messageId, 'investigate'))) ||
    (message.chatType === 'GROUP' &&
      !config.allowedGroupChatIds.includes(message.chatId))
  )
    return null;
  if (
    !(await tx.workspaceMember.findFirst({
      where: {
        id: message.invocation.actorId,
        workspaceId: config.workspaceId,
        active: true,
        larkOpenId: message.senderOpenId,
      },
      select: { id: true },
    })) ||
    !(await tx.workspaceRepository.findFirst({
      where: {
        workspaceId: config.workspaceId,
        providerRepositoryId: config.repositoryId,
        enabled: true,
      },
      select: { id: true },
    }))
  )
    return null;
  return message;
}
export async function claimNextAttachmentMessage(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
) {
  return prisma.$transaction(async (tx) => {
    if (!config.enabled) return null;
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT m."id" FROM "LarkMessage" m JOIN "Invocation" i ON i."id" = m."invocationId"
      WHERE m."appId" = ${config.appId} AND m."tenantKey" = ${config.tenantKey} AND i."workspaceId" = ${config.workspaceId}
        AND m."kind" IN ('ATTACHMENT'::"LarkMessageKind", 'ARTIFACT_CONTROL'::"LarkMessageKind")
        AND m."processingState" = 'QUEUED'::"LarkProcessingState"
        AND (m."kind" = 'ARTIFACT_CONTROL'::"LarkMessageKind" OR NOT EXISTS (
          SELECT 1 FROM "LarkMessage" p JOIN "Invocation" pi ON pi."id" = p."invocationId"
          WHERE pi."workspaceId" = i."workspaceId" AND pi."conversationKey" = i."conversationKey"
            AND p."appId" = m."appId" AND p."tenantKey" = m."tenantKey"
            AND (p."kind" IN ('CHAT','CONVERSATION','PLAN_EXECUTION','REPOSITORY_ANALYSIS','ATTACHMENT','FEEDBACK')
              OR (p."kind"='GITHUB_AUTOMATION' AND p."processingState"='WAITING_PR'
                AND EXISTS (SELECT 1 FROM "GitHubAutomationRequest" r JOIN "Job" j ON j."invocationId"=r."invocationId"
                  WHERE r."larkMessageId"=p.id AND r."invocationId"=p."invocationId" AND r."developmentBaseSha" IS NOT NULL)))
            AND p."processingState" IN ('QUEUED'::"LarkProcessingState",'CLAIMED'::"LarkProcessingState",'WAITING_PR'::"LarkProcessingState",'WAITING_ANALYSIS'::"LarkProcessingState")
            AND (p."createdAt" < m."createdAt" OR (p."createdAt" = m."createdAt" AND p."id" < m."id"))))
      ORDER BY m."createdAt", m."id" FOR UPDATE OF m SKIP LOCKED LIMIT 1`;
    if (!rows[0]) return null;
    const claimed = await tx.larkMessage.updateMany({
      where: { id: rows[0].id, processingState: 'QUEUED' },
      data: { processingState: 'CLAIMED', processingStartedAt: new Date() },
    });
    if (claimed.count !== 1) return null;
    const message = await authorizeAttachmentMessage(tx, config, rows[0].id);
    if (!message) {
      await tx.larkMessage.update({
        where: { id: rows[0].id },
        data: {
          processingState: 'FAILED',
          finalReply: 'SKIPPED',
          acknowledgement: 'SKIPPED',
          processingFinishedAt: new Date(),
        },
      });
      return null;
    }
    await tx.invocation.update({
      where: { id: message.invocationId },
      data: { repositoryId: config.repositoryId },
    });
    return message;
  });
}
export async function claimInboundAttachment(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  messageId: string,
  attachmentId: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${config.workspaceId} FOR UPDATE`;
    const message = await authorizeAttachmentMessage(
      tx,
      config,
      messageId,
      false,
    );
    if (!message) return null;
    const row = await tx.inboundAttachment.findFirst({
      where: {
        id: attachmentId,
        messageId,
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        state: 'PENDING',
        expiresAt: { gt: new Date() },
      },
    });
    if (!row) return null;
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const recent = await tx.inboundAttachment.findMany({
      where: { workspaceId: config.workspaceId, claimedAt: { gte: day } },
      select: { actorId: true, kind: true },
    });
    const charge = (item: { kind: string }) =>
      item.kind === 'image' ? 10 * 1024 * 1024 : 1024 * 1024;
    const retained = await tx.inboundAttachment.findMany({
      where: {
        workspaceId: config.workspaceId,
        deletedAt: null,
        state: { in: ['DOWNLOADING', 'READY', 'UNKNOWN'] },
      },
      select: { size: true, kind: true },
    });
    const artifacts = await tx.taskArtifact.aggregate({
      where: { workspaceId: config.workspaceId, deletedAt: null },
      _sum: { size: true },
    });
    const active = await tx.inboundAttachment.count({
      where: { workspaceId: config.workspaceId, state: 'DOWNLOADING' },
    });
    if (
      active >= 3 ||
      recent.length >= 300 ||
      recent.reduce((sum, item) => sum + charge(item), charge(row)) >
        500 * 1024 * 1024 ||
      recent
        .filter((item) => item.actorId === row.actorId)
        .reduce((sum, item) => sum + charge(item), charge(row)) >
        100 * 1024 * 1024 ||
      retained.reduce(
        (sum, item) => sum + (item.size ?? charge(item)),
        charge(row),
      ) +
        (artifacts._sum.size ?? 0) >
        1024 * 1024 * 1024
    )
      return null;
    const objectKey = randomUUID();
    const claimed = await tx.inboundAttachment.updateMany({
      where: { id: row.id, state: 'PENDING' },
      data: {
        objectKey,
        state: 'DOWNLOADING',
        claimedAt: new Date(),
        claimGeneration: { increment: 1 },
      },
    });
    if (claimed.count !== 1) return null;
    const reference: InboundAttachmentReference =
      inboundAttachmentReferenceSchema.parse(
        JSON.parse(
          config.cipher.decrypt(
            row.referenceEncrypted,
            JSON.stringify([
              'attachment-reference.v1',
              row.workspaceId,
              row.actorId,
              message.appId,
              message.tenantKey,
              message.messageId,
              row.index,
            ]),
          ),
        ),
      );
    return {
      ...row,
      objectKey,
      generation: row.claimGeneration + 1,
      reference,
      anchor: {
        appId: message.appId,
        tenantKey: message.tenantKey,
        chatId: message.chatId,
        messageId: message.messageId,
      },
    };
  });
}
export async function completeInboundAttachment(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  input: {
    id: string;
    generation: number;
    messageId: string;
    mediaType?: string;
    object?: { objectKey: string; size: number; sha256: string };
    failed?: boolean;
  },
) {
  return prisma.$transaction(async (tx) => {
    const authorized = await authorizeAttachmentMessage(
      tx,
      config,
      input.messageId,
      false,
    );
    if (!authorized) return false;
    const updated = await tx.inboundAttachment.updateMany({
      where: {
        id: input.id,
        workspaceId: config.workspaceId,
        actorId: authorized.invocation.actorId,
        messageId: input.messageId,
        state: 'DOWNLOADING',
        claimGeneration: input.generation,
        expiresAt: { gt: new Date() },
      },
      data: input.failed
        ? { state: 'REJECTED' }
        : { state: 'READY', detectedType: input.mediaType, ...input.object },
    });
    return updated.count === 1;
  });
}
export async function resolveAttachmentInput(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  messageId: string,
  publicId?: string,
) {
  return prisma.$transaction(async (tx) => {
    const message = await authorizeAttachmentMessage(tx, config, messageId);
    if (!message) return null;
    let source = message;
    let selectedAttachmentId: string | undefined;
    if (publicId) {
      if (message.contextSource === 'FEEDBACK') return null;
      const attachment = await tx.inboundAttachment.findFirst({
        where: {
          publicId,
          workspaceId: config.workspaceId,
          actorId: message.invocation.actorId,
          expiresAt: { gt: new Date() },
          deletedAt: null,
          message: {
            contextSource: { not: 'FEEDBACK' },
            appId: config.appId,
            tenantKey: config.tenantKey,
            senderOpenId: message.senderOpenId,
            chatId: message.chatId,
            invocation: {
              conversationKey: message.invocation.conversationKey,
              workspaceId: config.workspaceId,
            },
          },
        },
        include: { message: { include: { invocation: true } } },
      });
      if (!attachment) return null;
      source = attachment.message;
      selectedAttachmentId = attachment.id;
    }
    const attachments = await tx.inboundAttachment.findMany({
      where: {
        ...(selectedAttachmentId ? { id: selectedAttachmentId } : {}),
        messageId: source.id,
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        deletedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { index: 'asc' },
    });
    return attachments.length && attachments.length <= 3
      ? { message, source, attachments }
      : null;
  });
}
export async function reserveAttachmentTurn(
  prisma: PrismaClient,
  config: AttachmentConfiguration,
  messageId: string,
  sourceMessageId: string,
  attachmentIds: readonly string[],
) {
  if (
    !attachmentIds.length ||
    attachmentIds.length > 3 ||
    new Set(attachmentIds).size !== attachmentIds.length
  )
    return false;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${config.workspaceId} FOR UPDATE`;
    const message = await authorizeAttachmentMessage(tx, config, messageId);
    if (
      !message ||
      (await tx.attachmentTurn.findUnique({ where: { messageId } }))
    )
      return false;
    const source = await tx.larkMessage.findFirst({
      where: {
        id: sourceMessageId,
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
    });
    if (
      !source ||
      (source.id !== message.id &&
        (message.contextSource === 'FEEDBACK' ||
          source.contextSource === 'FEEDBACK'))
    )
      return false;
    const selected = await tx.inboundAttachment.findMany({
      where: {
        id: { in: [...attachmentIds] },
        messageId: source.id,
        workspaceId: config.workspaceId,
        actorId: message.invocation.actorId,
        state: 'READY',
        deletedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    if (selected.length !== attachmentIds.length) return false;
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const count = await tx.attachmentTurn.count({
      where: {
        claimedAt: { gte: day },
        message: {
          appId: config.appId,
          tenantKey: config.tenantKey,
          invocation: { workspaceId: config.workspaceId },
        },
      },
    });
    if (count >= 60) return false;
    await tx.attachmentTurn.create({
      data: { messageId, sourceMessageId, attachmentIds: [...attachmentIds] },
    });
    return true;
  });
}

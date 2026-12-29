import { officeReadSource } from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';

export type OfficeScope = {
  appId: string;
  tenantKey: string;
  workspaceId: string;
  allowedGroupChatIds?: readonly string[];
};

export async function queueOfficeTerminal(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  messageId: string,
  reason: string,
) {
  await tx.larkNotification.create({
    data: { messageId, workspaceId, kind: 'OFFICE_TERMINAL', version: reason },
  });
}

// 尚未建立运行记录时也可能超时。只处理本次事务刚关闭的消息，不能扫描历史失败补发。
export async function recordOfficeAdmissionStops(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  messages: {
    id: string;
    invocationId: string;
    invocation: { actorId: string };
  }[],
  reason: 'OAUTH_EXPIRED' | 'HANDOFF_UNKNOWN',
) {
  if (!messages.length) return;
  await tx.larkNotification.createMany({
    data: messages.map(({ id }) => ({
      messageId: id,
      workspaceId,
      kind: 'OFFICE_TERMINAL',
      version: reason,
    })),
  });
  await tx.auditEvent.createMany({
    data: messages.map(({ invocationId, invocation }) => ({
      workspaceId,
      actorId: invocation.actorId,
      action: 'lark.office.stopped',
      metadata: { invocationId, reason },
    })),
  });
}

// 固定通知独立领取。先锁原消息，再看其他投递，避免两个进程同时刷新同一卡片。
export async function claimOfficeNotice(db: PrismaClient, scope: OfficeScope) {
  return db.$transaction(async (tx) => {
    const [target] = await tx.$queryRaw<{ id: string; noticeId: string }[]>`
    SELECT m.id,n.id AS "noticeId" FROM "LarkMessage" m
    JOIN "Invocation" i ON i.id=m."invocationId"
    JOIN "LarkNotification" n ON n."messageId"=m.id
    WHERE m."appId"=${scope.appId} AND m."tenantKey"=${scope.tenantKey}
      AND i."workspaceId"=${scope.workspaceId} AND i."source"='FEISHU' AND i."anchor"='MESSAGE'
      AND m."contextSource"=${officeReadSource} AND n."workspaceId"=i."workspaceId"
      AND n."kind" IN ('OFFICE_CARD','OFFICE_PROGRESS','OFFICE_TERMINAL','OFFICE_REAUTHORIZE','OFFICE_RECEIPT')
      AND n.state='PENDING' AND NOT EXISTS (
        SELECT 1 FROM "LarkNotification" active WHERE active."messageId"=m.id
        AND active.kind IN ('OFFICE_CARD','OFFICE_PROGRESS','OFFICE_TERMINAL','OFFICE_REAUTHORIZE','OFFICE_RECEIPT') AND active.state='CLAIMED')
    ORDER BY CASE WHEN n.kind='OFFICE_PROGRESS' THEN 1 ELSE 0 END,n."createdAt",n.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED`;
    if (!target) return null;
    const notice = await tx.larkNotification.findFirst({
      where: {
        id: target.noticeId,
        messageId: target.id,
        workspaceId: scope.workspaceId,
        state: 'PENDING',
        kind: {
          in: [
            'OFFICE_CARD',
            'OFFICE_PROGRESS',
            'OFFICE_TERMINAL',
            'OFFICE_REAUTHORIZE',
            'OFFICE_RECEIPT',
          ],
        },
      },
      select: {
        id: true,
        kind: true,
        version: true,
        message: {
          select: {
            id: true,
            appId: true,
            tenantKey: true,
            chatType: true,
            chatId: true,
            messageId: true,
            senderOpenId: true,
            publicTaskId: true,
            officeRun: {
              select: {
                phase: true,
                leaseUntil: true,
                deadlineAt: true,
                generation: true,
                createdAt: true,
                coverage: true,
              },
            },
            invocationId: true,
            processingState: true,
            finalReply: true,
            cancelledAt: true,
            officeGrant: true,
            invocation: {
              select: {
                actorId: true,
                conversationKey: true,
                sourceEventId: true,
              },
            },
            notifications: {
              where: {
                kind: 'OFFICE_CARD',
                version: '1',
                workspaceId: scope.workspaceId,
              },
              select: { state: true, providerMessageId: true },
            },
          },
        },
      },
    });
    if (!notice) return null;
    const m = notice.message;
    const member = await tx.workspaceMember.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        id: m.invocation.actorId,
        active: true,
        larkOpenId: m.senderOpenId,
      },
      select: { id: true },
    });
    const progress =
      notice.kind === 'OFFICE_CARD' || notice.kind === 'OFFICE_PROGRESS';
    const subject = {
      workspaceId: scope.workspaceId,
      actorId: m.invocation.actorId,
      conversationKey: m.invocation.conversationKey,
    };
    const preference =
      progress && m.chatType === 'P2P'
        ? await tx.larkProgressPreference.findUnique({
            where: { workspaceId_actorId_conversationKey: subject },
          })
        : null;
    const card = m.notifications[0];
    // 若上一条进度更新的网络结果未知，不再对该锚点发新版本，避免迟到更新覆盖终态。
    const uncertainPatch =
      card?.state === 'SENT' &&
      (await tx.larkNotification.findFirst({
        where: {
          workspaceId: scope.workspaceId,
          messageId: m.id,
          kind: 'OFFICE_PROGRESS',
          state: 'UNKNOWN',
        },
        select: { id: true },
      }));
    const cardId =
      card?.state === 'SENT' && !uncertainPatch ? card.providerMessageId : null;
    const prefix = ['feishu', m.appId, m.tenantKey, m.chatId, ''].join(':');
    const run = m.officeRun;
    const current =
      run &&
      (notice.kind === 'OFFICE_CARD' ||
        (cardId &&
          (notice.version.startsWith(`${run.generation}-`) ||
            notice.version === `retry-${run.generation - 1}`)));
    const authorized =
      member &&
      m.invocation.sourceEventId ===
        [m.appId, m.tenantKey, m.messageId].join(':') &&
      (m.chatType === 'P2P'
        ? m.invocation.conversationKey === `${prefix}direct`
        : scope.allowedGroupChatIds?.includes(m.chatId) &&
          m.invocation.conversationKey.startsWith(prefix) &&
          m.invocation.conversationKey.length > prefix.length) &&
      (progress
        ? current &&
          preference?.enabled !== false &&
          m.processingState === 'CLAIMED' &&
          !m.cancelledAt &&
          m.finalReply === 'PENDING'
        : notice.kind === 'OFFICE_RECEIPT'
          ? m.chatType === 'GROUP' &&
            m.finalReply === 'SENT' &&
            m.processingState === 'COMPLETED'
          : ['FAILED', 'UNKNOWN', 'COMPLETED'].includes(m.processingState));
    const claimed = await tx.larkNotification.updateMany({
      where: { id: notice.id, state: 'PENDING' },
      data: authorized
        ? { state: 'CLAIMED', claimedAt: new Date() }
        : { state: 'SKIPPED' },
    });
    if (!claimed.count) return null;
    if (!authorized) return 'skipped' as const;
    return {
      id: notice.id,
      version: notice.version,
      kind: notice.kind,
      cardId,
      message: m,
    };
  });
}

export async function finishOfficeNotification(
  db: PrismaClient,
  scope: OfficeScope,
  notice: Exclude<
    Awaited<ReturnType<typeof claimOfficeNotice>>,
    null | 'skipped'
  >,
  outcome: { sent: string } | 'UNKNOWN' | 'SKIPPED',
) {
  const sent = typeof outcome === 'object' ? outcome.sent : null;
  await db.$transaction(async (tx) => {
    const result = await tx.larkNotification.updateMany({
      where: {
        id: notice.id,
        workspaceId: scope.workspaceId,
        state: 'CLAIMED',
        messageId: notice.message.id,
        message: {
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          invocationId: notice.message.invocationId,
          contextSource: officeReadSource,
        },
      },
      data: {
        state: typeof outcome === 'object' ? 'SENT' : outcome,
        providerMessageId: sent,
        sentAt: sent ? new Date() : null,
      },
    });
    if (result.count !== 1) throw new Error('Office notice claim lost');
    await tx.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: notice.message.invocation.actorId,
        action: 'lark.office.notice',
        metadata: {
          invocationId: notice.message.invocationId,
          kind: notice.kind,
          state: typeof outcome === 'object' ? 'SENT' : outcome,
        },
      },
    });
  });
}

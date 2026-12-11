import type { PrismaClient } from './generated/prisma/client';
import type { LarkTaskControlConfiguration } from './lark-task-control';

export async function claimPlanReceipt(
  prisma: PrismaClient,
  config: LarkTaskControlConfiguration,
) {
  return prisma.$transaction(async (tx) => {
    const requests = await tx.taskControlRequest.findMany({
      where: {
        workspaceId: config.workspaceId,
        action: 'execute',
        outcome: 'queued',
        receiptState: 'PENDING',
        resultEncrypted: { not: null },
        message: {
          appId: config.appId,
          tenantKey: config.tenantKey,
          kind: 'PLAN_EXECUTION',
          invocation: { workspaceId: config.workspaceId, source: 'FEISHU' },
        },
      },
      take: 5,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { message: { include: { invocation: true } } },
    });
    for (const request of requests) {
      const message = request.message;
      const member = await tx.workspaceMember.findFirst({
        where: {
          id: message.invocation.actorId,
          workspaceId: config.workspaceId,
          larkOpenId: message.senderOpenId,
          active: true,
        },
        select: { id: true },
      });
      const allowed =
        member &&
        (message.chatType !== 'GROUP' ||
          config.allowedGroupChatIds.includes(message.chatId));
      const updated = await tx.taskControlRequest.updateMany({
        where: {
          id: request.id,
          receiptState: 'PENDING',
          workspaceId: config.workspaceId,
        },
        data: {
          receiptState: allowed ? 'CLAIMED' : 'SKIPPED',
          receiptClaimedAt: new Date(),
        },
      });
      if (!allowed || updated.count !== 1) continue;
      return {
        id: request.id,
        key: `lark-plan-accepted:${message.invocationId}`,
        text: config.cipher.decrypt(
          request.resultEncrypted!,
          `plan-receipt:${config.workspaceId}:${message.invocationId}`,
        ),
        anchor: {
          appId: message.appId,
          tenantKey: message.tenantKey,
          chatId: message.chatId,
          messageId: message.messageId,
        },
      };
    }
    return null;
  });
}

export async function finishPlanReceipt(
  prisma: PrismaClient,
  config: LarkTaskControlConfiguration,
  id: string,
  messageId?: string,
) {
  await prisma.taskControlRequest.updateMany({
    where: {
      id,
      workspaceId: config.workspaceId,
      receiptState: 'CLAIMED',
      message: {
        appId: config.appId,
        tenantKey: config.tenantKey,
        kind: 'PLAN_EXECUTION',
        invocation: { workspaceId: config.workspaceId },
      },
    },
    data: {
      receiptState: messageId ? 'SENT' : 'UNKNOWN',
      receiptMessageId: messageId,
    },
  });
}

export async function markStalePlanReceiptsUnknown(
  prisma: PrismaClient,
  config: LarkTaskControlConfiguration,
  before: Date,
) {
  await prisma.taskControlRequest.updateMany({
    where: {
      workspaceId: config.workspaceId,
      receiptState: 'CLAIMED',
      receiptClaimedAt: { lt: before },
      message: {
        appId: config.appId,
        tenantKey: config.tenantKey,
        kind: 'PLAN_EXECUTION',
        invocation: { workspaceId: config.workspaceId },
      },
    },
    data: { receiptState: 'UNKNOWN' },
  });
}

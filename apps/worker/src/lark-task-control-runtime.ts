import {
  claimLarkDelivery,
  claimNextLarkTaskControl,
  finishLarkDelivery,
  larkTaskControlReplyContext,
  markStaleLarkDeliveriesUnknown,
  markStaleLarkMessagesUnknown,
  processLarkTaskControl,
  type LarkTaskControlConfiguration,
  type LarkTaskControlLane,
  type PrismaClient,
  claimPlanReceipt,
  finishPlanReceipt,
  markStalePlanReceiptsUnknown,
} from '@deepauto/db';
import type { FeishuClient } from '@deepauto/lark';

export type LarkTaskControlRuntimeDependencies = {
  claimNextLarkTaskControl: typeof claimNextLarkTaskControl;
  processLarkTaskControl: typeof processLarkTaskControl;
  claimLarkDelivery: typeof claimLarkDelivery;
  finishLarkDelivery: typeof finishLarkDelivery;
  markStaleLarkDeliveriesUnknown: typeof markStaleLarkDeliveriesUnknown;
  markStaleLarkMessagesUnknown: typeof markStaleLarkMessagesUnknown;
};

const defaults: LarkTaskControlRuntimeDependencies = {
  claimNextLarkTaskControl,
  processLarkTaskControl,
  claimLarkDelivery,
  finishLarkDelivery,
  markStaleLarkDeliveriesUnknown,
  markStaleLarkMessagesUnknown,
};

// No model, GitHub client, or normal-chat active promise is on this path.
// Query traffic and its reply latency cannot consume the cancel lane.
export function startLarkTaskControlRuntime(
  prisma: PrismaClient,
  configuration: LarkTaskControlConfiguration,
  client: FeishuClient,
  dependencies: LarkTaskControlRuntimeDependencies = defaults,
): { close(): Promise<void> } {
  let stopped = false;
  const active: Partial<Record<LarkTaskControlLane, Promise<void>>> = {};
  let maintenance: Promise<void> | undefined;

  async function deliver(lane: LarkTaskControlLane): Promise<void> {
    const messages = await prisma.larkMessage.findMany({
      where: {
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        kind: { in: ['TASK_CONTROL', 'PLAN_CONTROL'] },
        invocation: {
          source: 'FEISHU',
          workspaceId: configuration.workspaceId,
        },
        taskControl: {
          action: lane === 'cancel' ? 'cancel' : { not: 'cancel' },
        },
        processingState: { in: ['COMPLETED', 'FAILED', 'UNKNOWN'] },
        finalReply: 'PENDING',
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 5,
      include: { invocation: true, taskControl: true },
    });
    for (const message of messages) {
      const member = await prisma.workspaceMember.findFirst({
        where: {
          id: message.invocation.actorId,
          workspaceId: configuration.workspaceId,
          active: true,
          larkOpenId: message.senderOpenId,
        },
        select: { role: true },
      });
      if (
        !member ||
        (message.chatType === 'GROUP' &&
          !configuration.allowedGroupChatIds.includes(message.chatId)) ||
        (message.taskControl?.scope === 'workspace' &&
          !['ADMIN', 'OPERATOR'].includes(member.role))
      ) {
        // A revoked recipient must not permanently occupy the bounded delivery
        // batch. This is a known non-delivery, not an uncertain provider write.
        await prisma.$transaction(async (tx) => {
          const skipped = await tx.larkMessage.updateMany({
            where: {
              id: message.id,
              appId: configuration.appId,
              tenantKey: configuration.tenantKey,
              kind: { in: ['TASK_CONTROL', 'PLAN_CONTROL'] },
              finalReply: 'PENDING',
              invocation: { workspaceId: configuration.workspaceId },
            },
            data: { finalReply: 'SKIPPED', finalReplyAt: new Date() },
          });
          if (skipped.count === 1)
            await tx.auditEvent.create({
              data: {
                workspaceId: configuration.workspaceId,
                actorId: message.invocation.actorId,
                action: 'lark.task_control_delivery_skipped',
                metadata: { reason: 'authorization_revoked' },
              },
            });
        });
        continue;
      }
      const text =
        message.processingState === 'COMPLETED' && message.finalText
          ? configuration.cipher.decrypt(
              message.finalText,
              larkTaskControlReplyContext(
                configuration.workspaceId,
                message.invocationId,
              ),
            )
          : '本次任务命令结果未知，请查询任务状态；不会重放取消操作。';
      // A distinct durable delivery claim follows the committed command result.
      const anchor = await dependencies.claimLarkDelivery(prisma, {
        workspaceId: configuration.workspaceId,
        invocationId: message.invocationId,
        kind: 'finalReply',
      });
      if (!anchor) continue;
      let replyMessageId: string | undefined;
      try {
        replyMessageId = await client.reply(
          anchor,
          text.slice(0, 3_500),
          `lark-final:${message.invocationId}`,
        );
      } catch {
        // The provider may have accepted the reply. Never send it again.
      } finally {
        await dependencies.finishLarkDelivery(prisma, {
          workspaceId: configuration.workspaceId,
          invocationId: message.invocationId,
          kind: 'finalReply',
          sent: Boolean(replyMessageId),
          replyMessageId,
        });
      }
    }
  }

  async function runLane(lane: LarkTaskControlLane): Promise<void> {
    if (stopped || active[lane]) return;
    const operation = (async () => {
      const messageId = await dependencies.claimNextLarkTaskControl(prisma, {
        ...configuration,
        lane,
      });
      if (messageId) {
        try {
          await dependencies.processLarkTaskControl(
            prisma,
            configuration,
            messageId,
          );
        } catch {
          // No external effects run inside the transaction. If its commit is
          // uncertain, a completed result wins; otherwise fail closed to UNKNOWN.
          await prisma.larkMessage.updateMany({
            where: {
              id: messageId,
              appId: configuration.appId,
              tenantKey: configuration.tenantKey,
              kind: { in: ['TASK_CONTROL', 'PLAN_CONTROL'] },
              processingState: 'CLAIMED',
              invocation: { workspaceId: configuration.workspaceId },
            },
            data: {
              processingState: 'UNKNOWN',
              processingFinishedAt: new Date(),
            },
          });
        }
      }
      await deliver(lane);
      if (lane === 'query' && configuration.conversation) {
        const receipt = await claimPlanReceipt(prisma, configuration);
        if (receipt) {
          let messageId: string | undefined;
          try {
            messageId = await client.reply(
              receipt.anchor,
              receipt.text,
              receipt.key,
            );
          } catch {
            /* The receipt may have been accepted; do not retry. */
          } finally {
            await finishPlanReceipt(
              prisma,
              configuration,
              receipt.id,
              messageId,
            );
          }
        }
      }
    })();
    active[lane] = operation;
    try {
      await operation;
    } finally {
      delete active[lane];
    }
  }

  async function maintain(): Promise<void> {
    if (stopped || maintenance) return;
    maintenance = (async () => {
      const scope = {
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        workspaceId: configuration.workspaceId,
        kind: { in: ['TASK_CONTROL' as const, 'PLAN_CONTROL' as const] },
        before: new Date(Date.now() - 10 * 60_000),
      };
      await dependencies.markStaleLarkMessagesUnknown(prisma, scope);
      await dependencies.markStaleLarkDeliveriesUnknown(prisma, scope);
      if (configuration.conversation)
        await markStalePlanReceiptsUnknown(prisma, configuration, scope.before);
    })();
    try {
      await maintenance;
    } finally {
      maintenance = undefined;
    }
  }

  function tick() {
    void runLane('cancel').catch(() => undefined);
    void runLane('query').catch(() => undefined);
    void maintain().catch(() => undefined);
  }
  const timer = setInterval(tick, 1_000);
  tick();
  return {
    async close() {
      stopped = true;
      clearInterval(timer);
      await Promise.allSettled([...Object.values(active), maintenance]);
      // The shared client belongs to the chat runtime/bootstrap.
    },
  };
}

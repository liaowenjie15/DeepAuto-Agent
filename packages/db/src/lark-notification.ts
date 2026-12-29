import {
  type LarkProgressPolicy,
  larkProgressPolicySchema,
} from '@deepauto/contracts';
import { managedLarkTasks } from './execution-user-control';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { authorizeLarkFeedback, type LarkFeedbackScope } from './lark-feedback';
import { taskProgressView, taskSelect } from './lark-task-control';

export type LarkProgressScope = {
  appId: string;
  tenantKey: string;
  workspaceId: string;
  allowedGroupChatIds: readonly string[];
  policy?: LarkProgressPolicy;
  enabled?: boolean;
};

const text: Record<string, string> = {
  ANALYSIS_BUDGET:
    '仓库分析已接近本档预算，正在停止扩展读取并生成当前报告。若结果不完整，可缩小范围或在报告完成后明确追加额度续接。',
  QUEUED: '任务已排队，正在等待处理。',
  STARTED: '代码任务已开始。',
  EXECUTING: '代码任务正在执行。',
  CHECKING: '代码任务正在检查。',
  DELIVERING: '代码任务正在准备交付。',
  CANCELLING: '取消请求处理中，尚未确认任务停止。',
  WAITING: '任务仍在等待处理或运行，暂未收到新的阶段信息。',
  CHAT_WAITING: '当前回复仍在处理，请稍候。',
};

const feedbackNotices = ['FEEDBACK_CARD', 'FEEDBACK_LIMIT'];
const dedicatedNotices = [
  ...feedbackNotices,
  'OFFICE_AUTH',
  'OFFICE_RECEIPT',
  'OFFICE_CARD',
  'OFFICE_PROGRESS',
  'OFFICE_TERMINAL',
  'OFFICE_REAUTHORIZE',
];

// 首卡和限频提示与普通进度通知共用投递记录，但只由反馈回执流程领取。
export async function claimLarkFeedbackNotice(
  prisma: PrismaClient,
  scope: LarkFeedbackScope,
  now = new Date(),
) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.larkNotification.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        kind: { in: feedbackNotices },
        version: { in: ['1', '2'] },
        OR: [
          { state: 'PENDING' },
          {
            state: 'CLAIMED',
            claimedAt: { lt: new Date(now.getTime() - 600_000) },
          },
        ],
        message: {
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          kind: { in: ['FEEDBACK', 'REPOSITORY_ANALYSIS'] },
          contextSource: 'FEEDBACK',
          invocation: { workspaceId: scope.workspaceId },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        kind: true,
        version: true,
        state: true,
        message: {
          select: {
            id: true,
            invocationId: true,
            appId: true,
            tenantKey: true,
            chatId: true,
            messageId: true,
            processingState: true,
            notifications: {
              where: {
                workspaceId: scope.workspaceId,
                kind: 'FEEDBACK_CARD',
                version: '1',
                state: 'SENT',
              },
              select: { providerMessageId: true },
            },
          },
        },
      },
    });
    if (!row) return null;
    if (row.state === 'CLAIMED') {
      await settleFeedbackNotice(tx, scope, row, 'UNKNOWN');
      return null;
    }
    const claimed = await tx.larkNotification.updateMany({
      where: { id: row.id, state: 'PENDING' },
      data: { state: 'CLAIMED', claimedAt: now },
    });
    if (claimed.count !== 1) return null;
    const expected =
      row.kind === 'FEEDBACK_LIMIT'
        ? 'RECORDED'
        : row.version === '1'
          ? 'QUEUED'
          : 'WAITING_ANALYSIS';
    if (
      row.message.processingState !== expected ||
      !(await authorizeLarkFeedback(tx, scope, row.message.id))
    ) {
      await settleFeedbackNotice(tx, scope, row, 'SKIPPED');
      return null;
    }
    return row;
  });
}

type FeedbackNotice = {
  id: string;
  kind: string;
  version: string;
  message: { id: string; invocationId: string };
};

async function settleFeedbackNotice(
  tx: Prisma.TransactionClient,
  scope: LarkFeedbackScope,
  notice: FeedbackNotice,
  state: 'SENT' | 'SKIPPED' | 'UNKNOWN',
  providerMessageId?: string,
) {
  const updated = await tx.larkNotification.updateMany({
    where: {
      id: notice.id,
      workspaceId: scope.workspaceId,
      messageId: notice.message.id,
      kind: notice.kind,
      version: notice.version,
      state: 'CLAIMED',
      message: {
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        invocationId: notice.message.invocationId,
        contextSource: 'FEEDBACK',
      },
    },
    data: {
      state,
      providerMessageId,
      sentAt: state === 'SENT' ? new Date() : undefined,
    },
  });
  if (updated.count !== 1) return;
  // 首卡结果未知时不创建第二张卡片，也不能留下阻挡同话题后续消息的排队记录。
  if (
    notice.kind === 'FEEDBACK_CARD' &&
    notice.version === '1' &&
    state !== 'SENT'
  ) {
    await tx.larkMessage.updateMany({
      where: {
        id: notice.message.id,
        processingState: 'QUEUED',
        kind: 'FEEDBACK',
      },
      data: {
        processingState: state === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED',
        processingFinishedAt: new Date(),
        finalReply: 'SKIPPED',
      },
    });
    await tx.larkMessage.updateMany({
      where: { id: notice.message.id, acknowledgement: 'PENDING' },
      data: { acknowledgement: 'SKIPPED' },
    });
  }
  await tx.auditEvent.create({
    data: {
      workspaceId: scope.workspaceId,
      action: 'lark.feedback_notice',
      metadata: {
        invocationId: notice.message.invocationId,
        kind: notice.kind,
        version: notice.version,
        state,
      },
    },
  });
}

export async function finishLarkFeedbackNotice(
  prisma: PrismaClient,
  scope: LarkFeedbackScope,
  notice: FeedbackNotice,
  result: { sent: string } | 'SKIPPED' | 'UNKNOWN',
) {
  return prisma.$transaction((tx) =>
    typeof result === 'string'
      ? settleFeedbackNotice(tx, scope, notice, result)
      : settleFeedbackNotice(tx, scope, notice, 'SENT', result.sent),
  );
}

// This process is deliberately conservative: a failed or uncertain delivery
// suppresses later progress for that task. Final replies remain independent.
export async function createNextLarkNotification(
  prisma: PrismaClient,
  scope: LarkProgressScope,
  now = new Date(),
): Promise<void> {
  const policy = larkProgressPolicySchema.parse(scope.policy ?? {});
  if (scope.enabled === false) return;
  const candidates = await prisma.larkMessage.findMany({
    where: {
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      contextSource: { notIn: ['FEEDBACK', 'OFFICE_READ'] },
      ...managedLarkTasks,
      invocation: { source: 'FEISHU', workspaceId: scope.workspaceId },
      processingState: {
        in: ['QUEUED', 'CLAIMED', 'WAITING_PR', 'WAITING_ANALYSIS'],
      },
    },
    orderBy: [{ progressScannedAt: 'asc' }, { id: 'asc' }],
    take: 50,
    select: {
      id: true,
      chatId: true,
      chatType: true,
      senderOpenId: true,
      processingState: true,
      invocation: { select: { actorId: true } },
    },
  });
  for (const candidate of candidates) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${scope.workspaceId}))`;
      // Serialize scheduling across Workers, and with ordinary processing claim.
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "LarkMessage" WHERE "id" = ${candidate.id}
          AND "appId" = ${scope.appId} AND "tenantKey" = ${scope.tenantKey}
        FOR UPDATE SKIP LOCKED
      `;
      if (!locked.length) return;
      await tx.larkMessage.update({
        where: { id: candidate.id },
        data: { progressScannedAt: now },
      });
      if (
        candidate.chatType === 'GROUP' &&
        !scope.allowedGroupChatIds.includes(candidate.chatId)
      )
        return;
      const current = await tx.larkMessage.findFirst({
        where: {
          id: candidate.id,
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          contextSource: { notIn: ['FEEDBACK', 'OFFICE_READ'] },
          ...managedLarkTasks,
          processingState: {
            in: ['QUEUED', 'CLAIMED', 'WAITING_PR', 'WAITING_ANALYSIS'],
          },
          invocation: {
            workspaceId: scope.workspaceId,
            actorId: candidate.invocation.actorId,
          },
        },
        select: taskSelect,
      });
      if (!current || current.processingState !== candidate.processingState)
        return;
      const member = await tx.workspaceMember.findFirst({
        where: {
          id: candidate.invocation.actorId,
          workspaceId: scope.workspaceId,
          larkOpenId: candidate.senderOpenId,
          active: true,
        },
        select: { id: true },
      });
      if (!member) return;
      const preference = await tx.larkProgressPreference.findUnique({
        where: {
          workspaceId_actorId_conversationKey: {
            workspaceId: scope.workspaceId,
            actorId: candidate.invocation.actorId,
            conversationKey: (
              await tx.invocation.findUniqueOrThrow({
                where: { id: current.invocationId },
                select: { conversationKey: true },
              })
            ).conversationKey,
          },
        },
      });
      if (candidate.chatType === 'P2P' && preference?.enabled === false) return;
      const history = await tx.larkNotification.findMany({
        where: { messageId: candidate.id, workspaceId: scope.workspaceId },
        orderBy: { createdAt: 'desc' },
        take: 21,
      });
      if (
        history.length >= policy.maximumNotifications ||
        history.some((item) =>
          ['UNKNOWN', 'PENDING', 'CLAIMED'].includes(item.state),
        )
      )
        return;
      if (
        history[0] &&
        now.getTime() - history[0].createdAt.getTime() <
          policy.minimumIntervalMs
      )
        return;
      const job = current.invocation.job;
      const attempt =
        job?.attempts[0]?.number === job?.currentAttemptNumber
          ? job?.attempts[0]
          : undefined;
      const execution = attempt?.execution;
      if (job && !['QUEUED', 'RUNNING'].includes(job.status)) return;
      let kind: string | undefined;
      let version = '1';
      if (
        execution?.cancellationRequest &&
        ['REQUESTED', 'DISPATCHED'].includes(
          execution.cancellationRequest.status,
        )
      ) {
        kind = 'CANCELLING';
        version = String(job?.currentAttemptNumber);
      } else if (
        job?.status === 'RUNNING' &&
        job.repositoryAnalysis?.softLimitReached &&
        !history.some((item) => item.kind === 'ANALYSIS_BUDGET')
      ) {
        kind = 'ANALYSIS_BUDGET';
        version = String(job.currentAttemptNumber);
      } else if (job?.status === 'RUNNING') {
        if (execution && execution.status !== 'RUNNING') return;
        kind = taskProgressView(current, now).phase;
        if (
          execution &&
          taskProgressView(current, now).freshness !== 'confirmed'
        )
          return;
        version = String(job.currentAttemptNumber);
      } else if (
        job?.status === 'QUEUED' ||
        current.processingState === 'QUEUED'
      ) {
        kind = 'QUEUED';
        version = String(job?.currentAttemptNumber ?? 0);
      } else if (
        !job &&
        current.processingState === 'CLAIMED' &&
        current.processingStartedAt &&
        now.getTime() - current.processingStartedAt.getTime() >=
          policy.chatWaitMs
      ) {
        kind = 'CHAT_WAITING';
      }
      if (!kind || !text[kind]) return;
      if (!job && kind === 'QUEUED') {
        if (now.getTime() - current.createdAt.getTime() < policy.chatWaitMs)
          return;
        kind = 'CHAT_WAITING';
        version = '1';
      }
      if (
        history.some((item) => item.kind === kind && item.version === version)
      ) {
        if (
          !job ||
          now.getTime() - (history[0]?.createdAt.getTime() ?? now.getTime()) <
            policy.waitingIntervalMs
        )
          return;
        kind = 'WAITING';
        version = `${job.currentAttemptNumber}:${Math.floor(now.getTime() / policy.waitingIntervalMs)}`;
      }
      const recent = await tx.larkNotification.count({
        where: {
          kind: { notIn: dedicatedNotices },
          workspaceId: scope.workspaceId,
          createdAt: { gte: new Date(now.getTime() - 60_000) },
        },
      });
      if (recent >= policy.workspacePerMinute) return;
      await tx.larkNotification.createMany({
        data: [
          {
            messageId: candidate.id,
            workspaceId: scope.workspaceId,
            kind,
            version,
          },
        ],
        skipDuplicates: true,
      });
    });
  }
}

export async function claimLarkNotification(
  prisma: PrismaClient,
  scope: LarkProgressScope,
  now = new Date(),
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${scope.workspaceId}))`;
    const policy = larkProgressPolicySchema.parse(scope.policy ?? {});
    const sent = await tx.larkNotification.count({
      where: {
        kind: { notIn: dedicatedNotices },
        workspaceId: scope.workspaceId,
        claimedAt: { gte: new Date(now.getTime() - 60_000) },
      },
    });
    if (sent >= policy.workspacePerMinute) return null;
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT n."id" FROM "LarkNotification" n JOIN "LarkMessage" m ON m."id" = n."messageId"
      JOIN "Invocation" i ON i."id" = m."invocationId"
      WHERE n."state" = 'PENDING'::"LarkNotificationState" AND n."workspaceId" = ${scope.workspaceId}
        AND m."contextSource" NOT IN ('FEEDBACK','OFFICE_READ') AND n."kind" NOT LIKE 'OFFICE%'

        AND m."appId" = ${scope.appId} AND m."tenantKey" = ${scope.tenantKey} AND i."workspaceId" = ${scope.workspaceId}
      ORDER BY n."createdAt", n."id" FOR UPDATE OF n SKIP LOCKED LIMIT 1
    `;
    if (!rows[0]) return null;
    const notification = await tx.larkNotification.findUniqueOrThrow({
      where: { id: rows[0].id },
      include: {
        message: { include: { invocation: { include: { job: true } } } },
      },
    });
    const message = notification.message;
    const member = await tx.workspaceMember.findFirst({
      where: {
        id: message.invocation.actorId,
        workspaceId: scope.workspaceId,
        active: true,
        larkOpenId: message.senderOpenId,
      },
      select: { id: true },
    });
    const projection = await tx.larkMessage.findUniqueOrThrow({
      where: { id: message.id },
      select: taskSelect,
    });
    const active =
      ['QUEUED', 'CLAIMED', 'WAITING_PR', 'WAITING_ANALYSIS'].includes(
        projection.processingState,
      ) &&
      (!projection.invocation.job ||
        ['QUEUED', 'RUNNING'].includes(projection.invocation.job.status));
    const view = taskProgressView(projection, now);
    const job = projection.invocation.job;
    const preference =
      message.chatType === 'P2P'
        ? await tx.larkProgressPreference.findUnique({
            where: {
              workspaceId_actorId_conversationKey: {
                workspaceId: scope.workspaceId,
                actorId: message.invocation.actorId,
                conversationKey: message.invocation.conversationKey,
              },
            },
          })
        : null;
    const versionMatches =
      notification.kind === 'CHAT_WAITING'
        ? true
        : notification.kind === 'WAITING'
          ? notification.version.startsWith(`${job?.currentAttemptNumber}:`)
          : notification.version === String(job?.currentAttemptNumber ?? 0);
    const phaseMatches =
      notification.kind === 'ANALYSIS_BUDGET'
        ? Boolean(
            job?.repositoryAnalysis?.softLimitReached &&
              view.phase !== 'CANCELLING',
          )
        : notification.kind === 'WAITING'
          ? Boolean(
              job &&
                active &&
                view.phase !== 'CANCELLING' &&
                (job.status === 'QUEUED' || view.freshness === 'confirmed'),
            )
          : notification.kind === 'CHAT_WAITING'
            ? !job && ['QUEUED', 'CLAIMED'].includes(projection.processingState)
            : notification.kind === view.phase;
    const fresh =
      notification.kind === 'CANCELLING' ||
      !job ||
      job.status === 'QUEUED' ||
      view.freshness === 'confirmed';
    const repositoryAllowed =
      !job ||
      Boolean(
        message.invocation.repositoryId &&
          (await tx.workspaceRepository.findFirst({
            where: {
              workspaceId: scope.workspaceId,
              providerRepositoryId: message.invocation.repositoryId,
              enabled: true,
            },
            select: { id: true },
          })),
      );
    const allowed =
      message.contextSource !== 'OFFICE_READ' &&
      repositoryAllowed &&
      preference?.enabled !== false &&
      versionMatches &&
      phaseMatches &&
      fresh &&
      member &&
      active &&
      (message.chatType !== 'GROUP' ||
        scope.allowedGroupChatIds.includes(message.chatId));
    if (!allowed || !text[notification.kind]) {
      await tx.larkNotification.update({
        where: { id: notification.id },
        data: { state: 'SKIPPED' },
      });
      return null;
    }
    await tx.larkNotification.update({
      where: { id: notification.id },
      data: { state: 'CLAIMED', claimedAt: now },
    });
    return {
      id: notification.id,
      text: `${message.publicTaskId} ${job?.capabilityId === 'repository.analyze.v1' ? text[notification.kind]?.replaceAll('代码任务', '仓库分析') : text[notification.kind]}`,
      anchor: {
        appId: message.appId,
        tenantKey: message.tenantKey,
        chatId: message.chatId,
        messageId: message.messageId,
      },
    };
  });
}

export async function finishLarkNotification(
  prisma: PrismaClient,
  scope: LarkProgressScope,
  input: { id: string; providerMessageId?: string },
) {
  await prisma.larkNotification.updateMany({
    where: {
      id: input.id,
      workspaceId: scope.workspaceId,
      state: 'CLAIMED',
      message: { appId: scope.appId, tenantKey: scope.tenantKey },
    },
    data: {
      state: input.providerMessageId ? 'SENT' : 'UNKNOWN',
      providerMessageId: input.providerMessageId,
      sentAt: input.providerMessageId ? new Date() : undefined,
    },
  });
}

export async function markStaleLarkNotificationsUnknown(
  prisma: PrismaClient,
  scope: LarkProgressScope,
  before: Date,
) {
  await prisma.larkNotification.updateMany({
    where: {
      workspaceId: scope.workspaceId,
      kind: { notIn: dedicatedNotices },
      state: 'CLAIMED',
      claimedAt: { lt: before },
      message: { appId: scope.appId, tenantKey: scope.tenantKey },
    },
    data: { state: 'UNKNOWN' },
  });
}

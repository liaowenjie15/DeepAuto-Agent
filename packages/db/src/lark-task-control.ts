import { officeReadSource, type TaskProgressView } from '@deepauto/contracts';
import type { ConversationConfiguration } from './conversation-context';
import {
  controlConversationPlan,
  type PlanBase,
  preparePlanExecution,
} from './conversation-plan';
import {
  cancelConversationExecutionTarget,
  managedLarkTasks,
} from './execution-user-control';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { applyOfficeControl } from './lark-office-control';
import { parseLarkTaskControlCommand } from './lark-task-control-command';
import type { LarkTokenCipher } from './lark-token-cipher';

export type LarkTaskControlConfiguration = {
  appId: string;
  tenantKey: string;
  workspaceId: string;
  repository: string;
  repositoryId: string;
  allowedGroupChatIds: readonly string[];
  cipher: LarkTokenCipher;
  conversation?: ConversationConfiguration;
};

export type LarkTaskControlLane = 'cancel' | 'query';

export const larkTaskControlHelp =
  '任务命令：/status（任务状态）；/cancel [任务号]（取消任务）；' +
  '/tasks [页码1–99]（任务列表）；/task <任务号>（任务详情）。' +
  '默认仅本人当前会话。管理员可在命令后、任务号或页码前加 --conversation 查看或控制当前会话。' +
  '私聊通知偏好：/notifications normal 或 /notifications quiet（任务通知 normal/quiet）。' +
  '方案：/plan [方案号]；/plan reset；/execute <方案号>。';

export const taskSelect = {
  id: true,
  invocationId: true,
  publicTaskId: true,
  contextSource: true,
  processingState: true,
  cancelledAt: true,
  createdAt: true,
  processingStartedAt: true,
  processingFinishedAt: true,
  invocation: {
    select: {
      repositoryId: true,
      job: {
        select: {
          id: true,
          status: true,
          capabilityId: true,
          repositoryAnalysis: {
            select: {
              publicId: true,
              resultStatus: true,
              softLimitReached: true,
            },
          },
          currentAttemptNumber: true,
          updatedAt: true,
          attempts: {
            orderBy: { number: 'desc' },
            take: 1,
            select: {
              number: true,
              startedAt: true,
              finishedAt: true,
              execution: {
                select: {
                  status: true,
                  id: true,
                  externalRunId: true,
                  startedAt: true,
                  remoteObservedAt: true,
                  remoteActive: true,
                  progress: {
                    orderBy: { sequence: 'desc' },
                    take: 1,
                    select: { phase: true, receivedAt: true },
                  },
                  finishedAt: true,
                  cancellationRequest: { select: { status: true } },
                  artifacts: {
                    where: { name: 'PULL_REQUEST' },
                    select: { value: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const satisfies Prisma.LarkMessageSelect;

export type Task = Prisma.LarkMessageGetPayload<{ select: typeof taskSelect }>;

export function taskProgressView(
  task: Task,
  now = new Date(),
): TaskProgressView {
  const job = task.invocation.job;
  const attempt = currentAttempt(task);
  const execution = attempt?.execution;
  const terminal = task.cancelledAt
    ? 'CANCELLED'
    : job && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(job.status)
      ? job.status
      : !job &&
          ['COMPLETED', 'FAILED', 'UNKNOWN'].includes(task.processingState)
        ? task.processingState
        : undefined;
  const phase =
    terminal ??
    (execution?.cancellationRequest &&
    ['REQUESTED', 'DISPATCHED'].includes(execution.cancellationRequest.status)
      ? 'CANCELLING'
      : job?.status === 'QUEUED' || task.processingState === 'QUEUED'
        ? 'QUEUED'
        : job?.status === 'RUNNING'
          ? (execution?.progress[0]?.phase ?? 'STARTED')
          : 'UNKNOWN');
  const observedAt = terminal
    ? (execution?.finishedAt ??
      attempt?.finishedAt ??
      task.processingFinishedAt ??
      job?.updatedAt ??
      task.createdAt)
    : (execution?.progress[0]?.receivedAt ??
      execution?.startedAt ??
      task.processingStartedAt ??
      task.createdAt);
  return {
    publicTaskId: task.publicTaskId,
    phase: phase as TaskProgressView['phase'],
    observedAt,
    freshness:
      execution?.remoteActive &&
      execution.remoteObservedAt &&
      now.getTime() - execution.remoteObservedAt.getTime() <= 120_000
        ? 'confirmed'
        : 'recorded',
  };
}

const labels: Record<string, string> = {
  QUEUED: '排队中',
  WAITING_OAUTH: '等待本人授权',
  CLAIMED: '处理中',
  WAITING_PR: '等待代码任务',
  WAITING_ANALYSIS: '等待仓库分析',
  RUNNING: '运行中',
  COMPLETED: '已完成',
  INCOMPLETE: '分析不完整，可查询报告后确认续接',
  FAILED: '失败',
  CANCELLED: '已取消',
  TIMED_OUT: '已超时',
  UNKNOWN: '结果未知，请核对；不会自动重试',
  REQUESTED: '取消已请求，尚未确认停止',
  DISPATCHED: '取消处理中，尚未确认停止',
  SUPERSEDED: '取消请求已失效',
  EXECUTING: '正在执行',
  CHECKING: '正在检查',
  DELIVERING: '准备交付',
  STARTED: '已开始',
  CANCELLING: '取消处理中',
};

function taskState(task: Task): string {
  if (task.cancelledAt) return 'CANCELLED';
  if (task.invocation.job?.repositoryAnalysis?.resultStatus === 'incomplete')
    return 'INCOMPLETE';
  return task.invocation.job?.status ?? task.processingState;
}

function currentAttempt(task: Task) {
  const job = task.invocation.job;
  const attempt = job?.attempts[0];
  return attempt?.number === job?.currentAttemptNumber ? attempt : undefined;
}

function taskLine(task: Task, now: Date): string {
  const job = task.invocation.job;
  const attempt = currentAttempt(task);
  const state = taskState(task);
  const terminal = [
    'COMPLETED',
    'INCOMPLETE',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT',
  ].includes(state);
  const finished = terminal
    ? (attempt?.execution?.finishedAt ??
      attempt?.finishedAt ??
      task.processingFinishedAt ??
      job?.updatedAt)
    : null;
  const elapsed = Math.max(
    0,
    Math.floor(
      ((finished ?? now).getTime() - task.createdAt.getTime()) / 1_000,
    ),
  );
  const cancellation = attempt?.execution?.cancellationRequest?.status;
  const cancellationText = cancellation
    ? cancellation === 'COMPLETED'
      ? '取消调度已结束；是否停止以任务终态为准'
      : cancellation === 'FAILED'
        ? '取消处理失败，尚未确认停止'
        : (labels[cancellation] ?? '取消状态未知')
    : '未请求取消';
  const phase = task.cancelledAt
    ? '已取消'
    : job
      ? attempt?.execution
        ? `${labels[taskProgressView(task, now).phase] ?? '状态未知'}（${taskProgressView(task, now).freshness === 'confirmed' ? '近期已核对运行' : '历史记录，当前未确认'}）`
        : job.status === 'QUEUED'
          ? '等待执行'
          : '执行准备或收尾'
      : (labels[task.processingState] ?? '状态未知');
  return (
    `${task.publicTaskId}｜${job?.capabilityId === 'repository.analyze.v1' ? '只读分析' : job ? '代码任务' : '聊天任务'}｜${labels[state] ?? '状态未知'}\n` +
    `耗时 ${elapsed} 秒；阶段：${phase}；${cancellationText}${job?.repositoryAnalysis ? `\n报告：${job.repositoryAnalysis.publicId}` : ''}`
  );
}

export function larkTaskControlReplyContext(
  workspaceId: string,
  invocationId: string,
): string {
  return `lark-reply:${workspaceId}:${invocationId}`;
}

// Controls have their own claims and two lanes. WAITING_PR and the model's
// active promise never participate in this query. Competing workers use CAS.
export async function claimNextLarkTaskControl(
  prisma: PrismaClient,
  input: Pick<
    LarkTaskControlConfiguration,
    'appId' | 'tenantKey' | 'workspaceId'
  > & {
    lane: LarkTaskControlLane;
  },
): Promise<string | null> {
  const candidate = await prisma.larkMessage.findFirst({
    where: {
      appId: input.appId,
      tenantKey: input.tenantKey,
      kind: { in: ['TASK_CONTROL', 'PLAN_CONTROL'] },
      processingState: 'QUEUED',
      invocation: { source: 'FEISHU', workspaceId: input.workspaceId },
      taskControl: {
        action: input.lane === 'cancel' ? 'cancel' : { not: 'cancel' },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  });
  if (!candidate) return null;
  const claimed = await prisma.larkMessage.updateMany({
    where: {
      id: candidate.id,
      appId: input.appId,
      tenantKey: input.tenantKey,
      kind: { in: ['TASK_CONTROL', 'PLAN_CONTROL'] },
      invocation: { source: 'FEISHU', workspaceId: input.workspaceId },
      processingState: 'QUEUED',
    },
    data: { processingState: 'CLAIMED', processingStartedAt: new Date() },
  });
  return claimed.count === 1 ? candidate.id : null;
}

// No network calls occur in this transaction. Cancellation intent/outbox, audit,
// selected generation, and encrypted reply are committed before any delivery.
export async function processLarkTaskControl(
  prisma: PrismaClient,
  configuration: LarkTaskControlConfiguration,
  messageId: string,
  now = new Date(),
): Promise<void> {
  let planBase: PlanBase | null = null;
  if (configuration.conversation?.enabled) {
    const message = await prisma.larkMessage.findFirst({
      where: {
        id: messageId,
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        kind: { in: ['TASK_CONTROL', 'PLAN_CONTROL'] },
        processingState: 'CLAIMED',
        invocation: {
          workspaceId: configuration.workspaceId,
          source: 'FEISHU',
        },
      },
      include: { invocation: true, taskControl: true },
    });
    if (
      message?.taskControl?.action === 'execute' &&
      message.taskControl.publicPlanId
    ) {
      planBase = await preparePlanExecution(
        prisma,
        configuration.conversation,
        {
          workspaceId: configuration.workspaceId,
          appId: configuration.appId,
          tenantKey: configuration.tenantKey,
          actorId: message.invocation.actorId,
          senderOpenId: message.senderOpenId,
          conversationKey: message.invocation.conversationKey,
        },
        message.invocationId,
        message.taskControl.publicPlanId,
      );
    }
  }
  await prisma.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT message."id" FROM "LarkMessage" message
      JOIN "Invocation" invocation ON invocation."id" = message."invocationId"
      WHERE message."id" = ${messageId}
        AND message."appId" = ${configuration.appId}
        AND message."tenantKey" = ${configuration.tenantKey}
        AND invocation."workspaceId" = ${configuration.workspaceId}
        AND invocation."source" = 'FEISHU'::"InvocationSource"
        AND message."kind" IN ('TASK_CONTROL'::"LarkMessageKind", 'PLAN_CONTROL'::"LarkMessageKind")
        AND message."processingState" = 'CLAIMED'::"LarkProcessingState"
      FOR UPDATE OF message
    `;
      if (locked.length !== 1) return;
      const message = await tx.larkMessage.findUniqueOrThrow({
        where: { id: messageId },
        include: { invocation: true, taskControl: true },
      });
      if (!message.taskControl || message.taskControl.finishedAt) return;
      const { invocation, taskControl: request } = message;
      // Lock the current identity while authorizing and applying the command.
      // It also serializes per-member rate accounting across worker processes.
      const members = await tx.$queryRaw<Array<{ role: string }>>`
      SELECT "role" FROM "WorkspaceMember"
      WHERE "id" = ${invocation.actorId}
        AND "workspaceId" = ${configuration.workspaceId}
        AND "larkOpenId" = ${message.senderOpenId} AND "active" = true
      FOR UPDATE
    `;
      const role = members[0]?.role;
      const command = parseLarkTaskControlCommand(invocation.instruction);
      const bound =
        request.workspaceId === configuration.workspaceId &&
        request.actorId === invocation.actorId &&
        command &&
        request.action === command.action &&
        request.scope === command.scope &&
        request.publicTaskId === (command.publicTaskId ?? null) &&
        request.page === command.page &&
        request.notificationMode === (command.notificationMode ?? null) &&
        request.publicPlanId === (command.publicPlanId ?? null);

      async function finish(
        outcome: string,
        text: string,
        target?: Task,
        queued = false,
      ) {
        await tx.taskControlRequest.update({
          where: { id: request.id },
          data: {
            outcome,
            finishedAt: now,
            targetTaskId: target?.id,
            targetAttemptNumber: target?.invocation.job?.currentAttemptNumber,
            ...(queued
              ? {
                  resultEncrypted: configuration.cipher.encrypt(
                    text,
                    `plan-receipt:${configuration.workspaceId}:${invocation.id}`,
                  ),
                }
              : {}),
          },
        });
        await tx.auditEvent.create({
          data: {
            workspaceId: configuration.workspaceId,
            actorId: invocation.actorId,
            action: 'lark.task_control',
            metadata: {
              action: request.action,
              scope: request.scope,
              outcome,
            },
          },
        });
        await tx.larkMessage.update({
          where: { id: message.id },
          data: {
            processingState: queued ? 'WAITING_PR' : 'COMPLETED',
            processingFinishedAt: queued ? null : now,
            finalText: queued
              ? undefined
              : configuration.cipher.encrypt(
                  text,
                  larkTaskControlReplyContext(
                    configuration.workspaceId,
                    invocation.id,
                  ),
                ),
          },
        });
      }

      if (
        !role ||
        !command ||
        !bound ||
        (message.chatType === 'GROUP' &&
          !configuration.allowedGroupChatIds.includes(message.chatId)) ||
        (command.scope === 'workspace' && !['ADMIN', 'OPERATOR'].includes(role))
      ) {
        await finish('unauthorized', '当前身份无权执行此任务命令。');
        return;
      }
      const rateCount = await tx.taskControlRequest.count({
        where: {
          workspaceId: configuration.workspaceId,
          actorId: invocation.actorId,
          action: command.action === 'cancel' ? 'cancel' : { not: 'cancel' },
          finishedAt: { gte: new Date(now.getTime() - 60_000) },
        },
      });
      if (rateCount >= (command.action === 'cancel' ? 5 : 20)) {
        await finish(
          'rate_limited',
          '任务命令过于频繁，请稍后再试。查询和取消分别限流。',
        );
        return;
      }
      if (command.action === 'help') {
        await finish('help', larkTaskControlHelp);
        return;
      }
      const office = await applyOfficeControl(tx, message, command);
      if (office) {
        await finish(office.outcome, office.text);
        return;
      }
      if (
        command.action === 'plan' ||
        command.action === 'plan_reset' ||
        command.action === 'execute'
      ) {
        if (!configuration.conversation) {
          await finish('disabled', '多轮方案功能当前未开启，未创建代码任务。');
          return;
        }
        const result = await controlConversationPlan(
          tx,
          configuration.conversation,
          {
            workspaceId: configuration.workspaceId,
            appId: configuration.appId,
            tenantKey: configuration.tenantKey,
            actorId: invocation.actorId,
            senderOpenId: message.senderOpenId,
            conversationKey: invocation.conversationKey,
          },
          invocation.id,
          { action: command.action, publicPlanId: command.publicPlanId },
          planBase,
          now,
        );
        await finish(result.outcome, result.text, undefined, result.queued);
        return;
      }
      if (command.action === 'notifications') {
        if (message.chatType !== 'P2P' || !command.notificationMode) {
          await finish(
            'not_allowed',
            '群聊通知使用工作区默认策略；私聊可使用 /notifications normal 或 /notifications quiet。',
          );
          return;
        }
        await tx.larkProgressPreference.upsert({
          where: {
            workspaceId_actorId_conversationKey: {
              workspaceId: configuration.workspaceId,
              actorId: invocation.actorId,
              conversationKey: invocation.conversationKey,
            },
          },
          create: {
            workspaceId: configuration.workspaceId,
            actorId: invocation.actorId,
            conversationKey: invocation.conversationKey,
            enabled: command.notificationMode === 'normal',
          },
          update: { enabled: command.notificationMode === 'normal' },
        });
        await finish(
          'preference_updated',
          command.notificationMode === 'normal'
            ? '当前私聊已启用阶段通知；ACK 和最终回复保持开启。'
            : '当前私聊已关闭阶段通知；ACK 和最终回复保持开启。',
        );
        return;
      }
      const scope: Prisma.LarkMessageWhereInput = {
        appId: configuration.appId,
        tenantKey: configuration.tenantKey,
        chatId: message.chatId,
        contextSource: {
          notIn:
            command.action === 'cancel' || command.scope === 'workspace'
              ? [officeReadSource, 'OFFICE_MANAGEMENT']
              : ['OFFICE_MANAGEMENT'],
        },
        ...managedLarkTasks,
        invocation: {
          source: 'FEISHU',
          workspaceId: configuration.workspaceId,
          conversationKey: invocation.conversationKey,
          ...(command.scope === 'self' ? { actorId: invocation.actorId } : {}),
        },
      };

      if (command.action === 'tasks') {
        const tasks = await tx.larkMessage.findMany({
          where: scope,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 6,
          skip: (command.page - 1) * 5,
          select: taskSelect,
        });
        const rows = tasks.slice(0, 5);
        await finish(
          'listed',
          rows.length
            ? `当前会话任务，第 ${command.page} 页：\n${rows.map((task) => taskLine(task, now)).join('\n\n')}` +
                (tasks.length > 5 && command.page < 99
                  ? '\n使用任务列表命令和下一页页码继续查看。'
                  : '')
            : '当前页没有可查看的任务。',
        );
        return;
      }

      const activeWhere: Prisma.LarkMessageWhereInput = {
        OR: [
          { invocation: { job: { status: { in: ['QUEUED', 'RUNNING'] } } } },
          {
            invocation: { job: { is: null } },
            processingState: {
              in: [
                'QUEUED',
                'CLAIMED',
                'WAITING_OAUTH',
                'WAITING_PR',
                'WAITING_ANALYSIS',
              ],
            },
          },
        ],
      };
      let tasks: Task[];
      if (command.publicTaskId) {
        tasks = await tx.larkMessage.findMany({
          where: { ...scope, publicTaskId: command.publicTaskId },
          take: 1,
          select: taskSelect,
        });
      } else if (command.action === 'cancel') {
        const running = await tx.larkMessage.findMany({
          where: {
            AND: [
              scope,
              {
                OR: [
                  { invocation: { job: { status: 'RUNNING' } } },
                  {
                    invocation: { job: { is: null } },
                    processingState: {
                      in: ['CLAIMED', 'WAITING_PR', 'WAITING_ANALYSIS'],
                    },
                  },
                ],
              },
            ],
          },
          take: 6,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: taskSelect,
        });
        tasks = running.length
          ? running
          : await tx.larkMessage.findMany({
              where: { AND: [scope, activeWhere] },
              take: 6,
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: taskSelect,
            });
      } else {
        tasks = await tx.larkMessage.findMany({
          where: { AND: [scope, activeWhere] },
          take: 6,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: taskSelect,
        });
      }
      const [target] = tasks;
      if (!target) {
        await finish(
          'not_found',
          command.publicTaskId
            ? '没有找到当前范围内可查看的任务。'
            : '当前范围内没有活动任务。',
        );
        return;
      }
      if (command.action === 'status') {
        await finish(
          'status',
          tasks
            .slice(0, 5)
            .map((task) => taskLine(task, now))
            .join('\n\n') +
            (tasks.length > 5 ? '\n更多任务请使用 /tasks。' : ''),
        );
        return;
      }
      if (command.action === 'task') {
        let text = taskLine(target, now);
        const repositoryId = target.invocation.repositoryId;
        const repository = repositoryId
          ? await tx.workspaceRepository.findFirst({
              where: {
                workspaceId: configuration.workspaceId,
                providerRepositoryId: repositoryId,
                enabled: true,
              },
              select: { providerRepositoryId: true },
            })
          : null;
        if (repository?.providerRepositoryId === configuration.repositoryId) {
          const artifact =
            currentAttempt(target)?.execution?.artifacts[0]?.value;
          const prefix = `https://github.com/${configuration.repository}/pull/`;
          if (
            artifact?.startsWith(prefix) &&
            /^[1-9]\d*$/.test(artifact.slice(prefix.length))
          ) {
            text += `\n结果：${artifact}`;
          }
        }
        await finish('detail', text, target);
        return;
      }
      if (tasks.length !== 1) {
        await finish(
          'ambiguous',
          '有多个候选任务，请使用 /cancel <任务号> 指定：\n' +
            tasks
              .slice(0, 5)
              .map((task) => taskLine(task, now))
              .join('\n\n') +
            (tasks.length > 5 ? '\n更多候选请使用 /tasks。' : ''),
        );
        return;
      }

      // The selected task generation is a snapshot, never a license to cancel a
      // later retry. CAS and the restricted service recheck it after selection.
      if (target.cancelledAt || target.invocation.job?.status === 'CANCELLED') {
        await finish('cancelled', `${target.publicTaskId} 已取消。`, target);
        return;
      }
      const job = target.invocation.job;
      if (job) {
        const result = await cancelConversationExecutionTarget(tx, {
          workspaceId: configuration.workspaceId,
          actorId: invocation.actorId,
          memberRole: role as 'MEMBER' | 'OPERATOR' | 'ADMIN',
          conversationKey: invocation.conversationKey,
          scope: command.scope,
          appId: configuration.appId,
          tenantKey: configuration.tenantKey,
          jobId: job.id,
          expectedAttemptNumber: job.currentAttemptNumber,
          expectedStatus: job.status,
          now,
        });
        const replies = {
          cancelled: '已取消。',
          requested: '取消已请求，尚未确认远端停止，请通过 /status 查看。',
          already_requested: '此前已请求取消；是否停止以任务终态为准。',
          not_cancellable:
            '当前无法取消，任务可能已结束或执行阶段已变化，请查询状态。',
        };
        await finish(
          result.state,
          `${target.publicTaskId} ${replies[result.state]}`,
          target,
        );
        return;
      }
      if (target.processingState === 'QUEUED') {
        const cancelled = await tx.larkMessage.updateMany({
          where: {
            AND: [
              scope,
              {
                id: target.id,
                processingState: target.processingState,
                finalReply: 'PENDING',
                invocation: { job: { is: null } },
              },
            ],
          },
          data: {
            processingState: 'FAILED',
            cancelledAt: now,
            processingFinishedAt: now,
            finalText: configuration.cipher.encrypt(
              '任务已取消。',
              larkTaskControlReplyContext(
                configuration.workspaceId,
                target.invocationId,
              ),
            ),
          },
        });
        await finish(
          cancelled.count === 1 ? 'cancelled' : 'not_cancellable',
          `${target.publicTaskId} ${cancelled.count === 1 ? '已取消。' : '阶段已变化，当前无法取消，请查询状态。'}`,
          target,
        );
        return;
      }
      await finish(
        'not_cancellable',
        `${target.publicTaskId} 当前无法取消；已进入聊天处理的任务暂不支持中断。`,
        target,
      );
    },
    { maxWait: 5_000, timeout: 15_000 },
  );
}

import {
  codexSmokeRepositoryId,
  nativeCapabilityIds,
  officeReadSource,
  officeStageText,
} from '@deepauto/contracts';
import type { Prisma } from './generated/prisma/client';
import { requestJobCancellationInTransaction } from './job-lifecycle';
import { queueOfficeTerminal } from './lark-office-notice';
import { closeOfficeRuns, officeNow } from './lark-office-run';
import type { LarkTaskControlCommand } from './lark-task-control-command';

type Tx = Prisma.TransactionClient;
const source = 'OFFICE_CONTROL';
const nativeSource = 'NATIVE_CONTROL';
const controlSelect = {
  id: true,
  appId: true,
  tenantKey: true,
  chatId: true,
  chatType: true,
  senderOpenId: true,
  ingressSequence: true,
  messageId: true,
  contextSource: true,
  invocation: {
    select: {
      workspaceId: true,
      actorId: true,
      conversationKey: true,
      sourceEventId: true,
    },
  },
  taskControl: { select: { targetTaskId: true, targetAttemptNumber: true } },
} satisfies Prisma.LarkMessageSelect;
type Control = Prisma.LarkMessageGetPayload<{ select: typeof controlSelect }>;

function ownerScope(m: Control) {
  const { workspaceId, actorId, conversationKey } = m.invocation;
  return {
    appId: m.appId,
    tenantKey: m.tenantKey,
    chatId: m.chatId,
    chatType: m.chatType,
    senderOpenId: m.senderOpenId,
    ingressSequence: { lt: m.ingressSequence },
    invocation: {
      workspaceId,
      actorId,
      conversationKey,
      source: 'FEISHU',
      anchor: 'MESSAGE',
      larkToolOperations: { none: {} },
    },
  } satisfies Prisma.LarkMessageWhereInput;
}

function officeTargets(m: Control) {
  const scope = ownerScope(m);
  return {
    ...scope,
    kind: { in: ['CHAT', 'CONVERSATION'] },
    contextSource: officeReadSource,
    invocation: { ...scope.invocation, repositoryId: null, job: null },
  } satisfies Prisma.LarkMessageWhereInput;
}

function nativeTargets(m: Control) {
  const scope = ownerScope(m);
  return {
    ...scope,
    kind: 'CODEX_FEISHU_QA',
    nativeRun: { isNot: null },
    invocation: {
      ...scope.invocation,
      // 旧工具任务不能冒用原生控制。原生写入仍由原消息的同一 Job 取消。
      larkToolOperations: { none: { nativeStep: null } },
      repositoryId: codexSmokeRepositoryId,
      job: {
        capabilityId: { in: [...nativeCapabilityIds] },
        conversationKey: m.invocation.conversationKey,
      },
    },
  } satisfies Prisma.LarkMessageWhereInput;
}

// 先记下入站时可见的原任务与代次。未授权等待用 0 表示，回调后不得把旧取消命令转给新领取。
export async function bindOfficeControl(
  tx: Tx,
  id: string,
  command: LarkTaskControlCommand,
  restricted: boolean,
  parent?: string,
) {
  const m = await tx.larkMessage.findUniqueOrThrow({
    where: { id },
    select: controlSelect,
  });
  const { workspaceId, actorId, conversationKey } = m.invocation;
  const scope = officeTargets(m);
  const native = nativeTargets(m);
  const explicit = !!parent || !!command.publicTaskId;
  // 本人当前会话的命令在入站时确定目标，不能因为排队或切换开关改投给下一条任务。
  const remote = await tx.larkMessage.findMany({
    where: {
      ...native,
      publicTaskId: command.publicTaskId,
      ...(parent
        ? { OR: [{ messageId: parent }, { codexCardMessageId: parent }] }
        : !explicit
          ? {
              invocation: {
                ...native.invocation,
                job: {
                  ...native.invocation.job,
                  status: { in: ['QUEUED', 'RUNNING'] },
                },
              },
            }
          : {}),
    },
    orderBy: { ingressSequence: 'desc' },
    take: 2,
    select: {
      id: true,
      invocation: {
        select: { job: { select: { currentAttemptNumber: true } } },
      },
    },
  });
  const candidates = await tx.larkMessage.findMany({
    where: {
      ...scope,
      publicTaskId: command.publicTaskId,
      ...(parent
        ? {
            OR: [
              { messageId: parent },
              {
                notifications: {
                  some: {
                    workspaceId,
                    kind: 'OFFICE_CARD',
                    version: '1',
                    state: 'SENT',
                    providerMessageId: parent,
                  },
                },
              },
            ],
          }
        : explicit
          ? {}
          : {
              processingState: { in: ['WAITING_OAUTH', 'QUEUED', 'CLAIMED'] },
            }),
    },
    orderBy: { ingressSequence: 'desc' },
    take: 2,
    select: { id: true, officeRun: { select: { generation: true } } },
  });
  if (
    !candidates.length &&
    !remote.length &&
    !explicit &&
    command.action === 'status'
  ) {
    const latest = await tx.larkMessage.findFirst({
      where: {
        OR: [scope, native],
        processingState: { in: ['COMPLETED', 'FAILED', 'UNKNOWN'] },
      },
      orderBy: { ingressSequence: 'desc' },
      select: {
        id: true,
        officeRun: { select: { generation: true } },
        invocation: {
          select: { job: { select: { currentAttemptNumber: true } } },
        },
      },
    });
    if (latest?.invocation.job) remote.push(latest);
    else if (latest) candidates.push(latest);
  }
  if (!candidates.length && !remote.length) return false;
  if (!restricted && !explicit) {
    const other = await tx.larkMessage.findFirst({
      where: {
        appId: m.appId,
        tenantKey: m.tenantKey,
        chatId: m.chatId,
        contextSource: { notIn: [officeReadSource, 'OFFICE_MANAGEMENT'] },
        kind: {
          in: [
            'CHAT',
            'CONVERSATION',
            'PLAN_EXECUTION',
            'REPOSITORY_ANALYSIS',
            'ATTACHMENT',
            'ARTIFACT_CONTROL',
            'GITHUB_AUTOMATION',
          ],
        },
        processingState: {
          in: ['QUEUED', 'CLAIMED', 'WAITING_PR', 'WAITING_ANALYSIS'],
        },
        invocation: { workspaceId, actorId, conversationKey },
        ingressSequence: { lt: m.ingressSequence },
      },
      select: { id: true },
    });
    if (other) {
      if (command.action === 'status') return false;
      return markControl(tx, id, null);
    }
  }
  if (remote.length) {
    const target = remote[0];
    if (candidates.length || remote.length !== 1 || !target?.invocation.job)
      return markControl(tx, id, null);
    await tx.larkMessage.update({
      where: { id, kind: 'TASK_CONTROL' },
      data: {
        contextSource: nativeSource,
        taskControl: {
          update: {
            targetTaskId: target.id,
            targetAttemptNumber: target.invocation.job.currentAttemptNumber,
          },
        },
      },
    });
    return true;
  }
  return markControl(
    tx,
    id,
    candidates.length === 1 ? (candidates[0] ?? null) : null,
  );
}

async function markControl(
  tx: Tx,
  id: string,
  target: { id: string; officeRun: { generation: number } | null } | null,
) {
  await tx.larkMessage.update({
    where: { id, kind: 'TASK_CONTROL' },
    data: {
      contextSource: source,
      taskControl: {
        update: {
          targetTaskId: target?.id,
          targetAttemptNumber: target
            ? (target.officeRun?.generation ?? 0)
            : null,
        },
      },
    },
  });
  return true;
}

export async function applyOfficeControl(
  tx: Tx,
  message: Control,
  command: LarkTaskControlCommand,
) {
  const record = message.taskControl;
  const { workspaceId, sourceEventId } = message.invocation;
  const missing = {
    outcome: 'not_cancellable',
    text: '任务阶段已变化，请引用原问题或状态卡重新查询。',
  };
  if (
    message.contextSource !== source &&
    message.contextSource !== nativeSource
  )
    return command.officeOnly ? missing : null;
  if (
    !record ||
    command.scope !== 'self' ||
    !['status', 'cancel'].includes(command.action) ||
    sourceEventId !==
      [message.appId, message.tenantKey, message.messageId].join(':')
  )
    return missing;
  if (!record.targetTaskId || record.targetAttemptNumber === null)
    return {
      outcome: 'ambiguous',
      text: '当前有多个候选任务，请回复要操作的原问题或状态卡。',
    };
  if (message.contextSource === nativeSource) {
    const target = await tx.larkMessage.findFirst({
      where: {
        ...nativeTargets(message),
        id: record.targetTaskId,
        publicTaskId: command.publicTaskId,
      },
      select: {
        messageId: true,
        finalReply: true,
        invocation: {
          select: {
            sourceEventId: true,
            job: {
              select: { id: true, currentAttemptNumber: true, status: true },
            },
          },
        },
      },
    });
    const job = target?.invocation.job;
    if (
      !target ||
      !job ||
      target.invocation.sourceEventId !==
        [message.appId, message.tenantKey, target.messageId].join(':')
    )
      return missing;
    if (command.action === 'status') {
      const stage =
        target.finalReply === 'UNKNOWN'
          ? '送达状态未确认，不会自动重发。'
          : target.finalReply === 'CLAIMED'
            ? '正在交付回复。'
            : {
                QUEUED: '正在排队。',
                RUNNING: '云端执行中。',
                FAILED: '本次未能完成。',
                CANCELLED: '已取消。',
                COMPLETED: '已完成。',
              }[job.status];
      return { outcome: 'status', text: stage };
    }
    const result = await requestJobCancellationInTransaction(tx, {
      jobId: job.id,
      requestedByActorId: message.invocation.actorId,
      expectedAttemptNumber: record.targetAttemptNumber,
      expectedStatus: job.status,
    });
    const replies = {
      cancelled: '已取消。',
      requested: '已请求取消，尚未确认云端停止。',
      already_requested: '已请求取消，正在等待云端确认。',
      not_cancellable: '任务已进入交付或阶段已变化，无法取消。',
    };
    return { outcome: result.state, text: replies[result.state] };
  }
  // 与接收补充、领取发送权、重派共用原消息锁。活动成员已由任务命令事务锁定。
  await tx.$queryRaw`SELECT id FROM "LarkMessage" WHERE id=${record.targetTaskId} FOR UPDATE`;
  const target = await tx.larkMessage.findFirst({
    where: {
      ...officeTargets(message),
      id: record.targetTaskId,
      publicTaskId: command.publicTaskId,
    },
    select: {
      id: true,
      messageId: true,
      publicTaskId: true,
      cancelledAt: true,
      processingState: true,
      finalReply: true,
      createdAt: true,
      processingFinishedAt: true,
      invocation: { select: { sourceEventId: true } },
      officeRun: {
        select: {
          generation: true,
          phase: true,
          leaseUntil: true,
          createdAt: true,
          deadlineAt: true,
          reason: true,
        },
      },
    },
  });
  if (
    !target ||
    target.invocation.sourceEventId !==
      [message.appId, message.tenantKey, target.messageId].join(':')
  )
    return missing;
  const now = await officeNow(tx);
  const run = target.officeRun;
  const label = `${target.publicTaskId} `;
  if (command.action === 'status') {
    const stage = target.cancelledAt
      ? '已取消'
      : target.finalReply === 'UNKNOWN'
        ? '送达状态未确认，请先核对消息，不会自动重发。'
        : target.processingState === 'UNKNOWN'
          ? '执行结果未确认，已停止。'
          : target.processingState === 'FAILED'
            ? '本次未能完成。'
            : target.processingState === 'COMPLETED'
              ? '已完成。'
              : target.processingState === 'WAITING_OAUTH'
                ? '等待本人授权。'
                : officeStageText(run, now);
    const seconds = Math.max(
      0,
      Math.floor(
        ((target.processingFinishedAt ?? now).getTime() -
          (run?.createdAt ?? target.createdAt).getTime()) /
          1000,
      ),
    );
    return {
      outcome: 'status',
      text: `${label}${stage} 已用 ${seconds} 秒。`,
    };
  }
  if (target.cancelledAt)
    return { outcome: 'cancelled', text: `${label}已取消。` };
  if (
    target.finalReply === 'CLAIMED' ||
    target.finalReply === 'SENT' ||
    target.finalReply === 'UNKNOWN'
  )
    return {
      outcome: 'not_cancellable',
      text: `${label}已进入发送阶段，无法保证撤回。`,
    };
  if (
    (run?.generation ?? 0) !== record.targetAttemptNumber ||
    target.finalReply !== 'PENDING' ||
    !['WAITING_OAUTH', 'QUEUED', 'CLAIMED'].includes(target.processingState)
  )
    return missing;
  await tx.larkMessage.update({
    where: {
      id: target.id,
      processingState: target.processingState,
      finalReply: 'PENDING',
      cancelledAt: null,
    },
    data: {
      processingState: 'FAILED',
      cancelledAt: now,
      processingFinishedAt: now,
      finalReply: 'SKIPPED',
    },
  });
  await closeOfficeRuns(tx, workspaceId, [target.id], 'CANCELLED');
  await queueOfficeTerminal(tx, workspaceId, target.id, 'CANCELLED');
  return { outcome: 'cancelled', text: `${label}已取消。` };
}

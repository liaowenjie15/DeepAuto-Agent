import {
  type CodexFeishuNativeCallback,
  codexFeishuNativeCapabilityId,
  codexFeishuRunAttempt,
  codexSmokeRepositoryId,
  isOfficeReadGrant,
  type NativeClaim,
  type NativeReadReceipt,
} from '@deepauto/contracts';
import {
  type ExecutionRunIdentity,
  nativeControlScope,
  runWorkflowScope,
} from './execution-scope';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import {
  type LarkConnectionOwner,
  larkConnectionKey,
  larkRefreshInProgress,
  officeEnabled,
} from './lark-oauth';

type Action =
  | { action: NativeClaim['action'] | 'check_user' }
  | Omit<NativeReadReceipt, 'attemptId'>
  | { action: 'model'; bytes: number };

// 仅在原运行仍可领取、且正文从未领取时返回此信号。其他冲突和网络未知都禁止重试。
export class NativeCardPending extends Error {}

// 只有本人接口明确返回了其他主体才撤下当前版本的云端资格。失败或新授权不能据此推断为身份不符。
export async function rejectNativeIdentity(
  db: PrismaClient,
  owner: LarkConnectionOwner,
  grantSequence: bigint,
) {
  await db.$transaction(async (tx) => {
    const { count } = await tx.larkUserConnection.updateMany({
      where: {
        ...larkConnectionKey(owner),
        openId: owner.expectedOpenId,
        officeRead: true,
        grantSequence,
        nativeReadVerified: true,
      },
      data: { nativeReadVerified: false },
    });
    if (count === 1)
      await tx.auditEvent.create({
        data: {
          workspaceId: owner.workspaceId,
          actorId: owner.actorId,
          action: 'lark.native.identity_mismatch',
          metadata: { officeRead: true, nativeReadVerified: false },
        },
      });
  });
}

async function lockNativeRun(
  tx: Prisma.TransactionClient,
  run: ExecutionRunIdentity,
  executionId: string,
  attemptId: string,
  mode: 'action' | 'control' | 'stopped',
) {
  const scope = run.feishu;
  if (!scope?.native || run.externalRunAttempt !== codexFeishuRunAttempt)
    return null;
  const { workspaceId, appId, tenantKey } = scope;
  // 飞书控制命令先锁成员再锁 Job。领取按相同次序，防止与并发取消互相等待。
  const [owner] = await tx.$queryRaw<{ id: string; larkOpenId: string }[]>`
      SELECT a.id, a."larkOpenId"
      FROM "WorkspaceMember" a JOIN "WorkspaceRepository" r ON r."workspaceId"=a."workspaceId"
      JOIN "Invocation" i ON i."workspaceId"=a."workspaceId" AND i."actorId"=a.id
      JOIN "Job" j ON j."invocationId"=i.id
      JOIN "JobAttempt" t ON t."jobId"=j.id
      WHERE a."workspaceId"=${workspaceId} AND a.active AND a."larkOpenId" IS NOT NULL
        AND r.enabled AND r."providerRepositoryId"=${codexSmokeRepositoryId}
        AND t.id=${attemptId} AND j."capabilityId"=${codexFeishuNativeCapabilityId}
      FOR SHARE OF a,r`;
  if (!owner) return null;
  const [lock] = await tx.$queryRaw<{ id: string }[]>`
      SELECT j.id FROM "Job" j JOIN "JobAttempt" a ON a."jobId"=j.id
      JOIN "Execution" e ON e."attemptId"=a.id
      WHERE e.id=${executionId} AND a.id=${attemptId} AND j."status"='RUNNING'
        AND e."externalRunId"=${run.externalRunId} AND e."externalRunAttempt"=${run.externalRunAttempt}
        AND e."capabilityId"=${codexFeishuNativeCapabilityId}
        AND j."currentAttemptNumber"=a.number
      FOR UPDATE OF j`;
  if (!lock) return null;
  const now = new Date();
  const execution = await tx.execution.findFirst({
    where: {
      id: executionId,
      attemptId,
      status: 'RUNNING',
      bootstrapUsedAt: { not: null },
      externalRunId: run.externalRunId,
      externalRunAttempt: run.externalRunAttempt,
      callbackClaim: { usedAt: null, expiresAt: { gt: now } },
      AND: [
        mode === 'action'
          ? runWorkflowScope(run)
          : nativeControlScope(run, mode),
      ],
      attempt: {
        status: 'RUNNING',
        job: {
          id: lock.id,
          invocation: { anchor: 'MESSAGE' },
          status: 'RUNNING',
          cancelledAt: null,
        },
      },
    },
    select: {
      cancellationRequest: { select: { id: true } },
      attempt: {
        select: {
          job: {
            select: {
              conversationKey: true,
              invocation: {
                select: {
                  actorId: true,
                  sourceEventId: true,
                  conversationKey: true,
                  larkMessage: {
                    select: {
                      id: true,
                      senderOpenId: true,
                      chatId: true,
                      chatType: true,
                      messageId: true,
                      officeReplyTo: true,
                      codexEffort: true,
                      codexCardDelivery: true,
                      codexCardMessageId: true,
                      finalReply: true,
                      nativeRun: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  const job = execution?.attempt.job;
  const message = job?.invocation.larkMessage;
  const state = message?.nativeRun;
  if (
    !execution ||
    !job ||
    !message ||
    !state ||
    !message.codexEffort ||
    (state.deadlineAt <= now && !execution.cancellationRequest) ||
    message.finalReply !== 'PENDING' ||
    job.invocation.sourceEventId !==
      [appId, tenantKey, message.messageId].join(':') ||
    job.conversationKey !== job.invocation.conversationKey
  )
    return null;
  const prefix = ['feishu', appId, tenantKey, message.chatId, ''].join(':');
  const thread = job.conversationKey.slice(prefix.length);
  if (
    !job.conversationKey.startsWith(prefix) ||
    !thread ||
    (message.chatType === 'P2P'
      ? thread !== 'direct'
      : !/^om[t]?_[\w-]+$/.test(thread))
  )
    return null;
  const { actorId } = job.invocation;
  const expectedOpenId = message.senderOpenId;
  if (owner.id !== actorId || owner.larkOpenId !== expectedOpenId) return null;
  return {
    now,
    workspaceId,
    appId,
    tenantKey,
    actorId,
    expectedOpenId,
    thread,
    jobId: lock.id,
    message,
    state,
    stopping: Boolean(execution.cancellationRequest),
  };
}

export async function nativeControl(
  db: PrismaClient,
  run: ExecutionRunIdentity,
  executionId: string,
  attemptId: string,
) {
  return db.$transaction(async (tx) => {
    const bound = await lockNativeRun(
      tx,
      run,
      executionId,
      attemptId,
      'control',
    );
    if (!bound) return null;
    return bound.stopping ? 'stop' : 'continue';
  });
}

export async function confirmNativeStop(
  tx: Prisma.TransactionClient,
  run: ExecutionRunIdentity,
  executionId: string,
  attemptId: string,
) {
  const bound = await lockNativeRun(tx, run, executionId, attemptId, 'stopped');
  return bound?.stopping === true;
}

// 与取消和回调共用 Job 锁。网络访问在事务外，凭据刷新后按原运行和授权版本再核验。
export async function prepareNativeAction(
  db: PrismaClient,
  run: ExecutionRunIdentity,
  executionId: string,
  attemptId: string,
  operation: Action,
) {
  const { action } = operation;
  return db.$transaction(async (tx) => {
    const bound = await lockNativeRun(
      tx,
      run,
      executionId,
      attemptId,
      'action',
    );
    if (!bound) throw new Error('NATIVE_EXECUTION_DENIED');
    const {
      now,
      workspaceId,
      appId,
      tenantKey,
      actorId,
      expectedOpenId,
      thread,
      jobId,
      message,
      state,
    } = bound;

    const user = action === 'user' || action === 'check_user';
    const privateOnly = state.privateOnly || user;
    const key = { workspaceId, actorId, tenantKey, appId };
    let grant: bigint | undefined;
    if (user || state.userRead) {
      if (state.grant && (await officeEnabled(tx, key))) {
        const [connection] = await tx.$queryRaw<
          { scopes: string[]; refreshUncertainAt: Date | null }[]
        >`
          SELECT scopes, "refreshUncertainAt" FROM "LarkUserConnection" WHERE "workspaceId"=${workspaceId} AND "actorId"=${actorId}
            AND "appId"=${appId} AND "tenantKey"=${tenantKey} AND "openId"=${expectedOpenId}
            AND "grantSequence"=${state.grant} AND "officeRead" AND "nativeReadVerified"
            AND "refreshExpiresAt" > ${now}
          FOR SHARE`;
        if (
          connection &&
          isOfficeReadGrant(connection.scopes) &&
          // 只有首次领取可在事务外等待同一授权的刷新。真正发放和交付时必须重新核对已提交结果。
          (!connection.refreshUncertainAt ||
            (action === 'user' &&
              larkRefreshInProgress(connection.refreshUncertainAt)))
        )
          grant = state.grant;
      }
      if (!grant && state.userRead)
        throw new Error('NATIVE_AUTHORIZATION_CHANGED');
    }
    // 用请求字节保守预留输入上界，输出限制直接发给模型。拒绝时不退还未知耗用。
    const bytes = operation.action === 'model' ? operation.bytes : 0;
    const output =
      operation.action === 'model' ? Math.min(state.outputLeft, 4096) : 0;
    const count = action === 'model' || action === 'user' || action === 'bot';
    if (
      (count && state.stepsLeft < 1) ||
      (operation.action === 'model' &&
        (!Number.isSafeInteger(bytes) ||
          bytes <= 0 ||
          bytes > state.inputLeft ||
          output < 1))
    )
      throw new Error('NATIVE_BUDGET_EXHAUSTED');
    if (action === 'delivery') {
      if (
        message.codexCardDelivery === 'PENDING' ||
        message.codexCardDelivery === 'CLAIMED'
      )
        throw new NativeCardPending();
      const claimed = await tx.larkMessage.updateMany({
        where: {
          id: message.id,
          finalReply: 'PENDING',
          cancelledAt: null,
          finalText: null,
          codexCardDelivery: message.codexCardDelivery,
          codexCardMessageId: message.codexCardMessageId,
        },
        data: {
          finalReply: 'CLAIMED',
          finalReplyAt: now,
          ...(message.codexCardDelivery === 'SENT' && {
            codexCardDelivery: 'CLAIMED',
            codexCardClaimedAt: now,
          }),
        },
      });
      if (claimed.count !== 1) throw new Error('NATIVE_DELIVERY_UNAVAILABLE');
    }
    if (user || count)
      await tx.larkNativeRun.update({
        where: { messageId: message.id },
        data: {
          privateOnly,
          userRead:
            state.userRead || (action === 'check_user' && Boolean(grant)),
          stepsLeft: { decrement: count ? 1 : 0 },
          inputLeft: { decrement: bytes },
          outputLeft: { decrement: output },
        },
      });
    // 身份由本次运行实际签发的审计推导。派生的唯一键令同一次领取只能结算一次。
    let issued: { id: string; action: string } | null = null;
    if (operation.action === 'read_finished') {
      issued = await tx.auditEvent.findFirst({
        where: {
          id: operation.readId,
          workspaceId,
          actorId,
          jobId,
          attemptId,
          OR: [
            { action: 'lark.native.bot' },
            {
              action: 'lark.native.check_user',
              metadata: { path: ['authorized'], equals: true },
            },
          ],
        },
        select: { id: true, action: true },
      });
      if (!issued) throw new Error('NATIVE_READ_UNBOUND');
    }
    const audit = await tx.auditEvent.create({
      data: {
        ...(issued && { id: `native-read:${issued.id}` }),
        workspaceId,
        actorId,
        jobId,
        attemptId,
        action: `lark.native.${action}`,
        metadata: {
          privateOnly,
          ...(user && { authorized: Boolean(grant) }),
          ...(bytes && { bytes, output }),
          ...(operation.action === 'read_finished' &&
            issued && {
              identity: issued.action === 'lark.native.bot' ? 'bot' : 'user',
              command: operation.command,
              elapsedMs: operation.elapsedMs,
              outcome: operation.outcome,
            }),
        },
      },
      select: { id: true },
    });
    return {
      ...key,
      auditId: audit.id,
      expectedOpenId,
      grant,
      privateOnly,
      output,
      effort: message.codexEffort,
      messageId: message.messageId,
      chatId: message.chatId,
      chatType: message.chatType,
      parentId: message.officeReplyTo,
      thread,
      cardId:
        message.codexCardDelivery === 'SENT'
          ? message.codexCardMessageId
          : null,
      cardPending: ['PENDING', 'CLAIMED'].includes(message.codexCardDelivery),
      deadline: state.deadlineAt.getTime(),
    };
  });
}

// 终态和回执在同一事务内提交。已领取后丢失回调只能记未知，不能回到待发送。
export async function settleNativeDelivery(
  tx: Prisma.TransactionClient,
  jobId: string,
  now: Date,
  receipt?: CodexFeishuNativeCallback['result'],
) {
  const message = await tx.larkMessage.findFirst({
    where: {
      invocation: {
        job: { id: jobId, capabilityId: codexFeishuNativeCapabilityId },
      },
      // 派发前若准入记录缺失，仍要关闭待发送消息。回调和运行中的任务必须有原准入。
      OR: [
        { nativeRun: { isNot: null } },
        ...(!receipt
          ? [
              {
                invocation: {
                  job: { status: 'FAILED' as const, currentAttemptNumber: 0 },
                },
                finalReply: 'PENDING' as const,
              },
            ]
          : []),
      ],
      kind: 'CODEX_FEISHU_QA',
      finalText: null,
    },
    select: {
      id: true,
      finalReply: true,
      codexCardDelivery: true,
      codexCardMessageId: true,
    },
  });
  if (!message) return false;
  const claimed = message.finalReply === 'CLAIMED';
  if (!claimed && message.finalReply !== 'PENDING') return false;
  const delivered = receipt?.status === 'COMPLETED';
  const cardClaim =
    claimed &&
    message.codexCardDelivery === 'CLAIMED' &&
    Boolean(message.codexCardMessageId);
  if (
    receipt &&
    ((delivered || receipt.status === 'UNKNOWN') !== claimed ||
      (delivered && (receipt.card === 'UNAVAILABLE') !== !cardClaim))
  )
    return false;
  const updated = await tx.larkMessage.updateMany({
    where: {
      id: message.id,
      finalReply: message.finalReply,
      ...(cardClaim && { codexCardDelivery: 'CLAIMED' }),
    },
    data: {
      finalReply: delivered ? 'SENT' : claimed ? 'UNKNOWN' : 'SKIPPED',
      finalReplyAt: now,
      finalReplyMessageId: delivered ? receipt.messageId : null,
      processingState: delivered ? 'COMPLETED' : claimed ? 'UNKNOWN' : 'FAILED',
      processingFinishedAt: now,
      ...(cardClaim &&
        (delivered && receipt.card === 'UPDATED'
          ? { codexCardDelivery: 'SENT', codexCardStage: 'COMPLETED' }
          : { codexCardDelivery: 'UNKNOWN' })),
    },
  });
  return updated.count === 1;
}

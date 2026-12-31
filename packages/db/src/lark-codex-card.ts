import {
  codexFeishuOfficeCapabilityId,
  codexFeishuQuestionIds,
  codexFeishuRunAttempt,
  codexSmokeRepositoryId,
  isNativeCapability,
  nativeCapabilityIds,
} from '@deepauto/contracts';
import type {
  LarkCodexCardStage,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';

type LarkScope = { appId: string; tenantKey: string; workspaceId: string };

const codexCapabilityIds = [
  ...codexFeishuQuestionIds,
  ...nativeCapabilityIds,
  codexFeishuOfficeCapabilityId,
];
const codexJobWhere = { capabilityId: { in: codexCapabilityIds } };
const terminalJobStatuses = ['COMPLETED', 'FAILED', 'CANCELLED'] as const;

export function larkCodexMessageWhere(scope: LarkScope) {
  return {
    appId: scope.appId,
    tenantKey: scope.tenantKey,
    kind: { in: ['CODEX_FEISHU_QA', 'CODEX_FEISHU_OFFICE'] },
    invocation: {
      source: 'FEISHU',
      workspaceId: scope.workspaceId,
      repositoryId: codexSmokeRepositoryId,
      job: { is: codexJobWhere },
    },
  } satisfies Prisma.LarkMessageWhereInput;
}

export function terminalLarkCodexJobs() {
  return { ...codexJobWhere, status: { in: [...terminalJobStatuses] } };
}

// 轮询与实际领取共用判断。仅绑定且完成首次领取的运行可以更新进度。
function runningCard(
  native: boolean,
  number?: number,
): Prisma.LarkMessageWhereInput {
  const now = new Date();
  const job = native
    ? { capabilityId: { in: [...nativeCapabilityIds] } }
    : {
        capabilityId: {
          in: [...codexFeishuQuestionIds, codexFeishuOfficeCapabilityId],
        },
      };
  return {
    ...(native
      ? {
          nativeRun: {
            is: { workflowSha: { not: null }, deadlineAt: { gt: now } },
          },
          finalReply: 'PENDING',
          cancelledAt: null,
        }
      : { nativeRun: { is: null } }),
    invocation: {
      job: {
        is: {
          ...job,
          status: 'RUNNING',
          currentAttemptNumber: number,
          cancelledAt: null,
          attempts: {
            some: {
              number,
              status: 'RUNNING',
              execution: {
                is: {
                  ...job,
                  status: 'RUNNING',
                  externalRunId: { not: null },
                  bootstrapUsedAt: { not: null },
                  ...(native && {
                    externalRunAttempt: codexFeishuRunAttempt,
                    callbackClaim: { usedAt: null, expiresAt: { gt: now } },
                    cancellationRequest: { is: null },
                  }),
                },
              },
            },
          },
        },
      },
    },
  };
}

export async function listPendingLarkCodexCards(
  prisma: PrismaClient,
  scope: LarkScope,
) {
  const where = larkCodexMessageWhere(scope);
  const initial = {
    codexCardDelivery: 'PENDING',
    codexCardMessageId: null,
  } as const;
  const queued = {
    codexCardDelivery: 'SENT',
    codexCardMessageId: { not: null },
    codexCardStage: 'QUEUED',
  } as const;
  const terminal = { invocation: { job: { is: terminalLarkCodexJobs() } } };
  const messages = await prisma.larkMessage.findMany({
    where: {
      ...where,
      OR: [
        {
          ...initial,
          OR: [
            { nativeRun: { is: null } },
            { nativeRun: { is: { workflowSha: null } } },
            terminal,
          ],
        },
        { ...queued, ...runningCard(false) },
        { ...runningCard(true), OR: [initial, queued] },
        {
          codexCardDelivery: 'SENT',
          codexCardMessageId: { not: null },
          codexCardStage: { in: ['QUEUED', 'RUNNING'] },
          ...terminal,
        },
      ],
    },
    orderBy: { ingressSequence: 'asc' },
    take: 20,
    select: {
      id: true,
      kind: true,
      invocationId: true,
      appId: true,
      tenantKey: true,
      chatId: true,
      chatType: true,
      messageId: true,
      senderOpenId: true,
      codexCardStage: true,
      finalReply: true,
      codexCardMessageId: true,
      codexCardDelivery: true,
      nativeRun: { select: { workflowSha: true } },
      invocation: {
        select: {
          actorId: true,
          larkToolOperations: {
            where: { nativeStep: { not: null }, nativeIssuedAt: { not: null } },
            orderBy: { nativeStep: 'desc' },
            take: 1,
            select: { state: true },
          },
          job: {
            select: {
              id: true,
              capabilityId: true,
              currentAttemptNumber: true,
              status: true,
              attempts: {
                orderBy: { number: 'desc' },
                take: 1,
                select: {
                  number: true,
                  status: true,
                  execution: { select: { status: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  return messages.filter((message) => {
    const job = message.invocation.job;
    if (
      job?.status !== 'RUNNING' ||
      (message.codexCardDelivery !== 'SENT' && !message.nativeRun?.workflowSha)
    )
      return true;
    const latest = job.attempts[0];
    return (
      latest?.number === job.currentAttemptNumber &&
      latest.status === 'RUNNING' &&
      latest.execution?.status === 'RUNNING'
    );
  });
}

export async function claimLarkCodexCard(
  prisma: PrismaClient,
  scope: LarkScope,
  candidate: Awaited<ReturnType<typeof listPendingLarkCodexCards>>[number],
): Promise<Date | null> {
  const job = candidate.invocation.job;
  if (
    !job ||
    (candidate.codexCardDelivery !== 'PENDING' &&
      candidate.codexCardDelivery !== 'SENT') ||
    (candidate.codexCardDelivery === 'SENT') !==
      Boolean(candidate.codexCardMessageId)
  )
    return null;
  const native = isNativeCapability(job.capabilityId);
  return prisma.$transaction(async (tx) => {
    // 取消、回调和 Runner 正文领取均先锁 Job。取锁后用新语句重读，不能依赖轮询时的快照。
    const [current] = await tx.$queryRaw<{ id: string }[]>`
      SELECT j.id FROM "Job" j JOIN "Invocation" i ON i.id=j."invocationId"
      WHERE j.id=${job.id} AND i."workspaceId"=${scope.workspaceId}
        AND j."currentAttemptNumber"=${job.currentAttemptNumber} FOR UPDATE OF j`;
    if (!current) return null;
    const now = new Date();
    const claimed = await tx.larkMessage.updateMany({
      where: {
        ...larkCodexMessageWhere(scope),
        id: candidate.id,
        codexCardDelivery: candidate.codexCardDelivery,
        codexCardStage: candidate.codexCardStage,
        codexCardMessageId: candidate.codexCardMessageId,
        ...(native && { finalReply: { not: 'CLAIMED' } }),
        AND: [
          {
            invocation: {
              job: {
                id: job.id,
                capabilityId: job.capabilityId,
                status: job.status,
              },
            },
          },
          ...(job.status !== 'RUNNING'
            ? []
            : candidate.codexCardDelivery === 'SENT' ||
                candidate.nativeRun?.workflowSha
              ? [runningCard(native, job.currentAttemptNumber)]
              : native
                ? [{ nativeRun: { is: { workflowSha: null } } }]
                : []),
        ],
      },
      data: { codexCardDelivery: 'CLAIMED', codexCardClaimedAt: now },
    });
    return claimed.count === 1 ? now : null;
  });
}

export async function finishLarkCodexCard(
  prisma: PrismaClient,
  scope: LarkScope,
  input: {
    id: string;
    claimedAt: Date;
    stage: LarkCodexCardStage;
    messageId?: string;
  },
): Promise<void> {
  await prisma.larkMessage.updateMany({
    where: {
      ...larkCodexMessageWhere(scope),
      id: input.id,
      codexCardDelivery: 'CLAIMED',
      codexCardClaimedAt: input.claimedAt,
      OR: [{ nativeRun: { is: null } }, { finalReply: { not: 'CLAIMED' } }],
    },
    data: input.messageId
      ? {
          codexCardDelivery: 'SENT',
          codexCardMessageId: input.messageId,
          codexCardStage: input.stage,
        }
      : { codexCardDelivery: 'UNKNOWN' },
  });
}

export async function markStaleLarkCodexCardsUnknown(
  prisma: PrismaClient,
  scope: LarkScope,
  before: Date,
): Promise<void> {
  await prisma.larkMessage.updateMany({
    where: {
      ...larkCodexMessageWhere(scope),
      codexCardDelivery: 'CLAIMED',
      codexCardClaimedAt: { lt: before },
      // Runner 已同时领取正文与更新权时，两者只能由同一份回执或原执行对账结算。
      OR: [{ nativeRun: { is: null } }, { finalReply: { not: 'CLAIMED' } }],
    },
    data: { codexCardDelivery: 'UNKNOWN' },
  });
}

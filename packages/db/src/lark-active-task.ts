import { isDeepStrictEqual } from 'node:util';
import {
  codexFeishuAgentCapabilityId,
  codexFeishuCapabilityId,
  type codexFeishuQuestionIds,
  codexFeishuRunAttempt,
  codexSmokeRepositoryId,
  defaultExecutionCapabilityId,
  isCurrentRepositoryAnalysisBudget,
  isFeishuQuestionCapability,
  officeReadSource,
  resolveStoredExecution,
} from '@deepauto/contracts';
import type {
  CodexSupplementPhase,
  LarkChatType,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import {
  developmentTargetSelect,
  matchesDevelopmentTarget,
} from './github-automation';
import { authorizeLarkFeedback, type LarkFeedbackScope } from './lark-feedback';
import {
  analysisHash,
  analysisPolicyVersion,
} from './lark-repository-analysis';

type Input = LarkFeedbackScope & {
  invocationId: string;
  larkMessageId: string;
  actorId: string;
  conversationKey: string;
  senderOpenId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  messageId: string;
  rootMessageId?: string;
  parentMessageId?: string;
  codexPilot?: { memberId: string; groupChatId: string };
  repository?: {
    repository: string;
    repositoryId: string;
    readPermission(identity: {
      repository: string;
      repositoryId: string;
      githubUserId: string;
      githubLogin: string;
    }): Promise<'write' | 'maintain' | 'admin' | null>;
  };
};

export type AnalysisRepository = Pick<
  NonNullable<Input['repository']>,
  'repository' | 'repositoryId'
>;
export type CodeReply = AnalysisRepository & {
  // URL 仅用于比较目标，后续只传递去除该链接的开发细节。
  link?:
    | {
        repository: string;
        pullRequestNumber: number | null;
        instruction: string;
      }
    | 'invalid';
  reserve?: boolean;
  only?: boolean;
};
type TargetScope = Omit<Input, 'repository'> & {
  repository?: AnalysisRepository;
};

type Round = {
  jobId: string;
  attemptId: string;
  attemptNumber: number;
  executionId: string;
};
type Append = {
  kind: 'APPEND';
  reason: 'REPLY' | 'THREAD';
  targetInvocationId: string;
  targetMessageId: string;
  round: Round | null;
  binding?: { id: string; version: number };
  code?: 'SAME' | 'DIFFERENT';
  office?: true;
};
export type LarkActiveTaskDecision =
  | Append
  | { kind: 'NEW'; reason: 'NO_REPLY' | 'NO_ACTIVE_TASK' }
  | { kind: 'AMBIGUOUS'; reason: 'MULTIPLE_TARGETS' }
  | { kind: 'DENIED'; reason: 'CODE_CLOSED' | 'CODE_PERMISSION' }
  | {
      kind: 'DENIED';
      reason: 'SCOPE' | 'PERMISSION' | 'BINDING' | 'CANCELLING' | 'CHANGED';
    };

const policy = {
  capabilityId: true,
  capabilityPolicyHash: true,
  capabilityPolicy: true,
} as const;

// 只读定位和授权事实，不加载聊天原文、执行指令、报告或回调凭据。
const targetSelect = {
  id: true,
  messageId: true,
  invocationId: true,
  senderOpenId: true,
  kind: true,
  contextSource: true,
  acceptingSupplements: true,
  processingState: true,
  processingStartedAt: true,
  processingFinishedAt: true,
  cancelledAt: true,
  invocation: {
    select: {
      actorId: true,
      sourceEventId: true,
      conversationKey: true,
      repositoryId: true,
      githubAutomationRequest: { select: developmentTargetSelect },
      job: {
        select: {
          ...policy,
          id: true,
          conversationKey: true,
          status: true,
          currentAttemptNumber: true,
          cancelledAt: true,
          planConfirmation: {
            select: { confirmationInvocationId: true, actorId: true },
          },
          repositoryAnalysis: {
            select: {
              workspaceId: true,
              actorId: true,
              appId: true,
              tenantKey: true,
              senderOpenId: true,
              conversationKey: true,
              repositoryId: true,
              repository: true,
              feedbackAuthorizationId: true,
              supplementPhase: true,
              startedAt: true,
              budget: true,
              budgetHash: true,
              policyVersion: true,
              finishedAt: true,
              resultStatus: true,
            },
          },
          attempts: {
            where: {
              OR: [
                { status: 'RUNNING', finishedAt: null },
                // 明确回复已关窗的问答，也不能把补充改投同话题的其他任务。
                { execution: { is: { codexSupplementPhase: { not: null } } } },
                { execution: { is: { codeSupplementPhase: { not: null } } } },
              ],
            },
            orderBy: { number: 'desc' },
            take: 2,
            select: {
              id: true,
              number: true,
              execution: {
                select: {
                  ...policy,
                  id: true,
                  codexSupplementPhase: true,
                  codeSupplementPhase: true,
                  status: true,
                  finishedAt: true,
                  externalRunId: true,
                  externalRunAttempt: true,
                  bootstrapUsedAt: true,
                  remoteObservedAt: true,
                  remoteActive: true,
                  cancellationRequest: { select: { status: true } },
                  callbackClaim: { select: { usedAt: true, expiresAt: true } },
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.LarkMessageSelect;

type Target = Prisma.LarkMessageGetPayload<{ select: typeof targetSelect }>;
type Transaction = Prisma.TransactionClient;
const taskKinds = [
  'CHAT',
  'CONVERSATION',
  'FEEDBACK',
  'CODEX_FEISHU_QA',
  'PLAN_EXECUTION',
  'GITHUB_AUTOMATION',
  'REPOSITORY_ANALYSIS',
] satisfies Target['kind'][];

async function locate(tx: Transaction, input: Input, ingressSequence: bigint) {
  const { appId, tenantKey, workspaceId, chatId, parentMessageId } = input;
  const direct = input.chatType === 'p2p';
  const scope = {
    appId,
    tenantKey,
    chatId,
    chatType: direct ? 'P2P' : 'GROUP',
    ingressSequence: { lt: ingressSequence },
    ...(direct && { senderOpenId: input.senderOpenId }),
    invocation: {
      source: 'FEISHU',
      anchor: 'MESSAGE',
      workspaceId,
      larkDocComment: { is: null },
      ...(direct && { actorId: input.actorId }),
    },
  } satisfies Prisma.LarkMessageWhereInput;

  // 先查明确对象，包括已结束的任务。不能把回复旧卡片的消息改投给同话题的新任务。
  if (parentMessageId) {
    // 进度和方案回执目前是文本，只有群话题用它们定位。私聊只认本人原消息或关联卡片。
    const anchors: Prisma.LarkMessageWhereInput[] = [
      { messageId: parentMessageId },
      { codexCardMessageId: parentMessageId },
    ];
    if (direct)
      anchors.push({
        contextSource: officeReadSource,
        notifications: {
          some: {
            workspaceId,
            kind: 'OFFICE_CARD',
            version: '1',
            state: 'SENT',
            providerMessageId: parentMessageId,
          },
        },
      });
    if (!direct)
      anchors.push(
        {
          notifications: {
            some: { workspaceId, providerMessageId: parentMessageId },
          },
        },
        {
          taskControl: {
            is: { workspaceId, receiptMessageId: parentMessageId },
          },
        },
      );
    const replies = await tx.larkMessage.findMany({
      where: { ...scope, OR: anchors },
      select: {
        ...targetSelect,
        supplementTargetId: true,
        supplementExecutionId: true,
        codexCardMessageId: true,
        codexCardDelivery: true,
        notifications: {
          where: { workspaceId, providerMessageId: parentMessageId },
          select: { state: true },
        },
        taskControl: {
          select: {
            workspaceId: true,
            actorId: true,
            action: true,
            outcome: true,
            receiptState: true,
            receiptMessageId: true,
          },
        },
      },
      take: 2,
    });
    // 卡片更新时可能短暂处于 CLAIMED。能定位到旧任务但无法确认已发送时，不再按话题选择。
    const [reply] = replies;
    // 群里可以继续回复上一条补充，只沿用已落库的原目标。私聊仍只认本人原消息或卡片。
    if (!direct && replies.length === 1 && reply?.kind === 'SUPPLEMENT') {
      if (
        !reply.supplementTargetId ||
        reply.messageId !== parentMessageId ||
        reply.invocation.conversationKey !== input.conversationKey
      )
        return null;
      const original = await tx.larkMessage.findFirst({
        where: {
          ...scope,
          id: reply.supplementTargetId,
          kind: reply.supplementExecutionId
            ? {
                in: [
                  'CODEX_FEISHU_QA',
                  'REPOSITORY_ANALYSIS',
                  'CHAT',
                  'PLAN_EXECUTION',
                  'GITHUB_AUTOMATION',
                ],
              }
            : { in: ['CHAT', 'CONVERSATION'] },
          invocation: {
            ...scope.invocation,
            conversationKey: input.conversationKey,
          },
        },
        select: targetSelect,
      });
      if (
        reply.supplementExecutionId &&
        original?.invocation.job?.attempts[0]?.execution?.id !==
          reply.supplementExecutionId
      )
        return null;
      return original
        ? { targets: [original], reason: 'REPLY' as const }
        : null;
    }
    if (replies.length === 1 && reply && reply.messageId !== parentMessageId) {
      const receipt = reply.taskControl;
      const sent =
        (reply.kind === 'CODEX_FEISHU_QA' &&
          reply.codexCardMessageId === parentMessageId &&
          reply.codexCardDelivery === 'SENT') ||
        reply.notifications.some(({ state }) => state === 'SENT') ||
        (reply.kind === 'PLAN_EXECUTION' &&
          receipt?.workspaceId === workspaceId &&
          receipt.actorId === reply.invocation.actorId &&
          receipt.action === 'execute' &&
          receipt.outcome === 'queued' &&
          receipt.receiptState === 'SENT' &&
          receipt.receiptMessageId === parentMessageId);
      if (!sent) return null;
    }
    if (direct || replies.length)
      return { targets: replies, reason: 'REPLY' as const };
  }

  const targets = await tx.larkMessage.findMany({
    where: {
      ...scope,
      invocation: {
        ...scope.invocation,
        conversationKey: input.conversationKey,
      },
      kind: { in: taskKinds },
      cancelledAt: null,
      OR: [
        {
          invocation: { job: { is: { status: 'RUNNING', cancelledAt: null } } },
        },
        {
          processingState: {
            in: ['CLAIMED', 'WAITING_PR', 'WAITING_ANALYSIS', 'UNKNOWN'],
          },
          invocation: { job: { is: null } },
        },
      ],
    },
    select: targetSelect,
    take: 2,
  });
  return { targets, reason: 'THREAD' as const };
}

type Job = NonNullable<Target['invocation']['job']>;

function matchesCapability(
  input: TargetScope,
  target: Target,
  job: Job,
  now: Date,
) {
  const { actorId, repositoryId } = target.invocation;
  const { planConfirmation: plan, repositoryAnalysis: analysis } = job;
  switch (job.capabilityId) {
    case codexFeishuAgentCapabilityId:
    case codexFeishuCapabilityId:
      return (
        !plan &&
        !analysis &&
        target.kind === 'CODEX_FEISHU_QA' &&
        repositoryId === codexSmokeRepositoryId &&
        input.codexPilot?.memberId === actorId &&
        (input.chatType === 'p2p'
          ? actorId === input.actorId
          : input.codexPilot.groupChatId === input.chatId)
      );
    case defaultExecutionCapabilityId:
      return (
        !analysis &&
        ['CLAIMED', 'WAITING_PR'].includes(target.processingState) &&
        ((target.kind === 'GITHUB_AUTOMATION' &&
          input.chatType === 'group' &&
          !plan &&
          !!target.invocation.githubAutomationRequest?.developmentBaseSha) ||
          (target.kind === 'CHAT' && !plan) ||
          (target.kind === 'PLAN_EXECUTION' &&
            plan?.confirmationInvocationId === target.invocationId &&
            plan.actorId === actorId))
      );
    case 'repository.analyze.v1':
      return (
        !plan &&
        target.kind === 'REPOSITORY_ANALYSIS' &&
        ['CLAIMED', 'WAITING_ANALYSIS'].includes(target.processingState) &&
        analysis?.workspaceId === input.workspaceId &&
        analysis.actorId === actorId &&
        analysis.conversationKey === input.conversationKey &&
        analysis.appId === input.appId &&
        analysis.tenantKey === input.tenantKey &&
        analysis.senderOpenId === target.senderOpenId &&
        analysis.repositoryId === repositoryId &&
        analysis.repository === input.repository?.repository &&
        Boolean(analysis.feedbackAuthorizationId) ===
          (target.contextSource === 'FEEDBACK') &&
        analysis.policyVersion === analysisPolicyVersion &&
        isCurrentRepositoryAnalysisBudget(analysis.budget) &&
        analysis.budgetHash === analysisHash(analysis.budget) &&
        (!analysis.startedAt ||
          now.getTime() <=
            analysis.startedAt.getTime() +
              analysis.budget.timeoutSeconds * 1000) &&
        !analysis.finishedAt &&
        !analysis.resultStatus
      );
    default:
      return false;
  }
}

type Verification = {
  kind: 'VERIFY';
  decision: Append;
  runId: bigint;
  runAttempt: number;
  bindingId: string;
  version: number;
  identity: Parameters<NonNullable<Input['repository']>['readPermission']>[0];
};

const noTask = { kind: 'NEW', reason: 'NO_ACTIVE_TASK' } as const;
const unbound = { kind: 'DENIED', reason: 'BINDING' } as const;
const denied = { kind: 'DENIED', reason: 'PERMISSION' } as const;

async function inspectTarget(
  tx: Transaction,
  input: TargetScope,
  target: Target,
  reason: Append['reason'],
): Promise<LarkActiveTaskDecision | Verification> {
  const { actorId, conversationKey, repositoryId, job, sourceEventId } =
    target.invocation;
  if (
    conversationKey !== input.conversationKey ||
    (target.invocation.githubAutomationRequest &&
      (target.kind !== 'GITHUB_AUTOMATION' ||
        target.invocation.githubAutomationRequest.repository !==
          input.repository?.repository ||
        !matchesDevelopmentTarget(target.invocation.githubAutomationRequest, {
          invocationId: target.invocationId,
          messageId: target.id,
          workspaceId: input.workspaceId,
          actorId,
          repositoryId,
        }))) ||
    sourceEventId !== `${input.appId}:${input.tenantKey}:${target.messageId}` ||
    (input.chatType === 'p2p' && actorId !== input.actorId)
  )
    return { kind: 'DENIED', reason: 'SCOPE' };
  if (target.processingState === 'UNKNOWN')
    throw new Error('LARK_ACTIVE_TASK_STATE_UNKNOWN');
  if (
    target.cancelledAt ||
    job?.cancelledAt ||
    (job && job.status !== 'RUNNING')
  )
    return noTask;
  if (
    target.processingFinishedAt ||
    ['COMPLETED', 'FAILED', 'RECORDED'].includes(target.processingState)
  )
    return job ? unbound : noTask;
  if (!job && target.processingState === 'QUEUED')
    return target.kind === 'CODEX_FEISHU_QA' ? unbound : noTask;

  if (target.contextSource === 'FEEDBACK') {
    if (!(await authorizeLarkFeedback(tx, input, target.id))) return denied;
  } else if (
    target.kind === 'FEEDBACK' ||
    !(await tx.workspaceMember.findFirst({
      where: {
        id: actorId,
        workspaceId: input.workspaceId,
        larkOpenId: target.senderOpenId,
        active: true,
      },
      select: { id: true },
    }))
  )
    return denied;

  const decision: Append = {
    kind: 'APPEND',
    reason,
    targetInvocationId: target.invocationId,
    targetMessageId: target.id,
    round: null,
  };
  if (target.contextSource === officeReadSource) {
    if (
      actorId !== input.actorId ||
      target.senderOpenId !== input.senderOpenId ||
      job ||
      repositoryId ||
      (reason === 'THREAD' && input.parentMessageId)
    )
      return denied;
    return target.processingState === 'CLAIMED'
      ? { ...decision, office: true }
      : unbound;
  }
  // 与 Worker 将超过十分钟的本地领取标为 UNKNOWN 的界限一致。
  const now = new Date();
  if (!job) {
    if (
      target.processingState !== 'CLAIMED' ||
      !target.processingStartedAt ||
      target.processingStartedAt.getTime() < now.getTime() - 10 * 60_000 ||
      repositoryId ||
      !['CHAT', 'CONVERSATION', 'FEEDBACK'].includes(target.kind)
    )
      return unbound;
    return decision;
  }

  // 一旦转为远端任务，即使消息仍处于 CLAIMED 或 Codex 的默认 QUEUED，也只看当前执行轮次。
  const [attempt] = job.attempts;
  const execution = attempt?.execution;
  if (execution?.remoteObservedAt && !execution.remoteActive)
    throw new Error('LARK_ACTIVE_TASK_STATE_UNKNOWN');
  if (execution?.cancellationRequest)
    return { kind: 'DENIED', reason: 'CANCELLING' };
  if (
    !repositoryId ||
    job.conversationKey !== conversationKey ||
    job.attempts.length !== 1 ||
    !attempt ||
    attempt.number < 1 ||
    attempt.number !== job.currentAttemptNumber ||
    !execution ||
    execution.status !== 'RUNNING' ||
    execution.finishedAt ||
    !execution.bootstrapUsedAt ||
    !execution.externalRunId ||
    execution.externalRunId <= 0n ||
    execution.externalRunId > BigInt(Number.MAX_SAFE_INTEGER) ||
    !execution.externalRunAttempt ||
    execution.externalRunAttempt < 1 ||
    !execution.callbackClaim ||
    execution.callbackClaim.usedAt ||
    execution.callbackClaim.expiresAt <= now ||
    execution.capabilityId !== job.capabilityId ||
    execution.capabilityPolicyHash !== job.capabilityPolicyHash ||
    !resolveStoredExecution(job, 'FEISHU').ok ||
    !resolveStoredExecution(execution, 'FEISHU').ok ||
    !matchesCapability(input, target, job, now)
  )
    return unbound;

  const codex = isFeishuQuestionCapability(job.capabilityId);
  const repo = input.repository;
  if (
    codex
      ? execution.externalRunAttempt !== codexFeishuRunAttempt
      : repo?.repositoryId !== repositoryId
  )
    return unbound;
  const enabled = await tx.workspaceRepository.findFirst({
    where: {
      workspaceId: input.workspaceId,
      providerRepositoryId: repositoryId,
      enabled: true,
      ...(!codex &&
        repo && {
          OR: [
            { repositoryFullName: null },
            { repositoryFullName: repo.repository },
          ],
        }),
    },
    select: { id: true },
  });
  if (!enabled) return denied;
  decision.round = {
    jobId: job.id,
    attemptId: attempt.id,
    attemptNumber: attempt.number,
    executionId: execution.id,
  };
  if (codex) return decision;
  if (!repo) return denied;

  // 仓库授权始终取自补充者，不能使用原任务发起人的快照。
  const binding = await tx.gitHubIdentityBinding.findFirst({
    where: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      invalidatedAt: null,
      member: {
        active: true,
        larkOpenId: input.senderOpenId,
        ...(job.capabilityId === defaultExecutionCapabilityId && {
          role: { in: ['OPERATOR', 'ADMIN'] },
        }),
      },
    },
    select: {
      id: true,
      version: true,
      githubUserId: true,
      githubLogin: true,
      member: { select: { githubUserId: true } },
    },
  });
  if (!binding || binding.githubUserId !== binding.member.githubUserId)
    return denied;
  return {
    kind: 'VERIFY',
    decision,
    runId: execution.externalRunId,
    runAttempt: execution.externalRunAttempt,
    bindingId: binding.id,
    version: binding.version,
    identity: {
      repository: repo.repository,
      repositoryId,
      githubUserId: binding.githubUserId,
      githubLogin: binding.githubLogin,
    },
  };
}

async function matchTarget(
  tx: Transaction,
  input: Input & { codeReply?: CodeReply },
): Promise<
  | Exclude<LarkActiveTaskDecision, Append>
  | { kind: 'TARGET'; target: Target; reason: Append['reason'] }
> {
  const {
    appId,
    tenantKey,
    workspaceId,
    actorId,
    chatId,
    messageId,
    conversationKey,
    senderOpenId,
  } = input;
  const direct = input.chatType === 'p2p';
  const root = direct ? 'direct' : (input.rootMessageId ?? messageId);
  if (
    (!direct && !input.allowedGroupChatIds.includes(chatId)) ||
    conversationKey !== `feishu:${appId}:${tenantKey}:${chatId}:${root}`
  )
    throw new Error('LARK_ACTIVE_TASK_SCOPE_MISMATCH');
  const source = await tx.larkMessage.findFirst({
    where: {
      id: input.larkMessageId,
      invocationId: input.invocationId,
      appId,
      tenantKey,
      chatId,
      messageId,
      senderOpenId,
      chatType: direct ? 'P2P' : 'GROUP',
      kind: input.codeReply?.reserve
        ? 'GITHUB_AUTOMATION'
        : { in: ['CHAT', 'CONVERSATION'] },
      invocation: {
        workspaceId,
        actorId,
        conversationKey,
        source: 'FEISHU',
        anchor: 'MESSAGE',
        sourceEventId: `${appId}:${tenantKey}:${messageId}`,
      },
    },
    select: { ingressSequence: true },
  });
  if (!source) throw new Error('LARK_ACTIVE_TASK_SOURCE_MISMATCH');
  if (
    !(await tx.workspaceMember.findFirst({
      where: {
        id: actorId,
        workspaceId,
        active: true,
        larkOpenId: senderOpenId,
      },
      select: { id: true },
    }))
  )
    return denied;

  if (direct ? !input.parentMessageId : !input.rootMessageId)
    return !direct && input.parentMessageId
      ? unbound
      : { kind: 'NEW', reason: 'NO_REPLY' };

  const located = await locate(tx, input, source.ingressSequence);
  if (!located) return unbound;
  const { targets, reason } = located;
  if (targets.length > 1)
    return { kind: 'AMBIGUOUS', reason: 'MULTIPLE_TARGETS' };
  const [target] = targets;
  return target ? { kind: 'TARGET', target, reason } : noTask;
}

async function inspect(tx: Transaction, input: Input) {
  const match = await matchTarget(tx, input);
  return match.kind === 'TARGET'
    ? inspectTarget(tx, input, match.target, match.reason)
    : match;
}

// 与取消、回调和对账统一先锁 Job。等待行锁期间可能已有补充或取消提交，必须在下一条语句读最新状态。
export async function lockLarkCodexJob(
  tx: Transaction,
  scope: { workspaceId: string; appId: string; tenantKey: string },
  executionId: string,
  capabilityId: (typeof codexFeishuQuestionIds)[number],
) {
  const [job] = await tx.$queryRaw<{ id: string }[]>`
    SELECT j."id" FROM "Job" j
    JOIN "JobAttempt" a ON a."jobId" = j."id" AND a."number" = j."currentAttemptNumber"
    JOIN "Execution" e ON e."attemptId" = a."id"
    JOIN "Invocation" i ON i."id" = j."invocationId"
    WHERE e."id" = ${executionId} AND i."workspaceId" = ${scope.workspaceId}
      AND j."status" = 'RUNNING' AND j."cancelledAt" IS NULL
      AND j."capabilityId" = ${capabilityId}
    FOR UPDATE OF j`;
  if (!job) return null;
  const [current] = await tx.$queryRaw<
    {
      id: string;
      jobId: string;
      invocationId: string;
      ownerId: string;
      chatType: LarkChatType;
      chatId: string;
      conversationKey: string;
      ingressSequence: bigint;
      attemptId: string;
      runId: bigint;
      phase: CodexSupplementPhase | null;
    }[]
  >`
    SELECT m."id", j."id" AS "jobId", m."invocationId", i."actorId" AS "ownerId",
      m."chatType", m."chatId", i."conversationKey", m."ingressSequence",
      a."id" AS "attemptId", e."externalRunId" AS "runId", e."codexSupplementPhase" AS phase
    FROM "Job" j
    JOIN "JobAttempt" a ON a."jobId" = j."id" AND a."number" = j."currentAttemptNumber"
    JOIN "Execution" e ON e."attemptId" = a."id"
    JOIN "ExecutionCallbackClaim" c ON c."executionId" = e."id"
    JOIN "Invocation" i ON i."id" = j."invocationId"
    JOIN "LarkMessage" m ON m."invocationId" = i."id"
    JOIN "WorkspaceMember" owner ON owner."workspaceId" = i."workspaceId"
      AND owner."id" = i."actorId" AND owner."larkOpenId" = m."senderOpenId" AND owner."active"
    JOIN "WorkspaceRepository" repo ON repo."workspaceId" = i."workspaceId"
      AND repo."providerRepositoryId" = i."repositoryId" AND repo."enabled"
    WHERE j."id" = ${job.id} AND e."id" = ${executionId} AND e."capabilityId" = j."capabilityId"
      AND e."capabilityPolicyHash" = j."capabilityPolicyHash"
      AND e."capabilityPolicy" = j."capabilityPolicy"
      AND e."status" = 'RUNNING' AND e."finishedAt" IS NULL AND e."bootstrapUsedAt" IS NOT NULL
      AND e."externalRunId" > 0 AND e."externalRunAttempt" = ${codexFeishuRunAttempt}
      AND (e."remoteObservedAt" IS NULL OR e."remoteActive")
      AND a."status" = 'RUNNING' AND a."finishedAt" IS NULL
      AND c."usedAt" IS NULL AND c."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      AND NOT EXISTS (SELECT 1 FROM "ExecutionCancellationRequest" r WHERE r."executionId" = e."id")
      AND i."workspaceId" = ${scope.workspaceId} AND i."repositoryId" = ${codexSmokeRepositoryId}
      AND i."source" = 'FEISHU' AND i."anchor" = 'MESSAGE' AND i."conversationKey" = j."conversationKey"
      AND i."sourceEventId" = concat(m."appId", ':', m."tenantKey", ':', m."messageId")
      AND m."appId" = ${scope.appId} AND m."tenantKey" = ${scope.tenantKey}
      AND m."kind" = 'CODEX_FEISHU_QA' AND m."cancelledAt" IS NULL
    FOR UPDATE OF e FOR SHARE OF owner, repo`;
  return current;
}

// 落库只固定补充者身份和执行轮次。仓库权限必须在选材与模型取件时独立核实。
export async function inspectLarkChatSupplement(
  tx: Transaction,
  input: Omit<Input, 'repository'> & {
    analysisRepository?: AnalysisRepository;
    analysisOnly?: boolean;
    codeReply?: CodeReply;
    officeText?: boolean;
    officeOnly?: boolean;
  },
  localText: boolean,
): Promise<LarkActiveTaskDecision | null> {
  const match = await matchTarget(tx, input);
  if (match.kind !== 'TARGET') return input.officeOnly ? null : match;
  const { target, reason } = match;
  if (
    input.officeText &&
    target.contextSource === officeReadSource &&
    !target.invocation.job &&
    (target.kind === 'CHAT' || target.kind === 'CONVERSATION')
  ) {
    // 已交付的追问会作为新请求重新鉴权。执行中不能把群内其他人接到发起人的授权上。
    if (target.processingState === 'COMPLETED') return null;
    if (target.processingState !== 'CLAIMED') return unbound;
    const decision = await inspectTarget(tx, input, target, reason);
    return decision.kind === 'APPEND' && decision.office ? decision : denied;
  }
  if (input.officeOnly) return null;
  const code = input.codeReply;
  if (
    code &&
    target.invocation.job?.capabilityId === defaultExecutionCapabilityId
  ) {
    const job = target.invocation.job;
    const run = job.attempts[0]?.execution;
    const closed = { kind: 'DENIED', reason: 'CODE_CLOSED' } as const;
    if (!run?.codeSupplementPhase)
      return code.reserve || job.status === 'RUNNING' || job.status === 'QUEUED'
        ? closed
        : null;
    if (run.codeSupplementPhase !== 'OPEN') return closed;
    await tx.$queryRaw`SELECT "id" FROM "Job" WHERE "id" = ${job.id} FOR UPDATE`;
    const current = await matchTarget(tx, input);
    if (
      current.kind !== 'TARGET' ||
      current.target.id !== target.id ||
      current.target.invocation.job?.id !== job.id ||
      current.target.processingState === 'UNKNOWN'
    )
      return closed;
    const bound = current.target.invocation.job.attempts[0]?.execution;
    if (
      !bound ||
      bound.id !== run.id ||
      bound.codeSupplementPhase !== 'OPEN' ||
      (bound.remoteObservedAt && !bound.remoteActive)
    )
      return closed;
    const inspected = await inspectTarget(
      tx,
      { ...input, repository: code },
      current.target,
      reason,
    );
    if (inspected.kind !== 'VERIFY')
      return { kind: 'DENIED', reason: 'CODE_PERMISSION' };
    const link = code.link;
    const different =
      link &&
      (link === 'invalid' ||
        link.repository !== code.repository ||
        link.pullRequestNumber !==
          (current.target.invocation.githubAutomationRequest
            ?.pullRequestNumber ?? null));
    return {
      ...inspected.decision,
      binding: { id: inspected.bindingId, version: inspected.version },
      code: different ? 'DIFFERENT' : 'SAME',
    };
  }
  if (code?.only || code?.reserve) return null;
  if (target.kind === 'REPOSITORY_ANALYSIS') {
    const job = target.invocation.job;
    const phase = job?.repositoryAnalysis?.supplementPhase;
    if (!job || !phase) return null;
    if (
      !input.analysisRepository ||
      (phase !== 'OPEN' && phase !== 'FIRST_RUNNING')
    )
      return unbound;
    // 与分析取件、取消及结算使用同一把锁。等待期间不得改投其他目标。
    await tx.$queryRaw`SELECT "id" FROM "Job" WHERE "id" = ${job.id} FOR UPDATE`;
    const current = await matchTarget(tx, input);
    if (
      current.kind !== 'TARGET' ||
      current.target.id !== target.id ||
      current.target.invocation.job?.id !== job.id ||
      current.target.invocation.job.attempts[0]?.execution?.id !==
        job.attempts[0]?.execution?.id
    )
      return unbound;
    const currentPhase =
      current.target.invocation.job.repositoryAnalysis?.supplementPhase;
    const run = current.target.invocation.job.attempts[0]?.execution;
    if (
      (currentPhase !== 'OPEN' && currentPhase !== 'FIRST_RUNNING') ||
      current.target.processingState === 'UNKNOWN' ||
      (run?.remoteObservedAt && !run.remoteActive)
    )
      return unbound;
    const verification = await inspectTarget(
      tx,
      { ...input, repository: input.analysisRepository },
      current.target,
      reason,
    );
    if (verification.kind !== 'VERIFY') return denied;
    return {
      ...verification.decision,
      binding: { id: verification.bindingId, version: verification.version },
    };
  }
  if (input.analysisOnly) return null;
  if (target.kind === 'CODEX_FEISHU_QA') {
    const job = target.invocation.job;
    const execution = job?.attempts[0]?.execution;
    if (!execution || execution.codexSupplementPhase === null) return null;
    if (target.processingState === 'UNKNOWN') return unbound;
    // 已有确定终态的问答不能继续接收补充。当前消息按自身身份重新准入，
    // 但仍先核验被引用消息的作用域，避免将异常引用静默改投新任务。
    if (
      target.cancelledAt ||
      job?.cancelledAt ||
      job?.status === 'COMPLETED' ||
      job?.status === 'FAILED' ||
      job?.status === 'CANCELLED'
    ) {
      const closed = await inspectTarget(tx, input, target, reason);
      if (closed.kind === 'NEW') return null;
      return closed.kind === 'VERIFY' ? unbound : closed;
    }
    if (execution.remoteObservedAt && !execution.remoteActive) return unbound;
    const decision = await inspectTarget(tx, input, target, reason);
    if (decision.kind !== 'APPEND' || !decision.round) return unbound;
    if (!isFeishuQuestionCapability(job?.capabilityId)) return unbound;
    const current = await lockLarkCodexJob(
      tx,
      input,
      decision.round.executionId,
      job.capabilityId,
    );
    if (
      !current ||
      current.id !== target.id ||
      current.invocationId !== target.invocationId ||
      current.attemptId !== decision.round.attemptId ||
      current.runId !== execution.externalRunId ||
      current.conversationKey !== input.conversationKey ||
      current.chatId !== input.chatId ||
      current.ownerId !== input.codexPilot?.memberId ||
      current.chatType !== (input.chatType === 'group' ? 'GROUP' : 'P2P') ||
      (current.phase !== 'OPEN' && current.phase !== 'FIRST_RUNNING')
    )
      return { kind: 'DENIED', reason: 'CHANGED' };
    const [actor] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "WorkspaceMember" WHERE "workspaceId" = ${input.workspaceId}
        AND "id" = ${input.actorId} AND "larkOpenId" = ${input.senderOpenId} AND "active" FOR SHARE`;
    return actor ? decision : denied;
  }
  if (
    !localText ||
    target.invocation.job ||
    (target.kind !== 'CHAT' && target.kind !== 'CONVERSATION')
  )
    return null;
  if (target.processingState === 'UNKNOWN') return unbound;
  if (target.acceptingSupplements === null) return null;
  const decision = await inspectTarget(tx, input, target, reason);
  if (decision.kind === 'DENIED') return decision;
  if (decision.kind !== 'APPEND' || !target.acceptingSupplements)
    return { kind: 'DENIED', reason: 'CHANGED' };
  return decision;
}

async function record(
  tx: Transaction,
  input: Input,
  decision: LarkActiveTaskDecision,
) {
  await tx.auditEvent.create({
    data: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      action: 'lark.active_task_observed',
      metadata: { invocationId: input.invocationId, ...decision },
    },
  });
  return decision;
}

// 只记录本次判断，不建立追加关系，也不作为执行授权。首次受理由入站消息唯一键裁定。
export async function resolveLarkActiveTask(
  db: PrismaClient,
  input: Input,
): Promise<LarkActiveTaskDecision> {
  const first = await db.$transaction(
    async (tx) => {
      const result = await inspect(tx, input);
      return result.kind === 'VERIFY' ? result : record(tx, input, result);
    },
    { isolationLevel: 'RepeatableRead' },
  );
  if (first.kind !== 'VERIFY') return first;

  // 不跨网络持有事务。权限只能用于同一消息、目标、执行轮次和 OAuth 绑定。
  if (!input.repository) throw new Error('LARK_ACTIVE_TASK_REPOSITORY_MISSING');
  const permission = await input.repository.readPermission(first.identity);
  return db.$transaction(
    async (tx) => {
      const current = await inspect(tx, input);
      if (current.kind !== 'VERIFY' || !isDeepStrictEqual(current, first))
        return record(tx, input, { kind: 'DENIED', reason: 'CHANGED' });
      const allowed =
        permission === 'write' ||
        permission === 'maintain' ||
        permission === 'admin';
      return record(tx, input, allowed ? current.decision : denied);
    },
    { isolationLevel: 'RepeatableRead' },
  );
}

import { createHash, randomUUID } from 'node:crypto';
import {
  assessRepositoryQuestion,
  classifyConversationSource,
  createAdmittedSnapshot,
  isCurrentRepositoryAnalysisBudget,
  repositoryAnalysisAdmissionLimits as limits,
  type RepositoryAnalysisBudget,
  type RepositoryAnalysisRequest,
  type RepositoryAnalysisResult,
  repositoryAnalysisBudgetSchema,
  repositoryAnalysisCheckpointSchema,
  repositoryAnalysisRequestSchema,
  repositoryAnalysisResultSchema,
} from '@deepauto/contracts';
import type { ConversationScope } from './conversation-context';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { enqueueInvocationJob, invocationJobData } from './invocation-service';
import {
  authorizeLarkFeedback,
  feedbackRepositoryAuthority,
} from './lark-feedback';
import type { LarkTokenCipher } from './lark-token-cipher';
import { containsUnsafeAnalysisContent } from './repository-analysis-safety';

export type RepositoryAnalysisConfiguration = {
  enabled: boolean;
  repositoryId: string;
  repository: string;
  cipher: LarkTokenCipher;
  allowedGroupChatIds: readonly string[];
  readBase(): Promise<{ repositoryId: string; ref: string; sha: string }>;
  readLatestPullRequest(): Promise<{ number: number; url: string } | null>;
};
export const analysisPolicyVersion = 'repository-analysis-budget.v1';
export function analysisHash(value: unknown) {
  const canonical = (item: unknown): string =>
    Array.isArray(item)
      ? `[${item.map(canonical).join(',')}]`
      : item !== null && typeof item === 'object'
        ? `{${Object.keys(item)
            .sort()
            .map(
              (key) =>
                `${JSON.stringify(key)}:${canonical((item as Record<string, unknown>)[key])}`,
            )
            .join(',')}}`
        : JSON.stringify(item);
  return createHash('sha256').update(canonical(value)).digest('hex');
}
export function analysisAAD(
  row: {
    workspaceId: string;
    actorId: string;
    appId: string;
    tenantKey: string;
    senderOpenId: string;
    conversationKey: string;
    jobId: string;
  },
  kind: 'request' | 'report' | 'checkpoint' | 'view',
) {
  return JSON.stringify([
    'repository.analyze.v1',
    row.workspaceId,
    row.actorId,
    row.appId,
    row.tenantKey,
    row.senderOpenId,
    row.conversationKey,
    row.jobId,
    kind,
  ]);
}
export async function authorizeAnalysisMessage(
  tx: Prisma.TransactionClient,
  config: RepositoryAnalysisConfiguration,
  scope: ConversationScope,
  invocationId: string,
  feedbackAuthorizationId?: string,
) {
  if (
    !config.enabled ||
    (feedbackAuthorizationId !== undefined && !feedbackAuthorizationId.trim())
  )
    return null;
  const member = await tx.workspaceMember.findFirst({
    where: {
      id: scope.actorId,
      workspaceId: scope.workspaceId,
      active: true,
      larkOpenId: scope.senderOpenId,
    },
    select: { id: true },
  });
  if (!member) return null;
  const message = await tx.larkMessage.findFirst({
    where: {
      invocationId,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      senderOpenId: scope.senderOpenId,
      processingState: 'CLAIMED',
      contextSource: feedbackAuthorizationId ? 'FEEDBACK' : { not: 'FEEDBACK' },
      kind: feedbackAuthorizationId
        ? 'FEEDBACK'
        : {
            in: [
              'CHAT',
              'CONVERSATION',
              'REPOSITORY_ANALYSIS',
              'ATTACHMENT',
              'ARTIFACT_CONTROL',
            ],
          },
      invocation: {
        source: 'FEISHU',
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        conversationKey: scope.conversationKey,
        OR: [{ repositoryId: null }, { repositoryId: config.repositoryId }],
      },
    },
  });
  if (
    !message ||
    (message.chatType === 'GROUP' &&
      !config.allowedGroupChatIds.includes(message.chatId))
  )
    return null;
  if (
    feedbackAuthorizationId &&
    (!(await authorizeLarkFeedback(
      tx,
      { ...scope, allowedGroupChatIds: config.allowedGroupChatIds },
      message.id,
    )) ||
      !(await feedbackRepositoryAuthority(
        tx,
        {
          ...scope,
          repository: config.repository,
          repositoryId: config.repositoryId,
          messageId: message.id,
          authorizationId: feedbackAuthorizationId,
        },
        'admit',
      )))
  )
    return null;
  const repository = await tx.workspaceRepository.findFirst({
    where: {
      workspaceId: scope.workspaceId,
      providerRepositoryId: config.repositoryId,
      enabled: true,
    },
    select: { id: true },
  });
  if (!repository) return null;
  // 反馈仅在最终创建分析任务的事务中绑定仓库，额度不足时仍是原群消息调查。
  if (feedbackAuthorizationId) return message;
  const bound = await tx.invocation.updateMany({
    where: {
      id: invocationId,
      source: 'FEISHU',
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      conversationKey: scope.conversationKey,
      OR: [{ repositoryId: null }, { repositoryId: config.repositoryId }],
    },
    data: { repositoryId: config.repositoryId },
  });
  return bound.count === 1 ? message : null;
}

export function isSafeAnalysisQuestion(question: string) {
  return (
    Buffer.byteLength(question) <= 8_000 &&
    question.trim().length > 0 &&
    !containsUnsafeAnalysisContent(question) &&
    classifyConversationSource(question) !== 'RESOURCE_BOUND' &&
    !/https?:\/\/|(?:^|\s)(?:\/Users\/|\/home\/|file:\/\/)/i.test(question)
  );
}

export async function createLarkRepositoryAnalysis(
  prisma: PrismaClient,
  config: RepositoryAnalysisConfiguration,
  scope: ConversationScope,
  invocationId: string,
  question: string,
  budget: RepositoryAnalysisBudget,
  parentPublicId?: string,
  feedbackAuthorizationId?: string,
) {
  if (
    (feedbackAuthorizationId !== undefined && parentPublicId !== undefined) ||
    !isCurrentRepositoryAnalysisBudget(budget) ||
    (!parentPublicId && !isSafeAnalysisQuestion(question))
  )
    return null;
  const authorized = await prisma.$transaction((tx) =>
    authorizeAnalysisMessage(
      tx,
      config,
      scope,
      invocationId,
      feedbackAuthorizationId,
    ),
  );
  if (!authorized) return null;
  // Identity and repository admission precede provider metadata requests.
  const prior = await prisma.repositoryAnalysis.findFirst({
    where: {
      job: { invocationId },
      workspaceId: scope.workspaceId,
      actorId: scope.actorId,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      senderOpenId: scope.senderOpenId,
      repositoryId: config.repositoryId,
      conversationKey: scope.conversationKey,
    },
  });
  if (prior) return { publicId: prior.publicId, created: false };
  if (
    !parentPublicId &&
    !(await reserveRepositoryMetadataQuery(
      prisma,
      config,
      scope,
      invocationId,
      feedbackAuthorizationId,
    ))
  )
    return null;
  const base = parentPublicId ? null : await config.readBase();
  return prisma.$transaction(async (tx) => {
    // Workspace lock serializes admission, continuation and cumulative limits.
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${scope.workspaceId} FOR UPDATE`;
    const message = await authorizeAnalysisMessage(
      tx,
      config,
      scope,
      invocationId,
      feedbackAuthorizationId,
    );
    if (!message) return null;
    const existing = await tx.repositoryAnalysis.findFirst({
      where: {
        job: { invocationId },
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        senderOpenId: scope.senderOpenId,
        repositoryId: config.repositoryId,
        conversationKey: scope.conversationKey,
      },
    });
    if (existing) return { publicId: existing.publicId, created: false };
    const parent = parentPublicId
      ? await tx.repositoryAnalysis.findFirst({
          where: {
            publicId: parentPublicId,
            feedbackAuthorizationId: null,
            workspaceId: scope.workspaceId,
            actorId: scope.actorId,
            appId: scope.appId,
            tenantKey: scope.tenantKey,
            senderOpenId: scope.senderOpenId,
            conversationKey: scope.conversationKey,
            repositoryId: config.repositoryId,
            repository: config.repository,
            policyVersion: analysisPolicyVersion,
            resultStatus: 'incomplete',
            checkpointEncrypted: { not: null },
            job: { status: 'COMPLETED', cancelledAt: null },
          },
        })
      : null;
    if (parentPublicId && (!parent || parent.segment >= limits.chainSegments))
      return null;
    if (
      parent &&
      (await tx.repositoryAnalysis.findUnique({
        where: { parentId: parent.id },
      }))
    )
      return null;
    const active = await tx.repositoryAnalysis.count({
      where: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        job: { status: { in: ['QUEUED', 'RUNNING'] } },
      },
    });
    const workspaceActive = await tx.repositoryAnalysis.count({
      where: {
        workspaceId: scope.workspaceId,
        job: { status: { in: ['QUEUED', 'RUNNING'] } },
      },
    });
    if (
      active >= limits.actorConcurrent ||
      workspaceActive >= limits.workspaceConcurrent
    )
      return null;
    // Conservative daily cumulative reservations. Unknown requests remain charged.
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const daily = await tx.repositoryAnalysis.findMany({
      where: {
        workspaceId: scope.workspaceId,
        createdAt: { gte: day },
      },
      select: { budget: true },
    });
    const parsedBudget = repositoryAnalysisBudgetSchema.parse(budget);
    if (!isCurrentRepositoryAnalysisBudget(parsedBudget)) return null;
    if (
      daily.length >= limits.dailyTasks ||
      daily.reduce(
        (sum, item) =>
          sum +
          repositoryAnalysisBudgetSchema.parse(item.budget).maxInputTokens,
        0,
      ) +
        parsedBudget.maxInputTokens >
        limits.dailyInputTokens ||
      daily.reduce(
        (sum, item) =>
          sum +
          repositoryAnalysisBudgetSchema.parse(item.budget).maxOutputTokens,
        0,
      ) +
        parsedBudget.maxOutputTokens >
        limits.dailyOutputTokens
    )
      return null;
    let request: RepositoryAnalysisRequest;
    let checkpoint: string | undefined;
    if (parent) {
      if (!parent.checkpointEncrypted) return null;
      const previous = repositoryAnalysisRequestSchema.parse(
        JSON.parse(
          config.cipher.decrypt(
            parent.requestEncrypted,
            analysisAAD(parent, 'request'),
          ),
        ),
      );
      const state = repositoryAnalysisCheckpointSchema.parse(
        JSON.parse(
          config.cipher.decrypt(
            parent.checkpointEncrypted,
            analysisAAD(parent, 'checkpoint'),
          ),
        ),
      );
      if (
        state.repository !== config.repository ||
        state.fixedCommit !== parent.fixedCommit
      )
        return null;
      const chain = await tx.repositoryAnalysis.findMany({
        where: { rootId: parent.rootId, workspaceId: scope.workspaceId },
        select: { budget: true },
      });
      if (
        chain.reduce(
          (sum, item) =>
            sum +
            repositoryAnalysisBudgetSchema.parse(item.budget).maxInputTokens,
          0,
        ) +
          parsedBudget.maxInputTokens >
        limits.chainInputTokens
      )
        return null;
      const chainCaps = {
        maxOutputTokens: limits.chainOutputTokens,
        maxFiles: limits.chainFiles,
        maxSourceBytes: limits.chainSourceBytes,
        maxToolCalls: limits.chainToolCalls,
        timeoutSeconds: limits.chainTimeoutSeconds,
      };
      if (
        Object.entries(chainCaps).some(
          ([key, limit]) =>
            chain.reduce(
              (sum, item) =>
                sum +
                Number(
                  repositoryAnalysisBudgetSchema.parse(item.budget)[
                    key as keyof RepositoryAnalysisBudget
                  ],
                ),
              0,
            ) +
              Number(parsedBudget[key as keyof RepositoryAnalysisBudget]) >
            limit,
        )
      )
        return null;
      request = { ...previous, budget: parsedBudget };
      checkpoint = JSON.stringify(state);
    } else {
      if (
        !base ||
        base.repositoryId !== config.repositoryId ||
        base.ref !== 'main'
      )
        return null;
      request = repositoryAnalysisRequestSchema.parse({
        question,
        repositoryId: config.repositoryId,
        repository: config.repository,
        ref: base.ref,
        commit: base.sha,
        budget: parsedBudget,
      });
    }
    const capability = createAdmittedSnapshot(
      'repository.analyze.v1',
      'feishu',
    );
    const claimed = await tx.invocation.updateMany({
      where: {
        id: invocationId,
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        OR: [{ repositoryId: null }, { repositoryId: config.repositoryId }],
      },
      data: { repositoryId: config.repositoryId },
    });
    if (claimed.count !== 1) return null;
    const job = await tx.job.create({
      data: {
        invocationId,
        ...invocationJobData(
          scope.conversationKey,
          `feishu:analysis:${scope.appId}:${scope.tenantKey}:${message.messageId}`,
          capability,
        ),
      },
    });
    const id = randomUUID();
    const row = { ...scope, jobId: job.id };
    const analysis = await tx.repositoryAnalysis.create({
      data: {
        id,
        ...row,
        feedbackAuthorizationId,
        receiptState: feedbackAuthorizationId ? 'SKIPPED' : 'PENDING',
        repositoryId: config.repositoryId,
        repository: config.repository,
        fixedCommit: request.commit,
        policyVersion: analysisPolicyVersion,
        budget: request.budget as Prisma.InputJsonValue,
        budgetHash: analysisHash(request.budget),
        requestEncrypted: config.cipher.encrypt(
          JSON.stringify(request),
          analysisAAD(row, 'request'),
        ),
        checkpointEncrypted: checkpoint
          ? config.cipher.encrypt(checkpoint, analysisAAD(row, 'checkpoint'))
          : undefined,
        parentId: parent?.id,
        rootId: parent?.rootId ?? id,
        segment: (parent?.segment ?? 0) + 1,
      },
    });
    await tx.larkMessage.update({
      where: { id: message.id, processingState: 'CLAIMED' },
      data: {
        kind: 'REPOSITORY_ANALYSIS',
        ...(feedbackAuthorizationId && {
          processingState: 'WAITING_ANALYSIS' as const,
          notifications: {
            create: {
              workspaceId: scope.workspaceId,
              kind: 'FEEDBACK_CARD',
              version: '2',
            },
          },
        }),
      },
    });
    await enqueueInvocationJob(tx, job.id);
    await tx.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        jobId: job.id,
        action: 'lark.repository_analysis_queued',
        metadata: { tier: budget.tier, segment: analysis.segment },
      },
    });
    return { publicId: analysis.publicId, created: true };
  });
}

export async function queryLarkRepositoryAnalysis(
  prisma: PrismaClient,
  config: RepositoryAnalysisConfiguration,
  scope: ConversationScope,
  invocationId: string,
  publicId: string,
  page = 1,
) {
  return prisma.$transaction(async (tx) => {
    if (!(await authorizeAnalysisMessage(tx, config, scope, invocationId)))
      return null;
    const row = await tx.repositoryAnalysis.findFirst({
      where: {
        publicId,
        feedbackAuthorizationId: null,
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        senderOpenId: scope.senderOpenId,
        conversationKey: scope.conversationKey,
        repositoryId: config.repositoryId,
        repository: config.repository,
      },
      include: { job: { select: { status: true } } },
    });
    if (!row) return null;
    if (!row.reportEncrypted)
      return `${row.publicId}：${row.job.status}，尚无可查询报告。`;
    const result = repositoryAnalysisResultSchema.parse(
      JSON.parse(
        config.cipher.decrypt(row.reportEncrypted, analysisAAD(row, 'report')),
      ),
    );
    const text = renderRepositoryAnalysis(result, row.publicId);
    const pages = Array.from(text);
    const start = (page - 1) * 2_500;
    if (!Number.isInteger(page) || page < 1 || start >= pages.length)
      return null;
    return `第 ${page}/${Math.ceil(pages.length / 2_500)} 页\n${pages.slice(start, start + 2_500).join('')}`;
  });
}
export function renderRepositoryAnalysis(
  result: RepositoryAnalysisResult,
  publicId: string,
) {
  return [
    `报告 ${publicId}：${result.status}`,
    `版本：${result.fixedCommit}`,
    result.safeSummary,
    '证据：',
    ...result.evidence.map(
      (item) => `${item.path}:${item.startLine}-${item.endLine} ${item.reason}`,
    ),
    `已看范围：${result.inspectedScope.join('、')}`,
    '未覆盖/限制：',
    ...result.uncoveredReasons,
    `本段计入额度（可信结算或保守预留）：输入 ${result.usedBudget.inputTokens} / 输出 ${result.usedBudget.outputTokens} token；文件 ${result.usedBudget.files}；源码 ${result.usedBudget.sourceBytes} 字节；读取 ${result.usedBudget.toolCalls} 次。`,
    ...(result.status === 'incomplete'
      ? [`确认追加本档预算并继续：/analyze continue ${publicId} ${'medium'}`]
      : []),
  ].join('\n');
}

type AnalysisDeliveryConfiguration = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
  repository: string;
  cipher: LarkTokenCipher;
  allowedGroupChatIds?: readonly string[];
};
export async function claimRepositoryAnalysisReceipt(
  prisma: PrismaClient,
  config: AnalysisDeliveryConfiguration,
) {
  return prisma.$transaction(async (tx) => {
    await tx.repositoryAnalysis.updateMany({
      where: {
        workspaceId: config.workspaceId,
        appId: config.appId,
        tenantKey: config.tenantKey,
        receiptState: 'CLAIMED',
        receiptClaimedAt: { lt: new Date(Date.now() - 600_000) },
      },
      data: { receiptState: 'UNKNOWN' },
    });
    const rows = await tx.repositoryAnalysis.findMany({
      where: {
        workspaceId: config.workspaceId,
        appId: config.appId,
        tenantKey: config.tenantKey,
        repository: config.repository,
        receiptState: 'PENDING',
        feedbackAuthorizationId: null,
      },
      orderBy: { createdAt: 'asc' },
      take: 5,
      include: {
        job: { include: { invocation: { include: { larkMessage: true } } } },
      },
    });
    for (const row of rows) {
      const message = row.job.invocation.larkMessage;
      const allowed =
        message &&
        (message.chatType !== 'GROUP' ||
          config.allowedGroupChatIds?.includes(message.chatId)) &&
        message.senderOpenId === row.senderOpenId &&
        row.job.invocation.actorId === row.actorId &&
        row.job.invocation.conversationKey === row.conversationKey &&
        (await tx.workspaceMember.findFirst({
          where: {
            workspaceId: row.workspaceId,
            id: row.actorId,
            active: true,
            larkOpenId: row.senderOpenId,
          },
          select: { id: true },
        })) &&
        (await tx.workspaceRepository.findFirst({
          where: {
            workspaceId: row.workspaceId,
            providerRepositoryId: row.repositoryId,
            enabled: true,
          },
          select: { id: true },
        }));
      const claimed = await tx.repositoryAnalysis.updateMany({
        where: { id: row.id, receiptState: 'PENDING' },
        data: {
          receiptState: allowed ? 'CLAIMED' : 'SKIPPED',
          receiptClaimedAt: new Date(),
        },
      });
      if (!allowed || !message || claimed.count !== 1) continue;
      const budget = repositoryAnalysisBudgetSchema.parse(row.budget);
      const request = repositoryAnalysisRequestSchema.parse(
        JSON.parse(
          config.cipher.decrypt(
            row.requestEncrypted,
            analysisAAD(row, 'request'),
          ),
        ),
      );
      const assessment = assessRepositoryQuestion(request.question);
      return {
        publicId: row.publicId,
        text: `只读分析已受理：${row.publicId}\n预算 ${budget.tier}（${row.parentId ? '已确认追加额度' : assessment.reason}，实际范围仍需受控读取确认）：${budget.timeoutSeconds} 秒，输入 ${budget.maxInputTokens} / 输出 ${budget.maxOutputTokens} token，最多 ${budget.maxFiles} 文件。\n固定版本：${row.fixedCommit}\n详情：/analysis ${row.publicId}`,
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
export async function finishRepositoryAnalysisReceipt(
  prisma: PrismaClient,
  config: AnalysisDeliveryConfiguration,
  publicId: string,
  sent: boolean,
) {
  await prisma.repositoryAnalysis.updateMany({
    where: {
      publicId,
      workspaceId: config.workspaceId,
      appId: config.appId,
      tenantKey: config.tenantKey,
      receiptState: 'CLAIMED',
    },
    data: { receiptState: sent ? 'SENT' : 'UNKNOWN' },
  });
}

// Independent small quota: one admitted operation per invocation, at most 60
// metadata/base-probe/model-discussion operations per workspace per UTC day. Uncertain
// outcomes remain charged; no automatic retry of the operation.
export async function reserveRepositoryMetadataQuery(
  prisma: PrismaClient,
  config: RepositoryAnalysisConfiguration,
  scope: ConversationScope,
  invocationId: string,
  feedbackAuthorizationId?: string,
) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${scope.workspaceId} FOR UPDATE`;
    if (
      !(await authorizeAnalysisMessage(
        tx,
        config,
        scope,
        invocationId,
        feedbackAuthorizationId,
      ))
    )
      return false;
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const existing = await tx.auditEvent.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        action: 'lark.repository_metadata_reserved',
        metadata: { path: ['invocationId'], equals: invocationId },
      },
      select: { id: true },
    });
    if (existing) return false;
    if (
      (await tx.auditEvent.count({
        where: {
          workspaceId: scope.workspaceId,
          action: 'lark.repository_metadata_reserved',
          createdAt: { gte: day },
        },
      })) >= 60
    )
      return false;
    await tx.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        action: 'lark.repository_metadata_reserved',
        metadata: { invocationId },
      },
    });
    return true;
  });
}

export async function loadRepositoryAnalysisDiscussion(
  prisma: PrismaClient,
  config: RepositoryAnalysisConfiguration,
  scope: ConversationScope,
  invocationId: string,
  publicId: string,
) {
  return prisma.$transaction(async (tx) => {
    if (!(await authorizeAnalysisMessage(tx, config, scope, invocationId)))
      return null;
    const row = await tx.repositoryAnalysis.findFirst({
      where: {
        publicId,
        feedbackAuthorizationId: null,
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        senderOpenId: scope.senderOpenId,
        conversationKey: scope.conversationKey,
        repositoryId: config.repositoryId,
        repository: config.repository,
        policyVersion: analysisPolicyVersion,
        reportEncrypted: { not: null },
      },
    });
    if (!row?.reportEncrypted) return null;
    const report = repositoryAnalysisResultSchema.parse(
      JSON.parse(
        config.cipher.decrypt(row.reportEncrypted, analysisAAD(row, 'report')),
      ),
    );
    const reference = {
      publicId,
      repository: report.repository,
      fixedCommit: report.fixedCommit,
      status: report.status,
      safeSummary: report.safeSummary,
      evidence: report.evidence,
      uncoveredReasons: report.uncoveredReasons,
    };
    const text = JSON.stringify(reference);
    // Refuse an oversize reference instead of silently omitting evidence/limits.
    if (Buffer.byteLength(text) > 8_000 || containsUnsafeAnalysisContent(text))
      return null;
    return reference;
  });
}

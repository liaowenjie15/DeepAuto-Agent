import {
  createExecutionCapabilitySnapshot,
  executionCapabilitySnapshotSchema,
  isCurrentRepositoryAnalysisBudget,
  repositoryAnalysisAdmissionLimits,
  repositoryAnalysisBudgetSchema,
  repositoryAnalysisCallbackSchema,
  repositoryAnalysisCheckpointSchema,
  repositoryAnalysisRequestSchema,
  repositoryAnalysisSupplementVersion,
  resolveExecutionCapability,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import {
  containsUnsafeAnalysisContent,
  isSafeAnalysisPath,
} from './repository-analysis-safety';

export {
  containsUnsafeAnalysisContent,
  isSafeAnalysisPath,
} from './repository-analysis-safety';

import {
  analysisAAD,
  analysisHash,
  analysisPolicyVersion,
} from './lark-repository-analysis';
import { settleLarkAnalysisSupplements } from './lark-task-supplement';
import type { LarkTokenCipher } from './lark-token-cipher';

export type AnalysisRunIdentity = {
  executionId: string;
  runId: bigint;
  runAttempt: number;
};

// A distinct branch is required everywhere, including generic bootstrap/proxy.
export async function getActiveRepositoryAnalysis(
  prisma: Prisma.TransactionClient,
  identity: AnalysisRunIdentity,
  repositoryId: string,
  now = new Date(),
  closing = false,
) {
  const execution = await prisma.execution.findFirst({
    where: {
      id: identity.executionId,
      capabilityId: 'repository.analyze.v1',
      status: 'RUNNING',
      externalRunId: identity.runId,
      externalRunAttempt: identity.runAttempt,
      cancellationRequest: { is: null },
      callbackClaim: { usedAt: null, expiresAt: { gt: now } },
      attempt: {
        status: 'RUNNING',
        job: { status: 'RUNNING', cancelledAt: null },
      },
    },
    include: {
      callbackClaim: true,
      attempt: {
        include: {
          job: {
            include: {
              repositoryAnalysis: true,
              invocation: { include: { larkMessage: true } },
            },
          },
        },
      },
    },
  });
  const row = execution?.attempt.job.repositoryAnalysis;
  const invocation = execution?.attempt.job.invocation;
  const message = invocation?.larkMessage;
  const snapshot = executionCapabilitySnapshotSchema.safeParse({
    id: execution?.capabilityId,
    policyHash: execution?.capabilityPolicyHash,
    policy: execution?.capabilityPolicy,
  });
  if (
    !execution ||
    !row ||
    !invocation ||
    !message ||
    !snapshot.success ||
    execution.attempt.number !== execution.attempt.job.currentAttemptNumber ||
    (!closing && !isCurrentRepositoryAnalysisBudget(row.budget)) ||
    snapshot.data.id !== 'repository.analyze.v1' ||
    execution.attempt.job.capabilityId !== execution.capabilityId ||
    execution.attempt.job.capabilityPolicyHash !==
      execution.capabilityPolicyHash ||
    message.kind !== 'REPOSITORY_ANALYSIS' ||
    row.repositoryId !== repositoryId ||
    (!closing && row.policyVersion !== analysisPolicyVersion) ||
    row.budgetHash !== analysisHash(row.budget) ||
    (!closing &&
      snapshot.data.policyHash !==
        createExecutionCapabilitySnapshot(
          resolveExecutionCapability('repository.analyze.v1'),
        ).policyHash) ||
    invocation.source !== 'FEISHU' ||
    invocation.actorId !== row.actorId ||
    invocation.workspaceId !== row.workspaceId ||
    invocation.conversationKey !== row.conversationKey ||
    invocation.repositoryId !== row.repositoryId ||
    message.senderOpenId !== row.senderOpenId ||
    message.appId !== row.appId ||
    message.tenantKey !== row.tenantKey
  )
    return null;
  {
    const [member, repository] = await Promise.all([
      prisma.workspaceMember.findFirst({
        where: {
          id: row.actorId,
          workspaceId: row.workspaceId,
          active: true,
          larkOpenId: row.senderOpenId,
        },
      }),
      prisma.workspaceRepository.findFirst({
        where: {
          workspaceId: row.workspaceId,
          providerRepositoryId: row.repositoryId,
          enabled: true,
        },
      }),
    ]);
    if (!member || !repository) return null;
  }
  const budget = repositoryAnalysisBudgetSchema.parse(row.budget);
  if (
    row.startedAt &&
    now.getTime() >
      row.startedAt.getTime() +
        (budget.timeoutSeconds + (closing ? 300 : 0)) * 1000
  )
    return null;
  return { execution, row, budget };
}

export async function getRepositoryAnalysisBootstrap(
  prisma: PrismaClient,
  identity: AnalysisRunIdentity,
  repositoryId: string,
  cipher: LarkTokenCipher,
) {
  const current = await getActiveRepositoryAnalysis(
    prisma,
    identity,
    repositoryId,
  );
  if (!current) return null;
  const request = repositoryAnalysisRequestSchema.parse(
    JSON.parse(
      cipher.decrypt(
        current.row.requestEncrypted,
        analysisAAD(current.row, 'request'),
      ),
    ),
  );
  if (
    request.repositoryId !== repositoryId ||
    request.commit !== current.row.fixedCommit ||
    request.repository !== current.row.repository ||
    analysisHash(request.budget) !== current.row.budgetHash
  )
    return null;
  return {
    request,
    ...(current.row.supplementPhase !== null && {
      supplementVersion: repositoryAnalysisSupplementVersion,
    }),
    ...(current.row.feedbackAuthorizationId && { feedback: true }),
    attemptId: current.execution.attemptId,
    checkpoint:
      current.row.parentId && current.row.checkpointEncrypted
        ? repositoryAnalysisCheckpointSchema.parse(
            JSON.parse(
              cipher.decrypt(
                current.row.checkpointEncrypted,
                analysisAAD(current.row, 'checkpoint'),
              ),
            ),
          )
        : null,
  };
}

export type ActiveAnalysis = NonNullable<
  Awaited<ReturnType<typeof getActiveRepositoryAnalysis>>
>;

export async function lockActiveRepositoryAnalysis(
  tx: Prisma.TransactionClient,
  identity: AnalysisRunIdentity,
  repositoryId: string,
  closing = false,
) {
  const owner = await tx.repositoryAnalysis.findFirst({
    where: {
      repositoryId,
      job: {
        attempts: { some: { execution: { id: identity.executionId } } },
      },
    },
    select: { jobId: true },
  });
  if (!owner) return null;
  await tx.$queryRaw`SELECT "id" FROM "Job" WHERE "id" = ${owner.jobId} FOR UPDATE`;
  return getActiveRepositoryAnalysis(
    tx,
    identity,
    repositoryId,
    new Date(),
    closing,
  );
}

// 已持有原 Job 锁。只有明确超过累计限额才允许返回额度不足。
export async function reserveLockedAnalysisModelCall(
  tx: Prisma.TransactionClient,
  current: ActiveAnalysis,
  inputTokens: number,
  outputTokens: number,
) {
  if (
    !Number.isSafeInteger(inputTokens) ||
    !Number.isSafeInteger(outputTokens) ||
    inputTokens < 1 ||
    outputTokens < 1
  )
    return null;
  const { row, budget } = current;
  // CAS on cumulative reservations handles requests from concurrent processes.
  if (
    row.inputReserved + inputTokens > budget.maxInputTokens ||
    row.outputReserved + outputTokens > budget.maxOutputTokens ||
    row.modelCalls >= repositoryAnalysisAdmissionLimits.modelCalls
  )
    return 'budget' as const;
  const reserved = await tx.repositoryAnalysis.updateMany({
    where: {
      id: row.id,
      inputReserved: row.inputReserved,
      outputReserved: row.outputReserved,
      modelCalls: row.modelCalls,
    },
    data: {
      inputReserved: { increment: inputTokens },
      outputReserved: { increment: outputTokens },
      modelCalls: { increment: 1 },
      softLimitReached:
        row.softLimitReached ||
        row.inputReserved + inputTokens >=
          budget.maxInputTokens * budget.softThreshold ||
        row.outputReserved + outputTokens >=
          budget.maxOutputTokens * budget.softThreshold,
    },
  });
  if (reserved.count !== 1) throw new Error('ANALYSIS_RESERVATION_CHANGED');
  return tx.analysisModelReservation.create({
    data: { analysisId: row.id, inputTokens, outputTokens },
  });
}

export async function reserveRepositoryAnalysisModelCall(
  prisma: PrismaClient,
  identity: AnalysisRunIdentity,
  repositoryId: string,
  inputTokens: number,
  outputTokens: number,
) {
  return prisma.$transaction(async (tx) => {
    const current = await lockActiveRepositoryAnalysis(
      tx,
      identity,
      repositoryId,
    );
    if (
      !current ||
      current.row.supplementPhase !== null ||
      !current.row.startedAt ||
      !current.row.viewEncrypted
    )
      return null;
    const reserved = await reserveLockedAnalysisModelCall(
      tx,
      current,
      inputTokens,
      outputTokens,
    );
    return reserved === 'budget' ? null : reserved;
  });
}

export async function acceptRepositoryAnalysisCallback(
  prisma: PrismaClient,
  identity: AnalysisRunIdentity,
  repositoryId: string,
  cipher: LarkTokenCipher,
  resultInput: unknown,
) {
  const parsed = repositoryAnalysisCallbackSchema.safeParse(resultInput);
  if (!parsed.success) return false;
  const { generation, ...result } = parsed.data;
  return prisma.$transaction(async (tx) => {
    const current = await lockActiveRepositoryAnalysis(
      tx,
      identity,
      repositoryId,
      true,
    );
    if (!current) return false;
    const { row, execution } = current;
    const phase = row.supplementPhase;
    // 旧执行不接受轮次。新执行只有首版已关窗或第二轮已真正取件才能确认纳入。
    const generated =
      (phase === 'CLOSED' && generation === 1) ||
      (phase === 'SECOND_RUNNING' && generation === 2);
    // 首轮耗尽时限时，工作流只能回传未完成的检查点。以服务端时限为准，不确认该轮消费。
    const firstTimedOut =
      phase === 'FIRST_RUNNING' &&
      row.modelCalls === 1 &&
      row.startedAt !== null &&
      Date.now() >=
        row.startedAt.getTime() + current.budget.timeoutSeconds * 1000;
    const checkpointOnly =
      result.status === 'incomplete' &&
      ((phase === 'OPEN' && row.modelCalls === 0) || firstTimedOut);
    if (
      phase === null
        ? generation !== undefined
        : !generated &&
          (generation !== undefined ||
            (result.status !== 'failed' && !checkpointOnly))
    )
      return false;
    if (
      result.repository !== row.repository ||
      result.fixedCommit !== row.fixedCommit ||
      result.usedBudget.files > current.budget.maxFiles ||
      result.usedBudget.sourceBytes > current.budget.maxSourceBytes ||
      result.usedBudget.toolCalls > current.budget.maxToolCalls
    )
      return false;
    // Metering comes from the proxy, never from model or runner token claims.
    result.usedBudget.inputTokens = row.inputReserved;
    result.usedBudget.outputTokens = row.outputReserved;
    const manifest = row.viewEncrypted
      ? (JSON.parse(
          cipher.decrypt(row.viewEncrypted, analysisAAD(row, 'view')),
        ) as {
          files: Array<{ path: string; lines: number }>;
          sourceBytes: number;
          toolCalls: number;
          visitedPathHashes: string[];
        })
      : null;
    const previous =
      row.parentId && row.checkpointEncrypted
        ? repositoryAnalysisCheckpointSchema.parse(
            JSON.parse(
              cipher.decrypt(
                row.checkpointEncrypted,
                analysisAAD(row, 'checkpoint'),
              ),
            ),
          )
        : null;
    const known = new Map(
      manifest?.files.map((item) => [item.path, item.lines]) ?? [],
    );
    const previousEvidence = previous?.evidence ?? [];
    if (
      result.status !== 'failed' &&
      (!manifest ||
        result.evidence.some((item) => {
          const lines = known.get(item.path);
          return (
            !(lines && item.endLine <= lines) &&
            !previousEvidence.some(
              (old) => JSON.stringify(old) === JSON.stringify(item),
            )
          );
        }) ||
        result.inspectedScope.some(
          (path) =>
            !known.has(path) && !previous?.inspectedScope.includes(path),
        ))
    )
      return false;
    if (manifest) {
      result.inspectedScope = [
        ...new Set([
          ...(previous?.inspectedScope ?? []),
          ...manifest.files.map((item) => item.path),
        ]),
      ];
      result.usedBudget.files = manifest.files.length;
      result.usedBudget.sourceBytes = manifest.sourceBytes;
      result.usedBudget.toolCalls = manifest.toolCalls;
    }
    const text = JSON.stringify(result);
    // Generic credential/PII detection plus evidence containment. The runner
    // independently proves actual snapshot paths and line counts.
    if (
      text.length > 100_000 ||
      containsUnsafeAnalysisContent(text) ||
      result.evidence.some((item) => !isSafeAnalysisPath(item.path)) ||
      result.inspectedScope.some((path) => !isSafeAnalysisPath(path))
    )
      return false;
    const job = await tx.job.updateMany({
      where: {
        id: row.jobId,
        status: 'RUNNING',
        cancelledAt: null,
        currentAttemptNumber: execution.attempt.number,
      },
      data: { status: result.status === 'failed' ? 'FAILED' : 'COMPLETED' },
    });
    if (job.count !== 1) return false;
    if (phase !== null)
      await settleLarkAnalysisSupplements(
        tx,
        row.workspaceId,
        execution.attempt.job.invocationId,
        execution.id,
        generated && result.status !== 'failed',
      );
    const claim = await tx.executionCallbackClaim.updateMany({
      where: {
        executionId: execution.id,
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { usedAt: new Date() },
    });
    if (claim.count !== 1)
      throw new Error('Analysis callback claim unavailable');
    await tx.jobAttempt.update({
      where: { id: execution.attemptId },
      data: {
        status: result.status === 'failed' ? 'FAILED' : 'COMPLETED',
        finishedAt: new Date(),
      },
    });
    await tx.execution.update({
      where: { id: execution.id },
      data: {
        status: result.status === 'failed' ? 'FAILED' : 'COMPLETED',
        retryable: false,
        failureCategory: result.status === 'failed' ? 'POLICY_REJECTED' : null,
        reason:
          result.status === 'incomplete'
            ? 'Repository analysis is incomplete; additional scope remains.'
            : 'Repository analysis finished.',
        finishedAt: new Date(),
        reportedAt: new Date(result.completedAt),
      },
    });
    const request = repositoryAnalysisRequestSchema.parse(
      JSON.parse(
        cipher.decrypt(row.requestEncrypted, analysisAAD(row, 'request')),
      ),
    );
    const checkpoint = {
      version: 'repository-analysis-checkpoint.v1',
      repository: result.repository,
      fixedCommit: result.fixedCommit,
      question: request.question,
      safeSummary: result.safeSummary,
      visitedPathHashes: [
        ...new Set([
          ...(previous?.visitedPathHashes ?? []),
          ...(manifest?.visitedPathHashes ?? []),
        ]),
      ],
      inspectedScope: result.inspectedScope,
      evidence: result.evidence,
      uncoveredReasons: result.uncoveredReasons,
      usedBudget: Object.fromEntries(
        Object.entries(result.usedBudget).map(([key, value]) => [
          key,
          value +
            (previous?.usedBudget[key as keyof typeof result.usedBudget] ?? 0),
        ]),
      ),
    };
    await tx.repositoryAnalysis.update({
      where: { id: row.id },
      data: {
        resultStatus: result.status,
        ...(phase !== null && { supplementPhase: 'CLOSED' }),
        reportEncrypted: cipher.encrypt(text, analysisAAD(row, 'report')),
        checkpointEncrypted:
          result.status === 'incomplete'
            ? cipher.encrypt(
                JSON.stringify(checkpoint),
                analysisAAD(row, 'checkpoint'),
              )
            : null,
        finishedAt: new Date(),
      },
    });
    await tx.outboxEvent.create({
      data: {
        jobId: row.jobId,
        kind: 'EXECUTION_CONVERSATION_RELEASE',
        queueSequence: execution.attempt.number,
        dedupeKey: `execution:${execution.id}:conversation-release`,
      },
    });
    await tx.auditEvent.create({
      data: {
        workspaceId: row.workspaceId,
        actorId: row.actorId,
        jobId: row.jobId,
        action: 'lark.repository_analysis_result',
        metadata: { status: result.status, ...(generation && { generation }) },
      },
    });
    return true;
  });
}

// Only the OIDC-bound trusted collector can publish this manifest. No source body
// is persisted; it independently binds callback evidence to the inspected view.
export async function registerRepositoryAnalysisView(
  prisma: PrismaClient,
  identity: AnalysisRunIdentity,
  repositoryId: string,
  cipher: LarkTokenCipher,
  view: {
    files: Array<{ path: string; lines: number }>;
    sourceBytes: number;
    toolCalls: number;
    softLimitReached: boolean;
    visitedPathHashes: string[];
  },
) {
  return prisma.$transaction(async (tx) => {
    const current = await getActiveRepositoryAnalysis(
      tx,
      identity,
      repositoryId,
      new Date(),
      true,
    );
    if (
      !current ||
      !current.row.startedAt ||
      view.files.length > current.budget.maxFiles ||
      view.sourceBytes > current.budget.maxSourceBytes ||
      view.toolCalls > current.budget.maxToolCalls ||
      new Set(view.files.map((item) => item.path)).size !== view.files.length ||
      view.visitedPathHashes.length > current.budget.maxToolCalls ||
      view.visitedPathHashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash)) ||
      view.files.some((item) => !isSafeAnalysisPath(item.path)) ||
      containsUnsafeAnalysisContent(JSON.stringify(view))
    )
      return false;
    const updated = await tx.repositoryAnalysis.updateMany({
      where: { id: current.row.id, viewEncrypted: null, modelCalls: 0 },
      data: {
        viewEncrypted: cipher.encrypt(
          JSON.stringify(view),
          analysisAAD(current.row, 'view'),
        ),
        softLimitReached: view.softLimitReached,
      },
    });
    return updated.count === 1;
  });
}
export async function settleRepositoryAnalysisModelCall(
  prisma: PrismaClient,
  reservationId: string,
  usage: { inputTokens: number; outputTokens: number },
) {
  if (
    !Number.isSafeInteger(usage.inputTokens) ||
    !Number.isSafeInteger(usage.outputTokens) ||
    usage.inputTokens < 0 ||
    usage.outputTokens < 0
  )
    return false;
  return prisma.$transaction(async (tx) => {
    const reservation = await tx.analysisModelReservation.findUnique({
      where: { id: reservationId },
    });
    if (
      !reservation ||
      reservation.settledAt ||
      usage.inputTokens > reservation.inputTokens ||
      usage.outputTokens > reservation.outputTokens
    )
      return false;
    const claimed = await tx.analysisModelReservation.updateMany({
      where: { id: reservationId, settledAt: null },
      data: { settledAt: new Date() },
    });
    if (claimed.count !== 1) return false;
    await tx.repositoryAnalysis.update({
      where: { id: reservation.analysisId },
      data: {
        inputReserved: {
          decrement: reservation.inputTokens - usage.inputTokens,
        },
        outputReserved: {
          decrement: reservation.outputTokens - usage.outputTokens,
        },
      },
    });
    return true;
  });
}

export async function startRepositoryAnalysisRead(
  prisma: PrismaClient,
  identity: AnalysisRunIdentity,
  repositoryId: string,
) {
  return prisma.$transaction(async (tx) => {
    const current = await getActiveRepositoryAnalysis(
      tx,
      identity,
      repositoryId,
    );
    if (!current) return null;
    const now = new Date();
    await tx.repositoryAnalysis.updateMany({
      where: { id: current.row.id, startedAt: null },
      data: { startedAt: now },
    });
    const row = await tx.repositoryAnalysis.findUniqueOrThrow({
      where: { id: current.row.id },
      select: { startedAt: true },
    });
    return {
      deadline: new Date(
        row.startedAt!.getTime() + current.budget.timeoutSeconds * 1000,
      ).toISOString(),
    };
  });
}

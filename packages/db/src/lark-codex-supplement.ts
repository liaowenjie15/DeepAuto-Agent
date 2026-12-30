import {
  type CodexFeishuGeneration,
  codexFeishuAgentCapabilityId,
  codexFeishuAgentToolLimit,
  codexFeishuAgentTools,
  codexFeishuCapabilityId,
  codexFeishuQuestionIds,
  codexFeishuRunAttempt,
  codexFeishuSupplementTextSchema,
} from '@deepauto/contracts';
import { type ExecutionRunIdentity, runWorkflowScope } from './execution-scope';
import type {
  CodexSupplementPhase,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import { lockLarkCodexJob } from './lark-active-task';
import { isLarkAgentText } from './lark-responder';
import {
  isLarkSupplementCandidate,
  transitionLarkSupplements,
} from './lark-task-supplement';

type Transaction = Prisma.TransactionClient;
type Question = NonNullable<Awaited<ReturnType<typeof lockLarkCodexJob>>>;
export type CodexSupplementPilot = { memberId: string; groupChatId: string };
type Request = {
  executionId: string;
  attemptId: string;
  run: ExecutionRunIdentity;
  pilot?: CodexSupplementPilot;
} & (
  | { action: 'session' }
  | { action: 'after-first' }
  | {
      action: 'tool';
      generation: CodexFeishuGeneration;
      name: (typeof codexFeishuAgentTools)[number];
      digest: string;
    }
  | {
      action: 'continue';
      generation: CodexFeishuGeneration;
      digests: string[];
      fitsInput: (supplements: string[]) => boolean;
    }
  | {
      action: 'generate';
      generation?: CodexFeishuGeneration;
      fitsInput: (supplements: string[]) => boolean;
    }
);
type Decision =
  | { kind: 'legacy' }
  | { kind: 'session'; generation: CodexFeishuGeneration }
  | { kind: 'final' }
  | { kind: 'tool' }
  | { kind: 'generate'; supplements: string[] };

// 会话只取得轮次。代理真正发起请求时再领取，避免把只签发了凭证的消息计为已投递。
export async function prepareLarkCodexQuestion(
  db: PrismaClient,
  request: Request,
): Promise<Decision | null> {
  const { executionId, attemptId, run, pilot } = request;
  const scope = run.feishu;
  if (
    !scope ||
    scope.native ||
    scope.office ||
    (!scope.agent &&
      (request.action === 'tool' || request.action === 'continue')) ||
    (scope.agent &&
      request.action === 'generate' &&
      request.generation === undefined) ||
    run.externalRunAttempt !== codexFeishuRunAttempt
  )
    return null;
  // 旧协议沿用原有准入。领取后版本不可变，无轮次凭证绝不能用于已经开放补充的问答。
  if (
    (!scope.agent && request.action === 'session') ||
    (request.action === 'generate' && request.generation === undefined)
  ) {
    const bound = await db.execution.findFirst({
      where: {
        id: executionId,
        attemptId,
        status: 'RUNNING',
        bootstrapUsedAt: { not: null },
        externalRunId: run.externalRunId,
        externalRunAttempt: run.externalRunAttempt,
        AND: [runWorkflowScope(run)],
        codexSupplementPhase: null,
      },
      select: { id: true },
    });
    if (bound) return { kind: 'legacy' };
    if (request.action === 'generate') return null;
  }
  return db.$transaction(
    async (tx): Promise<Decision | null> => {
      const question = await lockLarkCodexJob(
        tx,
        scope,
        executionId,
        scope.agent ? codexFeishuAgentCapabilityId : codexFeishuCapabilityId,
      );
      if (
        !question ||
        question.attemptId !== attemptId ||
        question.runId !== run.externalRunId ||
        (pilot &&
          (question.ownerId !== pilot.memberId ||
            (question.chatType === 'GROUP' &&
              question.chatId !== pilot.groupChatId)))
      )
        return null;
      const { phase } = question;
      if (request.action === 'session')
        return phase === 'OPEN' ? { kind: 'session', generation: 1 } : null;
      if (request.action === 'tool' || request.action === 'continue') {
        if (
          phase !==
          (request.generation === 1 ? 'FIRST_RUNNING' : 'SECOND_RUNNING')
        )
          return null;
        const record = () =>
          recordAgentReference(
            tx,
            question,
            scope.workspaceId,
            executionId,
            request,
          );
        if (request.action === 'tool')
          return (await record()) ? { kind: 'tool' } : null;

        // 同轮的 MCP 往返只复核已领取的补充。中途新到的消息必须留到下一轮。
        const rows = pilot
          ? await eligibleSupplements(tx, scope, executionId, question, true)
          : [];
        const count = await tx.larkMessage.count({
          where: {
            supplementExecutionId: executionId,
            supplementState: 'PROCESSING',
          },
        });
        const supplements = rows.map((row) => row.instruction);
        if (
          count !== rows.length ||
          !request.fitsInput(supplements) ||
          !(await record())
        )
          return null;
        return { kind: 'generate', supplements };
      }
      const afterFirst = request.action === 'after-first';
      if (
        afterFirst
          ? phase !== 'FIRST_RUNNING'
          : phase !== (request.generation === 1 ? 'OPEN' : 'SECOND_READY')
      )
        return null;

      if (
        scope.agent &&
        afterFirst &&
        (
          await agentProgress(
            tx,
            scope.workspaceId,
            question.jobId,
            attemptId,
            executionId,
            1,
          )
        ).pending
      )
        return null;
      // 关闭试点不撤销已授权的原题。缺少当前试点范围时不再取出补充正文。
      const rows = pilot
        ? await eligibleSupplements(tx, scope, executionId, question)
        : [];
      const pending = rows
        .filter((row) => row.supplementState === 'PENDING')
        .map((row) => row.id);
      const transition = (
        from: 'PENDING' | 'PROCESSING',
        to: 'NOT_INCLUDED' | 'PROCESSING',
        ids: string[] | { except: string[] },
      ) =>
        transitionLarkSupplements(
          tx,
          scope.workspaceId,
          [question.id],
          from,
          to,
          ids,
          executionId,
        );
      // 明确失权的消息就此结算，即使后来重新授权也不能在下一轮复活。
      await transition('PENDING', 'NOT_INCLUDED', { except: pending });
      if (afterFirst) {
        await changePhase(
          tx,
          executionId,
          question,
          scope.workspaceId,
          pending.length ? 'SECOND_READY' : 'CLOSED',
        );
        return pending.length
          ? { kind: 'session', generation: 2 }
          : { kind: 'final' };
      }
      if (phase === 'SECOND_READY')
        await transition('PROCESSING', 'NOT_INCLUDED', {
          except: rows.map((row) => row.id),
        });

      const supplements = rows.map((row) => row.instruction);
      // 完整请求超限时不领取，不截断，也不把未投递的消息记为已消费。
      if (!request.fitsInput(supplements)) return null;
      await changePhase(
        tx,
        executionId,
        question,
        scope.workspaceId,
        phase === 'OPEN' ? 'FIRST_RUNNING' : 'SECOND_RUNNING',
      );
      if (pending.length) await transition('PENDING', 'PROCESSING', pending);
      return { kind: 'generate', supplements };
    },
    { isolationLevel: 'ReadCommitted' },
  );
}

const agentTool = 'lark.codex_agent_tool';
const agentContinued = 'lark.codex_agent_continued';

// 已持有 Job 行锁。每次只允许一个未交给模型的结果，关窗和成功回调也不能跨过它。
async function agentProgress(
  tx: Transaction,
  workspaceId: string,
  jobId: string,
  attemptId: string,
  executionId: string,
  generation: CodexFeishuGeneration,
) {
  const events = await tx.$queryRaw<
    { action: string; digest: string | null; step: number }[]
  >`
    SELECT action, metadata->>'digest' AS digest, (metadata->>'step')::int AS step
    FROM "AuditEvent"
    WHERE "workspaceId"=${workspaceId} AND "jobId"=${jobId}
      AND "attemptId"=${attemptId} AND action IN (${agentTool},${agentContinued})
      AND metadata->>'executionId'=${executionId} AND metadata->>'generation'=${String(generation)}
    ORDER BY step, (action = ${agentContinued})`;
  if (
    events.length > 2 * codexFeishuAgentToolLimit ||
    events.some(
      (event, i) =>
        event.step !== Math.floor(i / 2) + 1 ||
        event.action !== (i % 2 ? agentContinued : agentTool),
    )
  )
    throw new Error('INVALID_AGENT_TOOL_HISTORY');
  const calls = events.filter((event) => event.action === agentTool);
  return { calls, pending: events.length % 2 === 1 };
}

// 只保留工具名、序号和结果绑定摘要，不保存参数、正文或模型历史。
async function recordAgentReference(
  tx: Transaction,
  question: Question,
  workspaceId: string,
  executionId: string,
  request: Extract<Request, { action: 'tool' | 'continue' }>,
) {
  const { jobId, attemptId, ownerId: actorId } = question;
  const { generation } = request;
  const { calls, pending } = await agentProgress(
    tx,
    workspaceId,
    jobId,
    attemptId,
    executionId,
    generation,
  );
  if (request.action === 'tool') {
    const step = calls.length + 1;
    if (
      pending ||
      step > codexFeishuAgentToolLimit ||
      !codexFeishuAgentTools.includes(request.name) ||
      !/^[a-f0-9]{64}$/.test(request.digest)
    )
      return false;
    await tx.auditEvent.create({
      data: {
        workspaceId,
        actorId,
        jobId,
        attemptId,
        action: agentTool,
        metadata: {
          executionId,
          generation,
          step,
          name: request.name,
          digest: request.digest,
        },
      },
    });
    return true;
  }
  if (
    !pending ||
    calls.length !== request.digests.length ||
    calls.some((call, index) => call.digest !== request.digests[index])
  )
    return false;
  await tx.auditEvent.create({
    data: {
      workspaceId,
      actorId,
      jobId,
      attemptId,
      action: agentContinued,
      metadata: { executionId, generation, step: calls.length },
    },
  });
  return true;
}

async function eligibleSupplements(
  tx: Transaction,
  scope: NonNullable<ExecutionRunIdentity['feishu']>,
  executionId: string,
  target: Question,
  continuing = false,
) {
  const rows = await tx.$queryRaw<
    {
      id: string;
      instruction: string;
      supplementState: 'PENDING' | 'PROCESSING';
    }[]
  >`
    SELECT m."id", i."instruction", m."supplementState" FROM "LarkMessage" m
    JOIN "Invocation" i ON i."id" = m."invocationId"
    JOIN "WorkspaceMember" a ON a."workspaceId" = i."workspaceId"
      AND a."id" = i."actorId" AND a."larkOpenId" = m."senderOpenId" AND a."active"
    WHERE m."supplementExecutionId" = ${executionId} AND m."supplementTargetId" = ${target.id}
      AND m."kind" = 'SUPPLEMENT' AND m."processingState" = 'RECORDED'
      AND ((${!continuing} AND m."supplementState" = 'PENDING')
        OR (${continuing || target.phase === 'SECOND_READY'} AND m."supplementState" = 'PROCESSING'))
      AND m."cancelledAt" IS NULL
      AND m."ingressSequence" > ${target.ingressSequence}
      AND m."appId" = ${scope.appId} AND m."tenantKey" = ${scope.tenantKey}
      AND m."chatId" = ${target.chatId} AND m."chatType" = ${target.chatType}::"LarkChatType"
      AND (m."chatType" = 'GROUP' OR a."id" = ${target.ownerId})
      AND i."workspaceId" = ${scope.workspaceId} AND i."conversationKey" = ${target.conversationKey}
      AND i."source" = 'FEISHU' AND i."anchor" = 'MESSAGE' AND i."repositoryId" IS NULL
      AND i."sourceEventId" = concat(m."appId", ':', m."tenantKey", ':', m."messageId")
      AND NOT EXISTS (SELECT 1 FROM "Job" j WHERE j."invocationId" = i."id")
    ORDER BY m."ingressSequence" FOR SHARE OF a`;
  return rows.filter((row) =>
    scope.agent
      ? isLarkAgentText(row.instruction)
      : isLarkSupplementCandidate(row.instruction) &&
        codexFeishuSupplementTextSchema.safeParse(row.instruction).success,
  );
}

async function changePhase(
  tx: Transaction,
  executionId: string,
  target: Question,
  workspaceId: string,
  next: CodexSupplementPhase,
) {
  const changed = await tx.execution.updateMany({
    where: {
      id: executionId,
      attemptId: target.attemptId,
      status: 'RUNNING',
      codexSupplementPhase: target.phase,
      cancellationRequest: { is: null },
      callbackClaim: { usedAt: null, expiresAt: { gt: new Date() } },
    },
    data: { codexSupplementPhase: next },
  });
  if (changed.count !== 1) throw new Error('CODEX_SUPPLEMENT_PHASE_CHANGED');
  await tx.auditEvent.create({
    data: {
      workspaceId,
      actorId: target.ownerId,
      attemptId: target.attemptId,
      action: 'lark.codex_supplement_phase',
      metadata: { executionId, from: target.phase, to: next },
    },
  });
}

// 已持有当前 Job 的行锁。只有约定轮次的成功终态能确认消费，失联和取消均不能重放。
export async function settleLarkCodexSupplements(
  tx: Transaction,
  executionId: string,
  outcome: 'completed' | 'failed' | 'reconciled',
  generation?: CodexFeishuGeneration,
) {
  const execution = await tx.execution.findUniqueOrThrow({
    where: {
      id: executionId,
      capabilityId: { in: [...codexFeishuQuestionIds] },
      status: 'RUNNING',
    },
    select: {
      capabilityId: true,
      attemptId: true,
      codexSupplementPhase: true,
      attempt: {
        select: {
          jobId: true,
          job: {
            select: {
              invocation: {
                select: {
                  workspaceId: true,
                  larkMessage: { select: { id: true, kind: true } },
                },
              },
            },
          },
        },
      },
    },
  });
  const phase = execution.codexSupplementPhase;
  if (phase === null) return generation === undefined;
  if (outcome === 'completed') {
    if (
      !(
        (phase === 'CLOSED' && generation === 1) ||
        (phase === 'SECOND_RUNNING' && generation === 2)
      )
    )
      return false;
    if (
      execution.capabilityId === codexFeishuAgentCapabilityId &&
      generation === 2 &&
      (
        await agentProgress(
          tx,
          execution.attempt.job.invocation.workspaceId,
          execution.attempt.jobId,
          execution.attemptId,
          executionId,
          generation,
        )
      ).pending
    )
      return false;
  } else if (
    outcome === 'failed' &&
    (generation === undefined ||
      (generation === 1 && phase === 'SECOND_RUNNING') ||
      (generation === 2 &&
        phase !== 'SECOND_READY' &&
        phase !== 'SECOND_RUNNING'))
  )
    return false;
  const { workspaceId, larkMessage } = execution.attempt.job.invocation;
  if (larkMessage?.kind !== 'CODEX_FEISHU_QA')
    throw new Error('INVALID_CODEX_SUPPLEMENT_TARGET');
  await tx.execution.update({
    where: { id: executionId, codexSupplementPhase: phase },
    data: { codexSupplementPhase: 'CLOSED' },
  });
  await transitionLarkSupplements(
    tx,
    workspaceId,
    [larkMessage.id],
    'PENDING',
    'NOT_INCLUDED',
    undefined,
    executionId,
  );
  await transitionLarkSupplements(
    tx,
    workspaceId,
    [larkMessage.id],
    'PROCESSING',
    outcome === 'completed' ? 'CONSUMED' : 'UNKNOWN',
    undefined,
    executionId,
  );
  return true;
}

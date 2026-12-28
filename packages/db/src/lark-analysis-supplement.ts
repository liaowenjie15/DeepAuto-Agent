import { isDeepStrictEqual } from 'node:util';
import {
  codexFeishuSupplementTextSchema,
  type RepositoryAnalysisGeneration,
} from '@deepauto/contracts';
import type {
  CodexSupplementPhase,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import type { AnalysisRepository } from './lark-active-task';
import { authorizeLarkFeedback, type LarkFeedbackScope } from './lark-feedback';
import { isSafeAnalysisQuestion } from './lark-repository-analysis';
import {
  isLarkSupplementCandidate,
  transitionLarkSupplements,
} from './lark-task-supplement';
import {
  type ActiveAnalysis,
  type AnalysisRunIdentity,
  lockActiveRepositoryAnalysis,
  reserveLockedAnalysisModelCall,
} from './repository-analysis-execution';

type Transaction = Prisma.TransactionClient;
export type AnalysisSupplementScope = LarkFeedbackScope & {
  hasPermission(
    identity: AnalysisRepository & {
      githubUserId: string;
      githubLogin: string;
    },
  ): Promise<boolean>;
};
type Request =
  | { action: 'selection' }
  | { action: 'after-first' }
  | {
      action: 'generate';
      generation: RepositoryAnalysisGeneration;
      outputTokens: number;
      measureInput(supplements: string[]): number;
    };
type Decision =
  | { kind: 'selection'; terms: string[] }
  | { kind: 'final' | 'second' | 'budget' }
  | { kind: 'generate'; supplements: string[]; reservationId: string };

type Candidate = {
  id: string;
  bindingId: string;
  version: number;
  githubUserId: string;
  githubLogin: string;
  instruction: string;
  state: 'PENDING' | 'PROCESSING' | 'CONSUMED';
};

// 续接只读同一发起人、会话、固定版本和分析链中已结算的要求，不把多人文字写回原问题。
async function candidates(
  tx: Transaction,
  current: ActiveAnalysis,
  targetId: string,
) {
  const { row, execution } = current;
  const rows = await tx.$queryRaw<Candidate[]>`
    SELECT m."id", m."supplementState" AS state, i."instruction", b."id" AS "bindingId",
      b."version", b."githubUserId", b."githubLogin"
    FROM "RepositoryAnalysis" r
    JOIN "Job" j ON j."id" = r."jobId" AND j."capabilityId" = 'repository.analyze.v1'
    JOIN "Invocation" owner ON owner."id" = j."invocationId" AND owner."workspaceId" = r."workspaceId"
      AND owner."actorId" = r."actorId" AND owner."conversationKey" = r."conversationKey"
      AND owner."repositoryId" = r."repositoryId" AND owner."source" = 'FEISHU' AND owner."anchor" = 'MESSAGE'
    JOIN "LarkMessage" original ON original."invocationId" = owner."id" AND original."kind" = 'REPOSITORY_ANALYSIS'
      AND original."appId" = r."appId" AND original."tenantKey" = r."tenantKey"
      AND original."senderOpenId" = r."senderOpenId" AND original."cancelledAt" IS NULL
      AND owner."sourceEventId" = concat(original."appId", ':', original."tenantKey", ':', original."messageId")
    JOIN "JobAttempt" a ON a."jobId" = j."id" AND a."number" = j."currentAttemptNumber"
    JOIN "Execution" e ON e."attemptId" = a."id" AND e."capabilityId" = j."capabilityId"
    JOIN "LarkMessage" m ON m."supplementTargetId" = original."id" AND m."supplementExecutionId" = e."id"
      AND m."appId" = original."appId" AND m."tenantKey" = original."tenantKey"
      AND m."chatId" = original."chatId" AND m."chatType" = original."chatType"
      AND m."ingressSequence" > original."ingressSequence" AND m."cancelledAt" IS NULL
    JOIN "Invocation" i ON i."id" = m."invocationId" AND i."workspaceId" = r."workspaceId"
      AND i."conversationKey" = r."conversationKey" AND i."source" = 'FEISHU' AND i."anchor" = 'MESSAGE'
      AND i."sourceEventId" = concat(m."appId", ':', m."tenantKey", ':', m."messageId") AND i."repositoryId" IS NULL
    JOIN "WorkspaceMember" author ON author."workspaceId" = i."workspaceId" AND author."id" = i."actorId"
      AND author."larkOpenId" = m."senderOpenId" AND author."active"
    JOIN "GitHubIdentityBinding" b ON b."workspaceId" = i."workspaceId" AND b."actorId" = i."actorId"
      AND b."id" = m."supplementBindingId" AND b."version" = m."supplementBindingVersion"
      AND b."githubUserId" = author."githubUserId" AND b."invalidatedAt" IS NULL
    WHERE r."workspaceId" = ${row.workspaceId} AND r."rootId" = ${row.rootId} AND r."actorId" = ${row.actorId}
      AND r."repositoryId" = ${row.repositoryId} AND r."repository" = ${row.repository} AND r."fixedCommit" = ${row.fixedCommit}
      AND r."appId" = ${row.appId} AND r."tenantKey" = ${row.tenantKey} AND r."senderOpenId" = ${row.senderOpenId}
      AND r."conversationKey" = ${row.conversationKey} AND j."conversationKey" = r."conversationKey"
      AND (m."chatType" = 'GROUP' OR i."actorId" = r."actorId")
      AND m."kind" = 'SUPPLEMENT' AND m."processingState" = 'RECORDED'
      AND NOT EXISTS (SELECT 1 FROM "Job" other WHERE other."invocationId" = i."id")
      AND ((r."id" = ${row.id} AND original."id" = ${targetId} AND e."id" = ${execution.id}
            AND m."supplementState" IN ('PENDING','PROCESSING'))
        OR (${!!row.parentId} AND r."segment" < ${row.segment} AND r."feedbackAuthorizationId" IS NULL
            AND r."resultStatus" = 'incomplete' AND j."status" = 'COMPLETED' AND e."status" = 'COMPLETED'
            AND m."supplementState" = 'CONSUMED'))
    ORDER BY m."ingressSequence" FOR SHARE OF author, b`;
  return rows.filter(
    ({ instruction }) =>
      isLarkSupplementCandidate(instruction) &&
      codexFeishuSupplementTextSchema.safeParse(instruction).success &&
      isSafeAnalysisQuestion(instruction),
  );
}

async function changePhase(
  tx: Transaction,
  current: ActiveAnalysis,
  phase: CodexSupplementPhase,
) {
  const { row, execution } = current;
  await tx.repositoryAnalysis.update({
    where: {
      id: row.id,
      supplementPhase: row.supplementPhase,
      finishedAt: null,
    },
    data: { supplementPhase: phase },
  });
  await tx.auditEvent.create({
    data: {
      workspaceId: row.workspaceId,
      jobId: row.jobId,
      attemptId: execution.attemptId,
      action: 'lark.analysis_supplement_phase',
      metadata: {
        executionId: execution.id,
        from: row.supplementPhase,
        to: phase,
      },
    },
  });
}

// 选材接口只返回有限的文件检索词。完整要求只在代理调用时以用户输入传给模型。
function selectionTerms(supplements: string[]) {
  const terms = new Set<string>();
  const aliases: [RegExp, string[]][] = [
    [/取消/, ['cancel', 'execution-user-control', 'job-lifecycle']],
    [/任务|调度|队列/, ['job', 'task', 'execute', 'queue']],
    [/飞书/, ['lark', 'feishu']],
    [/预算|分析/, ['repository-analysis']],
    [/权限|授权|身份/, ['authorization', 'oidc', 'oauth']],
    [/上下文|对话|确认/, ['conversation', 'plan']],
    [/回调/, ['callback', 'execution-service']],
    [/接口/, ['api', 'route']],
    [/缓存/, ['cache']],
    [/重试/, ['retry']],
  ];
  for (const text of supplements) {
    for (const [pattern, keywords] of aliases)
      if (pattern.test(text)) for (const word of keywords) terms.add(word);
    for (const word of text.match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) ?? []) {
      if (word.length <= 64) terms.add(word.toLowerCase());
    }
  }
  return [...terms].slice(0, 64);
}

async function lockedTarget(
  tx: Transaction,
  run: AnalysisRunIdentity,
  repository: AnalysisRepository,
  scope: AnalysisSupplementScope,
  phase: CodexSupplementPhase,
  selection: boolean,
) {
  const current = await lockActiveRepositoryAnalysis(
    tx,
    run,
    repository.repositoryId,
  );
  if (!current) return null;
  const { row, execution } = current;
  const target = execution.attempt.job.invocation.larkMessage;
  if (
    !target ||
    !execution.bootstrapUsedAt ||
    (execution.remoteObservedAt && !execution.remoteActive) ||
    execution.attempt.job.conversationKey !== row.conversationKey ||
    execution.attempt.job.invocation.anchor !== 'MESSAGE' ||
    execution.attempt.job.invocation.sourceEventId !==
      `${row.appId}:${row.tenantKey}:${target.messageId}` ||
    row.finishedAt ||
    row.resultStatus ||
    target.processingFinishedAt ||
    row.supplementPhase !== phase ||
    !row.startedAt ||
    !!row.viewEncrypted === selection ||
    row.workspaceId !== scope.workspaceId ||
    row.appId !== scope.appId ||
    row.tenantKey !== scope.tenantKey ||
    row.repository !== repository.repository ||
    target.cancelledAt ||
    !['CLAIMED', 'WAITING_ANALYSIS'].includes(target.processingState) ||
    (target.chatType === 'GROUP' &&
      !scope.allowedGroupChatIds.includes(target.chatId)) ||
    (target.contextSource === 'FEEDBACK') !== !!row.feedbackAuthorizationId
  )
    return null;
  if (row.feedbackAuthorizationId) {
    // 派发快照只用来核对原始身份，已绑定的分析可长于快照的派发有效期。
    if (
      target.processingState !== 'WAITING_ANALYSIS' ||
      !(await authorizeLarkFeedback(tx, scope, target.id))
    )
      return null;
    const original = await tx.gitHubAuthorizationSnapshot.findFirst({
      where: {
        id: row.feedbackAuthorizationId,
        workspaceId: row.workspaceId,
        actorId: row.actorId,
        source: 'FEISHU_OAUTH',
        permission: { in: ['WRITE', 'MAINTAIN', 'ADMIN'] },
        repositoryId: row.repositoryId,
        repository: row.repository,
        member: { active: true, larkOpenId: row.senderOpenId },
        binding: {
          is: {
            workspaceId: row.workspaceId,
            actorId: row.actorId,
            invalidatedAt: null,
          },
        },
      },
      select: {
        bindingVersion: true,
        githubUserId: true,
        githubLogin: true,
        member: { select: { githubUserId: true } },
        binding: {
          select: { version: true, githubUserId: true, githubLogin: true },
        },
      },
    });
    if (
      !original?.binding ||
      original.binding.version !== original.bindingVersion ||
      original.member.githubUserId !== original.githubUserId ||
      original.binding.githubUserId !== original.githubUserId ||
      original.binding.githubLogin !== original.githubLogin
    )
      return null;
  }
  return { current, targetId: target.id };
}

export async function prepareLarkAnalysisSupplements(
  db: PrismaClient,
  run: AnalysisRunIdentity,
  repository: AnalysisRepository,
  scope: AnalysisSupplementScope,
  request: Request,
): Promise<Decision | null> {
  const selection = request.action === 'selection';
  const closing = request.action === 'after-first';
  const second = request.action === 'generate' && request.generation === 2;
  const phase = closing ? 'FIRST_RUNNING' : second ? 'SECOND_READY' : 'OPEN';
  const snapshot = await db.$transaction(
    async (tx) => {
      const target = await lockedTarget(
        tx,
        run,
        repository,
        scope,
        phase,
        selection,
      );
      if (!target) return null;
      const { current, targetId } = target;
      const rows = await candidates(tx, current, targetId);
      const pending = rows
        .filter((item) => item.state === 'PENDING')
        .map((item) => item.id);
      // 锁内冻结最后一批补充，权限查询期间不允许新消息越过关窗点。
      if (closing)
        await changePhase(
          tx,
          current,
          pending.length ? 'SECOND_READY' : 'CLOSED',
        );
      await transitionLarkSupplements(
        tx,
        scope.workspaceId,
        [targetId],
        'PENDING',
        'NOT_INCLUDED',
        { except: pending },
        run.executionId,
      );
      return {
        targetId,
        rows: closing ? rows.filter((item) => item.state === 'PENDING') : rows,
      };
    },
    { isolationLevel: 'ReadCommitted' },
  );
  if (!snapshot) return null;
  if (closing && !snapshot.rows.length) return { kind: 'final' };

  // 不跨网络持锁。每位补充者按本次绑定查询，返回后必须仍是同一条消息、同一绑定和同一运行。
  const permissions = new Map<string, boolean>();
  const authorized = new Map<string, Candidate>();
  for (const item of snapshot.rows) {
    if (!permissions.has(item.bindingId)) {
      permissions.set(
        item.bindingId,
        await scope.hasPermission({
          ...repository,
          githubUserId: item.githubUserId,
          githubLogin: item.githubLogin,
        }),
      );
    }
    if (permissions.get(item.bindingId)) authorized.set(item.id, item);
  }

  return db.$transaction(
    async (tx): Promise<Decision | null> => {
      const target = await lockedTarget(
        tx,
        run,
        repository,
        scope,
        closing ? 'SECOND_READY' : phase,
        selection,
      );
      if (!target || target.targetId !== snapshot.targetId) return null;
      const { current, targetId } = target;
      const rows = (await candidates(tx, current, targetId)).filter((item) =>
        isDeepStrictEqual(item, authorized.get(item.id)),
      );
      const eligible = new Set(rows.map((item) => item.id));
      const rejected = snapshot.rows
        .filter((item) => item.state === 'PENDING' && !eligible.has(item.id))
        .map((item) => item.id);
      if (rejected.length)
        await transitionLarkSupplements(
          tx,
          scope.workspaceId,
          [targetId],
          'PENDING',
          'NOT_INCLUDED',
          rejected,
          run.executionId,
        );
      const supplements = rows.map((item) => item.instruction);
      if (selection)
        return { kind: 'selection', terms: selectionTerms(supplements) };
      const pending = rows
        .filter((item) => item.state === 'PENDING')
        .map((item) => item.id);
      if (closing || second) {
        if (!pending.length) {
          await changePhase(tx, current, 'CLOSED');
          return { kind: 'final' };
        }
        if (closing) return { kind: 'second' };
      }

      // 预留与领取同事务。第一轮仍在 PROCESSING，只有最终交付版本的成功回调才可确认消费。
      const reservation = await reserveLockedAnalysisModelCall(
        tx,
        current,
        request.measureInput(supplements),
        request.outputTokens,
      );
      if (!reservation) return null;
      if (reservation === 'budget') {
        if (second) {
          await transitionLarkSupplements(
            tx,
            scope.workspaceId,
            [targetId],
            'PENDING',
            'NOT_INCLUDED',
            pending,
            run.executionId,
            'ANALYSIS_MODEL_BUDGET',
          );
          await changePhase(tx, current, 'CLOSED');
        }
        return { kind: 'budget' };
      }
      if (second)
        await transitionLarkSupplements(
          tx,
          scope.workspaceId,
          [targetId],
          'PROCESSING',
          'NOT_INCLUDED',
          { except: [...eligible] },
          run.executionId,
        );
      if (pending.length)
        await transitionLarkSupplements(
          tx,
          scope.workspaceId,
          [targetId],
          'PENDING',
          'PROCESSING',
          pending,
          run.executionId,
        );
      await changePhase(
        tx,
        current,
        second ? 'SECOND_RUNNING' : 'FIRST_RUNNING',
      );
      return { kind: 'generate', supplements, reservationId: reservation.id };
    },
    { isolationLevel: 'ReadCommitted' },
  );
}

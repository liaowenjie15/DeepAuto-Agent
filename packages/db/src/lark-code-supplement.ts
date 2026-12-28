import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  codexFeishuSupplementTextSchema,
  defaultExecutionCapabilityId,
  type ExecutionResult,
  resolveStoredExecution,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { matchesDevelopmentTarget } from './github-automation';
import type { AnalysisRepository } from './lark-active-task';
import type { AnalysisSupplementScope } from './lark-analysis-supplement';
import { isSafeAnalysisQuestion } from './lark-repository-analysis';
import {
  isLarkSupplementCandidate,
  transitionLarkSupplements,
} from './lark-task-supplement';
import { getQueuedExecutionJob } from './queued-execution';

type Tx = Prisma.TransactionClient;
export type CodeTaskScope = AnalysisSupplementScope & AnalysisRepository;
export type CodeTaskRun = {
  executionId: string;
  externalRunId: bigint;
  externalRunAttempt: number;
  attemptId: string;
};
type Identity = {
  bindingId: string;
  version: number;
  githubUserId: string;
  githubLogin: string;
};
type Row = Identity & {
  id: string;
  instruction: string;
  batch: number | null;
  state: 'PENDING' | 'PROCESSING' | 'CONSUMED';
};
type Action = 'bootstrap' | 'poll' | 'stop' | 'delivery' | 'model';
type Active = Identity & {
  jobId: string;
  targetId: string;
  chatId: string;
  batch: number;
  modelBatch: number;
  baseSha: string;
  capabilityId: string;
  capabilityPolicyHash: string;
  capabilityPolicy: Prisma.JsonValue;
};

// 确认过的方案只接受可确定不会扩大开发范围的限制。整句判断，不截取局部肯定词。
export function isConfirmedPlanDetail(text: string) {
  return text
    .trim()
    .replace(/[。！!]$/u, '')
    .split(/[，,；;\n]/u)
    .every((part) =>
      /^(?:请|同时|另外|也|记得)?\s*(?:(?:不|不要|别|禁止|无需)(?:修改|改动?|变更|调整|动)(?:现有|原有)?(?:接口|API|后端|前端|数据库|数据结构|权限|配置|逻辑|样式|公共组件)|(?:不|不要|禁止)(?:新增|引入|添加|安装)(?:任何)?(?:新|额外的?)?(?:第三方)?依赖|保持(?:现有|原有)?(?:接口|API|行为|样式|兼容性)(?:不变)?|(?:补充|补上|加上|增加|完善)(?:对应的?|相关的?|本次改动的?)?(?:单元|回归|边界)?测试)$/iu.test(
        part.trim(),
      ),
    );
}

function batchMarker(run: CodeTaskRun, batch: number, rows: Row[]) {
  // 标记绑定有序正文和补充者版本，领取后发生变化时禁止用旧标记投递新内容。
  const items = rows.map(({ id, instruction, bindingId, version }) => [
    id,
    instruction,
    bindingId,
    version,
  ]);
  return (
    'DEEPAUTO_CODE_BATCH_' +
    createHash('sha256')
      .update(JSON.stringify([run.executionId, run.attemptId, batch, items]))
      .digest('hex')
  );
}

// 先锁当前 Job，和入站追加、取消、回调、超时使用相同顺序。锁后再核对执行及原授权。
async function lockCodeTask(
  tx: Tx,
  scope: CodeTaskScope,
  run: CodeTaskRun,
  action: Action,
) {
  const [job] = await tx.$queryRaw<{ id: string }[]>`
    SELECT j.id FROM "Job" j JOIN "Invocation" i ON i.id=j."invocationId"
    JOIN "JobAttempt" a ON a."jobId"=j.id AND a.number=j."currentAttemptNumber"
    JOIN "Execution" e ON e."attemptId"=a.id
    WHERE e.id=${run.executionId} AND a.id=${run.attemptId} AND i."workspaceId"=${scope.workspaceId}
      AND e."externalRunId"=${run.externalRunId} AND e."externalRunAttempt"=${run.externalRunAttempt}
      AND j.status='RUNNING' AND j."cancelledAt" IS NULL AND j."capabilityId"=${defaultExecutionCapabilityId}
    FOR UPDATE OF j`;
  if (!job) return null;
  const [task] = await tx.$queryRaw<Active[]>`
    SELECT j.id AS "jobId",m.id AS "targetId",m."chatId",e."codeSupplementBatch" AS batch,
      e."codeModelBatch" AS "modelBatch",e."codeBaseSha" AS "baseSha",
      e."capabilityId",e."capabilityPolicy",e."capabilityPolicyHash",
      b.id AS "bindingId",b.version,b."githubUserId",b."githubLogin"
    FROM "Job" j JOIN "Invocation" i ON i.id=j."invocationId"
    JOIN "LarkMessage" m ON m."invocationId"=i.id
    JOIN "JobAttempt" a ON a."jobId"=j.id AND a.number=j."currentAttemptNumber"
    JOIN "Execution" e ON e."attemptId"=a.id
    JOIN "ExecutionCallbackClaim" c ON c."executionId"=e.id
    JOIN "WorkspaceMember" owner ON owner."workspaceId"=i."workspaceId" AND owner.id=i."actorId"
      AND owner."larkOpenId"=m."senderOpenId" AND owner.active AND owner.role IN ('OPERATOR','ADMIN')
    JOIN "GitHubIdentityBinding" b ON b."workspaceId"=i."workspaceId" AND b."actorId"=owner.id
      AND b.id=e."codeBindingId" AND b.version=e."codeBindingVersion" AND b."invalidatedAt" IS NULL
      AND b."githubUserId"=owner."githubUserId"
    JOIN "WorkspaceRepository" repo ON repo."workspaceId"=i."workspaceId" AND repo.enabled
      AND repo."providerRepositoryId"=i."repositoryId" AND (repo."repositoryFullName" IS NULL OR repo."repositoryFullName"=${scope.repository})
    WHERE j.id=${job.id} AND e.id=${run.executionId} AND a.id=${run.attemptId}
      AND e.status='RUNNING' AND e."finishedAt" IS NULL AND a.status='RUNNING' AND a."finishedAt" IS NULL
      AND e."externalRunId"=${run.externalRunId} AND e."externalRunAttempt"=${run.externalRunAttempt}
      AND e."bootstrapUsedAt" IS NOT NULL AND e."capabilityId"=j."capabilityId"
      AND e."codeSupplementPhase"=${action === 'delivery' ? 'CLOSED' : 'OPEN'}::"CodeSupplementPhase"
      AND e."codeDeliveryClaimedAt" IS NULL AND (e."remoteObservedAt" IS NULL OR e."remoteActive")
      AND c."usedAt" IS NULL AND c."expiresAt">(clock_timestamp() AT TIME ZONE 'UTC')
      AND NOT EXISTS(SELECT 1 FROM "ExecutionCancellationRequest" cr WHERE cr."executionId"=e.id)
      AND i."workspaceId"=${scope.workspaceId} AND i."repositoryId"=${scope.repositoryId}
      AND i.source='FEISHU' AND i.anchor='MESSAGE' AND i."conversationKey"=j."conversationKey"
      AND i."sourceEventId"=concat(m."appId",':',m."tenantKey",':',m."messageId")
      AND m."appId"=${scope.appId} AND m."tenantKey"=${scope.tenantKey}
      AND m."processingState" IN ('CLAIMED','WAITING_PR') AND m."processingFinishedAt" IS NULL AND m."cancelledAt" IS NULL
    FOR UPDATE OF e FOR SHARE OF b,owner,repo`;
  if (!task) return null;
  const current = await getQueuedExecutionJob(tx, job.id);
  if (
    !current ||
    current.repositoryAnalysis ||
    current.invocation.larkDocComment ||
    !resolveStoredExecution(current, 'FEISHU').ok ||
    !resolveStoredExecution(task, 'FEISHU').ok ||
    current.capabilityPolicyHash !== task.capabilityPolicyHash
  )
    return null;
  const { invocation, planConfirmation: confirmation } = current;
  const message = invocation.larkMessage;
  const target = invocation.githubAutomationRequest;
  if (
    !message ||
    message.id !== task.targetId ||
    (message.chatType === 'GROUP' &&
      !scope.allowedGroupChatIds.includes(task.chatId))
  )
    return null;
  if (target) {
    const grant = target.authorizationSnapshot;
    if (
      confirmation ||
      message.kind !== 'GITHUB_AUTOMATION' ||
      message.chatType !== 'GROUP' ||
      !matchesDevelopmentTarget(target, {
        ...invocation,
        invocationId: invocation.id,
        messageId: message.id,
      }) ||
      target.repository !== scope.repository ||
      target.developmentBaseSha !== task.baseSha ||
      grant.source !== 'FEISHU_OAUTH' ||
      grant.workspaceId !== scope.workspaceId ||
      grant.actorId !== invocation.actorId ||
      grant.repositoryId !== scope.repositoryId ||
      grant.repository !== scope.repository ||
      grant.githubUserId !== task.githubUserId ||
      grant.githubIdentityBindingId !== task.bindingId ||
      grant.bindingVersion !== task.version ||
      !['WRITE', 'MAINTAIN', 'ADMIN'].includes(grant.permission)
    )
      return null;
  } else if (confirmation) {
    const { plan } = confirmation;
    if (
      message.kind !== 'PLAN_EXECUTION' ||
      confirmation.confirmationInvocationId !== invocation.id ||
      confirmation.actorId !== invocation.actorId ||
      confirmation.scopeHash !== plan.scopeHash ||
      confirmation.contentHash !== plan.contentHash ||
      plan.allowedAction !== task.capabilityId ||
      plan.source !== 'WORK_STATE' ||
      plan.state !== 'EXECUTION_QUEUED' ||
      plan.baseRef !== 'main' ||
      plan.baseSha !== task.baseSha ||
      plan.repositoryId !== scope.repositoryId ||
      plan.repository !== scope.repository ||
      plan.context.actorId !== invocation.actorId ||
      plan.context.senderOpenId !== message.senderOpenId ||
      plan.context.workspaceId !== scope.workspaceId ||
      plan.context.appId !== scope.appId ||
      plan.context.tenantKey !== scope.tenantKey ||
      plan.context.conversationKey !== current.conversationKey
    )
      return null;
  } else if (message.kind !== 'CHAT') return null;
  return {
    task,
    confirmed: !!confirmation,
    delivery: {
      baseSha: task.baseSha,
      repositoryId: scope.repositoryId,
      number: target?.pullRequestNumber ?? null,
      headRef: target?.headRef ?? null,
      headSha: target?.headSha ?? null,
    },
  };
}

async function readRows(
  tx: Tx,
  scope: CodeTaskScope,
  run: CodeTaskRun,
  task: Active,
) {
  // 计数独立于身份 JOIN。已送给模型的要求若无法再验证，不能当作未曾存在而继续交付。
  const expected = await tx.larkMessage.count({
    where: {
      supplementExecutionId: run.executionId,
      supplementState: { in: ['PROCESSING', 'CONSUMED'] },
    },
  });
  const rows = await tx.$queryRaw<Row[]>`
    SELECT m.id,i.instruction,m."supplementState" AS state,m."supplementBatch" AS batch,
      b.id AS "bindingId",b.version,b."githubUserId",b."githubLogin"
    FROM "LarkMessage" m JOIN "Invocation" i ON i.id=m."invocationId"
    JOIN "LarkMessage" root ON root.id=m."supplementTargetId" AND root."appId"=m."appId"
      AND root."tenantKey"=m."tenantKey" AND root."chatId"=m."chatId" AND root."chatType"=m."chatType"
    JOIN "Invocation" original ON original.id=root."invocationId" AND original."workspaceId"=i."workspaceId"
      AND original."conversationKey"=i."conversationKey" AND (m."chatType"='GROUP' OR original."actorId"=i."actorId")
    JOIN "WorkspaceMember" member ON member."workspaceId"=i."workspaceId" AND member.id=i."actorId"
      AND member."larkOpenId"=m."senderOpenId" AND member.active AND member.role IN ('OPERATOR','ADMIN')
    JOIN "GitHubIdentityBinding" b ON b."workspaceId"=i."workspaceId" AND b."actorId"=member.id
      AND b.id=m."supplementBindingId" AND b.version=m."supplementBindingVersion"
      AND b."githubUserId"=member."githubUserId" AND b."invalidatedAt" IS NULL
    WHERE m."supplementExecutionId"=${run.executionId} AND root.id=${task.targetId}
      AND m."ingressSequence">root."ingressSequence" AND i."workspaceId"=${scope.workspaceId}
      AND i.source='FEISHU' AND i.anchor='MESSAGE' AND i."repositoryId" IS NULL
      AND i."sourceEventId"=concat(m."appId",':',m."tenantKey",':',m."messageId")
      AND m.kind='SUPPLEMENT' AND m."contextSource"='CODE_SUPPLEMENT' AND m."processingState"='RECORDED'
      AND m."supplementState" IN ('PENDING','PROCESSING','CONSUMED') AND m."cancelledAt" IS NULL
      AND NOT EXISTS(SELECT 1 FROM "Job" other WHERE other."invocationId"=i.id)
    ORDER BY m."ingressSequence" FOR SHARE OF member,b`;
  const valid = rows.filter(
    (row) =>
      isLarkSupplementCandidate(row.instruction) &&
      codexFeishuSupplementTextSchema.safeParse(row.instruction).success &&
      isSafeAnalysisQuestion(row.instruction),
  );
  const included = valid.filter((row) => row.state !== 'PENDING');
  if (
    included.length !== expected ||
    included.some((r) => !r.batch || r.batch > task.batch) ||
    new Set(included.map((r) => r.batch)).size !== task.batch
  )
    return null;
  return valid;
}

type ModelInput = {
  kind: 'model';
  batch: number;
  modelBatch: number;
  batches: { marker: string; supplements: string[] }[];
};
type Step =
  | { kind: 'idle' | 'again' | 'closed'; batch: number }
  | { kind: 'pending'; marker: string; batch: number };
type Decision =
  | Step
  | ModelInput
  | {
      kind: 'delivery';
      target: NonNullable<Awaited<ReturnType<typeof lockCodeTask>>>['delivery'];
    };

async function snapshot(
  tx: Tx,
  scope: CodeTaskScope,
  run: CodeTaskRun,
  action: Action,
  expectedBatch?: number,
) {
  const current = await lockCodeTask(tx, scope, run, action);
  if (
    !current ||
    (expectedBatch !== undefined && current.task.batch !== expectedBatch)
  )
    return null;
  const { task } = current;
  if (action !== 'model' && task.batch !== task.modelBatch) {
    // 同一次工具调用可并发产生多个 PostToolUse。前一批还未发送时不再领取。
    return action === 'poll'
      ? { kind: 'idle' as const, batch: task.batch }
      : null;
  }
  const rows = await readRows(tx, scope, run, task);
  if (!rows) return null;
  const pending = rows.filter((row) => row.state === 'PENDING');
  if (action === 'poll' && pending.length === 0)
    return { kind: 'idle' as const, batch: task.batch };
  return { kind: 'snapshot' as const, current, rows };
}

export async function prepareCodeTask(
  db: PrismaClient,
  scope: CodeTaskScope,
  run: CodeTaskRun,
  request:
    | { action: 'poll' | 'stop' | 'delivery'; batch: number }
    | { action: 'model' | 'bootstrap' },
): Promise<Decision | null> {
  const { action } = request;
  const expected = 'batch' in request ? request.batch : undefined;
  const first = await db.$transaction((tx) =>
    snapshot(tx, scope, run, action, expected),
  );
  if (!first || first.kind === 'idle') return first;
  const { task } = first.current;
  // 不跨网络持锁。补充者的权限不能替代发起人的权限，也不能借用其他人的 GitHub 快照。
  const permissions = new Map<string, Promise<boolean>>();
  function permitted(person: Identity) {
    const key = JSON.stringify([
      person.bindingId,
      person.version,
      person.githubUserId,
      person.githubLogin,
    ]);
    let permission = permissions.get(key);
    if (!permission) {
      permission = scope.hasPermission({
        repository: scope.repository,
        repositoryId: scope.repositoryId,
        githubUserId: person.githubUserId,
        githubLogin: person.githubLogin,
      });
      permissions.set(key, permission);
    }
    return permission;
  }
  const checked = new Map<string, Row>();
  const accepted = new Set<string>();
  // 无新批次的模型请求仍复核本地身份，已消费的成员在关窗和实际交付时再次查实时权限。
  const verifyAll = action === 'stop' || action === 'delivery';
  const newBatch = task.batch !== task.modelBatch;
  if (
    (verifyAll || newBatch || action === 'poll' || action === 'bootstrap') &&
    !(await permitted(task))
  )
    return null;
  for (const row of first.rows) {
    const pending = row.state === 'PENDING';
    if (
      pending &&
      (action === 'model' || action === 'delivery' || action === 'bootstrap')
    )
      continue;
    checked.set(row.id, row);
    if (pending || verifyAll || (newBatch && row.batch === task.batch)) {
      if (!(await permitted(row))) {
        if (pending) continue;
        return null;
      }
    }
    accepted.add(row.id);
  }
  return db.$transaction(async (tx): Promise<Decision | null> => {
    const current = await lockCodeTask(tx, scope, run, action);
    if (!current || !isDeepStrictEqual(current, first.current)) return null;
    const rows = await readRows(tx, scope, run, task);
    if (!rows) return null;
    const included = rows.filter((r) => r.state !== 'PENDING');
    if (
      included.some((row) => !isDeepStrictEqual(row, checked.get(row.id))) ||
      included.length !== first.rows.filter((r) => r.state !== 'PENDING').length
    )
      return null;
    const ids = [task.targetId];
    const { workspaceId } = scope;
    const { executionId } = run;
    if (action === 'bootstrap') return { kind: 'idle', batch: task.batch };
    if (action === 'model') {
      const batches = new Map<number, Row[]>();
      for (const row of included) {
        if (!row.batch) return null;
        const group = batches.get(row.batch) ?? [];
        group.push(row);
        batches.set(row.batch, group);
      }
      return {
        kind: 'model',
        batch: task.batch,
        modelBatch: task.modelBatch,
        batches: [...batches.entries()].map(([batch, group]) => ({
          marker: batchMarker(run, batch, group),
          supplements: group.map((r) => r.instruction),
        })),
      };
    }
    const pending = rows.filter((row) => row.state === 'PENDING');
    const where = {
      id: executionId,
      codeSupplementBatch: task.batch,
      codeModelBatch: task.modelBatch,
      codeDeliveryClaimedAt: null,
    };
    if (action === 'delivery') {
      if (pending.length || included.some((row) => row.state !== 'CONSUMED'))
        return null;
      await tx.execution.update({
        where: { ...where, codeSupplementPhase: 'CLOSED' },
        data: { codeDeliveryClaimedAt: new Date() },
      });
      await tx.auditEvent.create({
        data: {
          workspaceId,
          jobId: task.jobId,
          attemptId: run.attemptId,
          action: 'lark.code_delivery_claimed',
          metadata: { executionId, batch: task.batch },
        },
      });
      return { kind: 'delivery', target: current.delivery };
    }
    // 复核期间新到的消息没有实时授权。此时尚未修改任何事实，要求同一 Hook 重新取当前快照。
    if (pending.some((row) => !checked.has(row.id)))
      return { kind: 'again', batch: task.batch };
    const eligible = pending.filter(
      (row) =>
        isDeepStrictEqual(row, checked.get(row.id)) && accepted.has(row.id),
    );
    const outside = current.confirmed
      ? eligible
          .filter((row) => !isConfirmedPlanDetail(row.instruction))
          .map((row) => row.id)
      : [];
    if (outside.length)
      await transitionLarkSupplements(
        tx,
        workspaceId,
        ids,
        'PENDING',
        'NOT_INCLUDED',
        outside,
        executionId,
        'CODE_SCOPE',
      );
    // 本地身份失效的消息已被 JOIN 排除，也必须结算。不能越过一条仍待审核的新消息关窗。
    const acceptedRows = eligible.filter((row) => !outside.includes(row.id));
    const valid = acceptedRows.map((row) => row.id);
    await transitionLarkSupplements(
      tx,
      workspaceId,
      ids,
      'PENDING',
      'NOT_INCLUDED',
      { except: valid },
      executionId,
    );
    if (action === 'stop') {
      // HTTP 成功只说明上游已接收。Stop 证明本轮完成，二者同时成立才确认已纳入。
      await transitionLarkSupplements(
        tx,
        workspaceId,
        ids,
        'PROCESSING',
        'CONSUMED',
        undefined,
        executionId,
      );
    }
    if (valid.length) {
      const next = task.batch + 1;
      await transitionLarkSupplements(
        tx,
        workspaceId,
        ids,
        'PENDING',
        'PROCESSING',
        valid,
        executionId,
        undefined,
        next,
      );
      await tx.execution.update({
        where: { ...where, codeSupplementPhase: 'OPEN' },
        data: { codeSupplementBatch: next },
      });
      return {
        kind: 'pending',
        batch: next,
        marker: batchMarker(run, next, acceptedRows),
      };
    }
    if (action === 'poll') return { kind: 'idle', batch: task.batch };
    await tx.execution.update({
      where: { ...where, codeSupplementPhase: 'OPEN' },
      data: { codeSupplementPhase: 'CLOSED' },
    });
    await tx.auditEvent.create({
      data: {
        workspaceId,
        jobId: task.jobId,
        attemptId: run.attemptId,
        action: 'lark.code_supplements_closed',
        metadata: { executionId, batch: task.batch },
      },
    });
    return { kind: 'closed', batch: task.batch };
  });
}

export async function markCodeTaskModelBatch(
  db: PrismaClient,
  scope: CodeTaskScope,
  run: CodeTaskRun,
  batch: number,
) {
  return db.$transaction(async (tx) => {
    const current = await lockCodeTask(tx, scope, run, 'model');
    if (
      !current ||
      current.task.batch !== batch ||
      current.task.modelBatch !== batch - 1
    )
      return false;
    const updated = await tx.execution.updateMany({
      where: {
        id: run.executionId,
        codeSupplementPhase: 'OPEN',
        codeSupplementBatch: batch,
        codeModelBatch: batch - 1,
      },
      data: { codeModelBatch: batch },
    });
    return updated.count === 1;
  });
}

// 调用者已取得当前 Job 的行锁。失联、取消或失败时不能从领取事实推断模型已完成。
export async function settleCodeTask(
  tx: Tx,
  executionId: string,
  result?: ExecutionResult,
  codeRepository?: string,
) {
  const execution = await tx.execution.findUniqueOrThrow({
    where: { id: executionId },
    select: {
      codeSupplementPhase: true,
      codeModelBatch: true,
      codeSupplementBatch: true,
      codeDeliveryClaimedAt: true,
      attempt: {
        select: {
          job: {
            select: {
              invocation: {
                select: {
                  workspaceId: true,
                  larkMessage: { select: { id: true } },
                  githubAutomationRequest: {
                    select: { repository: true, pullRequestNumber: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!execution.codeSupplementPhase) return true;
  const {
    workspaceId,
    larkMessage: target,
    githubAutomationRequest: request,
  } = execution.attempt.job.invocation;
  if (!target) throw new Error('CODE_SUPPLEMENT_TARGET_MISSING');
  const pr = result?.artifacts.find((item) => item.name === 'pull_request');
  const commit = result?.artifacts.find((item) => item.name === 'commit_sha');
  if ((pr || commit) && !execution.codeDeliveryClaimedAt) return false;
  if (commit && !/^[a-f0-9]{40}$/.test(commit.reference)) return false;
  if (pr) {
    if (!codeRepository || (request && request.repository !== codeRepository))
      return false;
    const base = `https://github.com/${codeRepository}/pull/`;
    if (
      !pr.reference.startsWith(base) ||
      !/^[1-9]\d*$/.test(pr.reference.slice(base.length)) ||
      (request &&
        request.pullRequestNumber !== null &&
        pr.reference !== base + request.pullRequestNumber)
    )
      return false;
  }
  if (
    result?.status === 'COMPLETED' &&
    (execution.codeSupplementPhase !== 'CLOSED' ||
      execution.codeModelBatch !== execution.codeSupplementBatch ||
      !result.checks?.length ||
      !result.testAssessment ||
      !!pr !== !!commit ||
      !!pr !== !!execution.codeDeliveryClaimedAt)
  )
    return false;
  await transitionLarkSupplements(
    tx,
    workspaceId,
    [target.id],
    'PENDING',
    'NOT_INCLUDED',
    undefined,
    executionId,
  );
  await transitionLarkSupplements(
    tx,
    workspaceId,
    [target.id],
    'PROCESSING',
    'UNKNOWN',
    undefined,
    executionId,
  );
  if (execution.codeSupplementPhase === 'OPEN')
    await tx.execution.update({
      where: { id: executionId },
      data: { codeSupplementPhase: 'CLOSED' },
    });
  return true;
}

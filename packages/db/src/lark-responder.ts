import { createHash } from 'node:crypto';
import {
  type CodexFeishuEffort,
  codexFeishuAgentCapabilityId,
  codexFeishuCapabilityId,
  codexFeishuEffortSchema,
  codexFeishuNativeTextSchema,
  codexFeishuSupplementTextSchema,
  codexSmokeRepositoryId,
  createAdmittedSnapshot,
  isOfficeReadGrant,
  nativeCapability,
  nativeWriteGrantsSchema,
  officeBudget,
  officeSafeText,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { enqueueInvocationJob, invocationJobData } from './invocation-service';
import type { ClaimedLarkMessage } from './lark-message';
import { larkRefreshInProgress } from './lark-oauth';
import { isSafeAnalysisQuestion } from './lark-repository-analysis';
import {
  githubAutomationGroupContext,
  isLarkSupplementCandidate,
} from './lark-task-supplement';

// 只限定数据来源与保留协议。是否属于项目技术问答由分诊模型判断。
export function isLarkResponderText(text: string) {
  return (
    codexFeishuSupplementTextSchema.safeParse(text).success &&
    isLarkSupplementCandidate(text) &&
    isSafeAnalysisQuestion(text) &&
    !/(?:@_user_|\b(?:ou|oc|om|cli)_[\w-]+|授权码|飞书授权|密码\s*[:：=]|密钥\s*[:：=]|会议纪要|聊天记录|群消息|通讯录|日历|云盘|妙记|电子表格|建表|查人|群成员|(?:新增|创建|添加|删除|更新|改名)字段)/iu.test(
      text,
    )
  );
}

export function isLarkAgentText(text: string) {
  return isLarkResponderText(text) && officeSafeText(text);
}

type Origin = Pick<
  ClaimedLarkMessage,
  | 'workspaceId'
  | 'actorId'
  | 'senderOpenId'
  | 'conversationKey'
  | 'chatType'
  | 'anchor'
  | 'instruction'
>;

function responderCapability(version: ClaimedLarkMessage['nativeVersion']) {
  if (version === undefined) throw new Error('LARK_NATIVE_VERSION_REQUIRED');
  return nativeCapability(version);
}

// 试点准入由 Gateway 决定。将其绑定到这一次已规范化的消息，不能挪给别的会话或替换正文。
export function larkResponderBinding(
  message: Origin & { responder?: true | 'native'; nativeVersion?: number },
) {
  const {
    workspaceId,
    actorId,
    senderOpenId,
    conversationKey,
    chatType,
    anchor,
    instruction,
  } = message;
  return createHash('sha256')
    .update(
      JSON.stringify([
        ...(message.responder === 'native'
          ? [responderCapability(message.nativeVersion)]
          : []),
        workspaceId,
        actorId,
        senderOpenId,
        conversationKey,
        chatType,
        anchor.appId,
        anchor.tenantKey,
        anchor.chatId,
        anchor.messageId,
        instruction,
      ]),
    )
    .digest('hex');
}

type Scope = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
  allowedGroupChatIds?: readonly string[];
};
// 入站时冻结权限上限和预算。分诊排队期间不能给旧消息增权，执行时还要复核撤权。
export async function recordNativeAdmission(
  tx: Prisma.TransactionClient,
  scope: Scope & {
    messageId: string;
    version: 1 | 2;
    chatId: string;
    actorId: string;
    senderOpenId: string;
    chatType: 'p2p' | 'group';
  },
) {
  const [policy] = await tx.$queryRaw<
    {
      enabled: boolean;
      budget: unknown;
      nativeRevision: number;
      nativeGrants: unknown;
    }[]
  >`
    SELECT enabled, budget, "nativeRevision", "nativeGrants" FROM "LarkOfficePolicy" WHERE "workspaceId"=${scope.workspaceId}
      AND "appId"=${scope.appId} AND "tenantKey"=${scope.tenantKey}
      AND "nativeEnabled" AND "nativeVersion"=${scope.version} FOR SHARE`;
  if (!policy) throw new Error('LARK_NATIVE_DISABLED');
  const budget = officeBudget(policy.budget);
  const connection =
    policy.enabled &&
    (await tx.larkUserConnection.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        actorId: scope.actorId,
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        openId: scope.senderOpenId,
        officeRead: true,
        nativeReadVerified: true,
        refreshExpiresAt: { gt: new Date() },
      },
      select: { grantSequence: true, scopes: true, refreshUncertainAt: true },
    }));
  await tx.larkNativeRun.create({
    data: {
      messageId: scope.messageId,
      version: scope.version,
      ...(scope.version === 2 && {
        revision: policy.nativeRevision,
        grants: nativeWriteGrantsSchema
          .parse(policy.nativeGrants)
          .filter(
            (grant) =>
              grant.memberId === scope.actorId &&
              grant.chat ===
                (scope.chatType === 'p2p' ? 'direct' : scope.chatId),
          ),
      }),
      grant:
        connection &&
        isOfficeReadGrant(connection.scopes) &&
        (!connection.refreshUncertainAt ||
          larkRefreshInProgress(connection.refreshUncertainAt))
          ? connection.grantSequence
          : null,
      privateOnly: scope.chatType === 'p2p',
      deadlineAt: new Date(Date.now() + budget.minutes * 60_000),
      stepsLeft: budget.steps,
      inputLeft: budget.inputTokens,
      outputLeft: budget.outputTokens,
    },
  });
}

type Step =
  | { action: 'begin' | 'react' | 'local' }
  | {
      action: 'codex' | 'codex_agent' | 'native';
      effort: CodexFeishuEffort;
      defaulted?: boolean;
    };

// 锁只覆盖本地授权和状态转移。模型、表情以及远端运行都不得占用事务。
export async function advanceLarkResponder(
  db: PrismaClient,
  scope: Scope,
  message: ClaimedLarkMessage,
  step: Step,
) {
  const {
    workspaceId,
    actorId,
    senderOpenId,
    anchor,
    conversationKey,
    chatType,
    invocationId,
    id,
    instruction,
  } = message;
  const native = message.responder === 'native';
  if (
    !message.responder ||
    workspaceId !== scope.workspaceId ||
    anchor.appId !== scope.appId ||
    anchor.tenantKey !== scope.tenantKey ||
    (chatType === 'group' &&
      !scope.allowedGroupChatIds?.includes(anchor.chatId)) ||
    !(native
      ? codexFeishuNativeTextSchema.safeParse(instruction).success
      : isLarkAgentText(instruction))
  )
    throw new Error('LARK_RESPONDER_SCOPE_DENIED');
  const sourceEventId = `${anchor.appId}:${anchor.tenantKey}:${anchor.messageId}`;
  return db.$transaction(async (tx) => {
    const [owned] = await tx.$queryRaw<{ acknowledgement: string }[]>`
      SELECT m."acknowledgement" FROM "LarkMessage" m
      JOIN "Invocation" i ON i.id=m."invocationId"
      JOIN "WorkspaceMember" a ON a."workspaceId"=i."workspaceId" AND a.id=i."actorId"
        AND a."larkOpenId"=m."senderOpenId" AND a.active
      WHERE m.id=${id} AND i.id=${invocationId} AND i."workspaceId"=${workspaceId}
        AND i."actorId"=${actorId} AND i."source"='FEISHU' AND i."anchor"='MESSAGE'
        AND i."conversationKey"=${conversationKey} AND i."sourceEventId"=${sourceEventId}
        AND i.instruction=${instruction} AND i."repositoryId" IS NULL
        AND m."appId"=${anchor.appId} AND m."tenantKey"=${anchor.tenantKey}
        AND m."chatId"=${anchor.chatId} AND m."messageId"=${anchor.messageId}
        AND m."chatType"=${chatType === 'group' ? 'GROUP' : 'P2P'}::"LarkChatType"
        AND m."senderOpenId"=${senderOpenId} AND m."responderBinding"=${larkResponderBinding(message)}
        AND m.kind IN ('CHAT','CONVERSATION') AND m."contextSource" IN ('UNCLASSIFIED',${githubAutomationGroupContext})
        AND m."processingState"='CLAIMED' AND m."processingFinishedAt" IS NULL
        AND m."processingStartedAt" >= ${new Date(Date.now() - 10 * 60_000)}
        AND m."cancelledAt" IS NULL AND m."finalReply"='PENDING'
        AND (SELECT n.version FROM "LarkNativeRun" n WHERE n."messageId"=m.id)
          IS NOT DISTINCT FROM ${native ? message.nativeVersion : null}::integer
        AND NOT EXISTS (SELECT 1 FROM "Job" j WHERE j."invocationId"=i.id)
        AND NOT EXISTS (SELECT 1 FROM "LarkToolOperation" o WHERE o."invocationId"=i.id)
      FOR UPDATE OF m,i FOR SHARE OF a`;
    if (!owned) throw new Error('LARK_RESPONDER_CLAIM_LOST');
    if (step.action === 'begin' || step.action === 'react') {
      if (owned.acknowledgement !== 'PENDING')
        throw new Error('LARK_RESPONDER_ALREADY_CLAIMED');
      if (step.action === 'react')
        await tx.larkMessage.update({
          where: { id },
          data: { acknowledgement: 'CLAIMED', acknowledgementAt: new Date() },
        });
      return;
    }
    if (!['SENT', 'UNKNOWN'].includes(owned.acknowledgement))
      throw new Error('LARK_RESPONDER_REACTION_REQUIRED');
    if (native !== (step.action === 'native'))
      throw new Error('LARK_RESPONDER_INVALID_TARGET');
    if (step.action === 'local') {
      await tx.larkMessage.update({
        where: { id },
        data: { responderBinding: null },
      });
      await tx.auditEvent.create({
        data: {
          workspaceId,
          actorId,
          action: 'lark.responder_out_of_scope',
          metadata: { invocationId },
        },
      });
      return;
    }
    if (
      step.action !== 'codex' &&
      step.action !== 'codex_agent' &&
      step.action !== 'native'
    )
      throw new Error('LARK_RESPONDER_INVALID_TARGET');
    const capabilityId = native
      ? responderCapability(message.nativeVersion)
      : step.action === 'codex_agent'
        ? codexFeishuAgentCapabilityId
        : codexFeishuCapabilityId;
    const effort = codexFeishuEffortSchema.parse(step.effort);
    const repository = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "WorkspaceRepository" WHERE "workspaceId"=${workspaceId}
        AND "providerRepositoryId"=${codexSmokeRepositoryId} AND enabled FOR SHARE`;
    if (repository.length !== 1) throw new Error('LARK_RESPONDER_SCOPE_DENIED');
    await tx.larkMessage.update({
      where: { id },
      data: {
        kind: 'CODEX_FEISHU_QA',
        contextSource: 'UNCLASSIFIED',
        processingState: 'QUEUED',
        processingStartedAt: null,
        responderBinding: null,
        codexCardDelivery: 'PENDING',
        codexEffort: effort,
      },
    });
    const { job } = await tx.invocation.update({
      where: { id: invocationId, workspaceId, actorId },
      data: {
        repositoryId: codexSmokeRepositoryId,
        job: {
          create: invocationJobData(
            conversationKey,
            `feishu:message:${sourceEventId}`,
            createAdmittedSnapshot(capabilityId, 'feishu'),
          ),
        },
      },
      select: { job: { select: { id: true } } },
    });
    if (!job) throw new Error('LARK_RESPONDER_JOB_MISSING');
    await enqueueInvocationJob(tx, job.id);
    await tx.auditEvent.create({
      data: {
        workspaceId,
        actorId,
        jobId: job.id,
        action: 'lark.responder_dispatched',
        metadata: {
          invocationId,
          capabilityId,
          effort,
          ...(native && { defaulted: step.defaulted === true }),
        },
      },
    });
    return job.id;
  });
}

// 若派发已提交但事务回执丢失，原消息已不再待分诊，绝不覆盖它或发第二条失败回复。
export async function failLarkResponder(
  db: PrismaClient,
  message: ClaimedLarkMessage,
  reason: 'disabled' | 'model' | 'reaction' | 'dispatch' | 'scope',
) {
  const { workspaceId, actorId, invocationId, id, anchor } = message;
  await db.$transaction(async (tx) => {
    const failed = await tx.larkMessage.updateMany({
      where: {
        id,
        invocationId,
        appId: anchor.appId,
        tenantKey: anchor.tenantKey,
        kind: { in: ['CHAT', 'CONVERSATION'] },
        processingState: 'CLAIMED',
        responderBinding: larkResponderBinding(message),
        cancelledAt: null,
        invocation: { workspaceId, actorId, job: { is: null } },
      },
      data: {
        processingState: 'FAILED',
        processingFinishedAt: new Date(),
        ...(message.responder === 'native' && { finalReply: 'SKIPPED' }),
      },
    });
    if (!failed.count) return;
    await tx.larkMessage.updateMany({
      where: { id, invocationId, acknowledgement: 'PENDING' },
      data: { acknowledgement: 'SKIPPED' },
    });
    await tx.auditEvent.create({
      data: {
        workspaceId,
        actorId,
        action: 'lark.responder_failed',
        metadata: { invocationId, reason },
      },
    });
  });
}

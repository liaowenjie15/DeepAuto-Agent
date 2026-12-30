import {
  classifyConversationSource,
  isSafeExecutionSummary,
  officeControl,
} from '@deepauto/contracts';
import type {
  LarkSupplementExclusionReason,
  LarkSupplementState,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import { inspectLarkChatSupplement } from './lark-active-task';
import { isSafeAnalysisQuestion } from './lark-repository-analysis';

type Transaction = Prisma.TransactionClient;
type Incoming = Parameters<typeof inspectLarkChatSupplement>[1];
export type LarkChatSupplementScope = Omit<
  Incoming,
  | 'rootMessageId'
  | 'parentMessageId'
  | 'messageId'
  | 'larkMessageId'
  | 'codexPilot'
  | 'analysisOnly'
  | 'analysisRepository'
  | 'codeReply'
>;

export const githubAutomationGroupContext = 'GITHUB_AUTOMATION_GROUP';

// 云端只读问答可以讨论方案，命令、资源和显式确认仍走各自的准入路径。
export function isLarkSupplementCandidate(
  instruction: string,
  localOnly = false,
) {
  const text = instruction.trim();
  if (officeControl(text)) return false;
  const source = classifyConversationSource(text);
  return (
    (localOnly ? source === 'UNCLASSIFIED' : source !== 'RESOURCE_BOUND') &&
    !/^(?:\/|确认|授权新增字段|建表状态)|\b(?:base|bitable|PR|pull request|confirm delete)\b|数据表|确认删除|doc[_\s-]?id|record[_\s-]?id/iu.test(
      text,
    ) &&
    !/^(?:继续(?:创建|执行)?(?:\s*v\d+)?|取消(?:建表)?|开始执行|execute|go ahead)[。！!\s]*$/iu.test(
      text,
    )
  );
}

export function isLarkChatSupplementText(instruction: string) {
  return isLarkSupplementCandidate(instruction, true);
}

// 追加、取件和停止接收都先锁原消息。锁后另发查询读取已提交的补充，不跨模型调用持锁。
async function lockChat(
  tx: Transaction,
  scope: LarkChatSupplementScope,
  targetInvocationId: string,
  action: 'open' | 'append' | 'consume',
) {
  const { workspaceId, appId, tenantKey, chatId, chatType, conversationKey } =
    scope;
  const direct = chatType === 'p2p';
  if (!direct && !scope.allowedGroupChatIds.includes(chatId)) return null;
  const [target] = await tx.$queryRaw<
    { id: string; ingressSequence: bigint }[]
  >`
    SELECT m."id", m."ingressSequence" FROM "LarkMessage" m
    JOIN "Invocation" i ON i."id" = m."invocationId"
    JOIN "WorkspaceMember" owner ON owner."workspaceId" = i."workspaceId"
      AND owner."id" = i."actorId" AND owner."larkOpenId" = m."senderOpenId" AND owner."active"
    JOIN "WorkspaceMember" actor ON actor."workspaceId" = i."workspaceId"
      AND actor."id" = ${scope.actorId} AND actor."larkOpenId" = ${scope.senderOpenId} AND actor."active"
    WHERE i."id" = ${targetInvocationId} AND i."workspaceId" = ${workspaceId}
      AND i."source" = 'FEISHU' AND i."anchor" = 'MESSAGE' AND i."conversationKey" = ${conversationKey}
      AND i."sourceEventId" = concat(m."appId", ':', m."tenantKey", ':', m."messageId")
      AND i."repositoryId" IS NULL AND NOT EXISTS (SELECT 1 FROM "Job" j WHERE j."invocationId" = i."id")
      AND NOT EXISTS (SELECT 1 FROM "LarkToolOperation" op WHERE op."invocationId" = i."id")
      AND m."appId" = ${appId} AND m."tenantKey" = ${tenantKey} AND m."chatId" = ${chatId}
      AND m."chatType" = ${direct ? 'P2P' : 'GROUP'}::"LarkChatType"
      AND (${!direct && action === 'append'} OR actor."id" = owner."id")
      AND m."kind" IN ('CHAT', 'CONVERSATION') AND m."contextSource" IN ('UNCLASSIFIED', ${githubAutomationGroupContext})
      AND m."processingState" = 'CLAIMED' AND m."processingFinishedAt" IS NULL AND m."cancelledAt" IS NULL
      AND m."processingStartedAt" >= ${new Date(Date.now() - 10 * 60_000)}
      AND (CASE WHEN ${action === 'open'} THEN m."acceptingSupplements" IS NULL ELSE m."acceptingSupplements" IS TRUE END)
    FOR UPDATE OF m FOR SHARE OF owner, actor`;
  return target;
}

// 在原消息锁内与最后查空、取消和投递互斥。普通聊天允许群成员协作的规则不适用于本人 OAuth。
async function lockOfficeSupplement(
  tx: Transaction,
  input: Incoming,
  targetId: string,
) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
 SELECT m.id FROM "LarkMessage" m JOIN "Invocation" i ON i.id=m."invocationId"
 JOIN "LarkOfficeRun" r ON r."messageId"=m.id
 JOIN "WorkspaceMember" a ON a.id=i."actorId" AND a."workspaceId"=i."workspaceId"
 WHERE m.id=${targetId} AND i."workspaceId"=${input.workspaceId} AND i."actorId"=${input.actorId}
 AND i."conversationKey"=${input.conversationKey} AND i."source"='FEISHU' AND i.anchor='MESSAGE'
 AND m."appId"=${input.appId} AND m."tenantKey"=${input.tenantKey} AND m."chatId"=${input.chatId}
 AND m."senderOpenId"=${input.senderOpenId} AND a.active AND a."larkOpenId"=m."senderOpenId"
 AND m."processingState"='CLAIMED' AND m."contextSource"='OFFICE_READ' AND m."finalReply"='PENDING'
 AND m."cancelledAt" IS NULL AND m."processingFinishedAt" IS NULL AND r.accepting AND r."deadlineAt">clock_timestamp()
 FOR UPDATE OF m,r`;
  return rows.length === 1;
}

export async function admitLarkChatSupplement(
  tx: Transaction,
  input: Incoming & { instruction: string; safeText: boolean },
) {
  const decision = await inspectLarkChatSupplement(
    tx,
    input,
    isLarkChatSupplementText(input.instruction),
  );
  if (!decision || decision.kind === 'NEW') return false;
  const round = decision.kind === 'APPEND' ? decision.round : null;
  const code = decision.kind === 'APPEND' && decision.code;
  const accepted =
    decision.kind === 'APPEND' &&
    code !== 'DIFFERENT' &&
    (decision.office
      ? input.officeText &&
        isSafeExecutionSummary(input.instruction) &&
        Buffer.byteLength(input.instruction) <= 12000 &&
        (await lockOfficeSupplement(tx, input, decision.targetMessageId))
      : round
        ? input.safeText &&
          (!decision.binding || isSafeAnalysisQuestion(input.instruction))
        : (await lockChat(tx, input, decision.targetInvocationId, 'append'))
            ?.id === decision.targetMessageId);
  const linked = accepted || code === 'DIFFERENT';
  const targetId =
    linked && decision.kind === 'APPEND' ? decision.targetMessageId : null;
  const state = accepted ? 'PENDING' : 'NOT_INCLUDED';
  // 首次入库事务内改变种类。即使收尾先拿到锁，也不能把已识别的补充改投普通队列。
  const updated = await tx.larkMessage.updateMany({
    where: {
      id: input.larkMessageId,
      invocationId: input.invocationId,
      kind: input.codeReply?.reserve
        ? 'GITHUB_AUTOMATION'
        : { in: ['CHAT', 'CONVERSATION'] },
      processingState: 'QUEUED',
      invocation: { workspaceId: input.workspaceId, actorId: input.actorId },
    },
    data: {
      kind: 'SUPPLEMENT',
      responderBinding: null,
      processingState: 'RECORDED',
      supplementTargetId: targetId,
      supplementExecutionId: linked && round ? round.executionId : null,
      supplementState: state,
      ...(decision.kind === 'APPEND' && decision.office
        ? { contextSource: 'OFFICE_SUPPLEMENT' }
        : code ||
            decision.reason === 'CODE_CLOSED' ||
            decision.reason === 'CODE_PERMISSION'
          ? { contextSource: 'CODE_SUPPLEMENT' }
          : {}),
      ...(code === 'DIFFERENT' && { supplementExclusionReason: 'CODE_TARGET' }),
      ...(linked &&
        decision.kind === 'APPEND' &&
        decision.binding && {
          supplementBindingId: decision.binding.id,
          supplementBindingVersion: decision.binding.version,
        }),
      acknowledgement: accepted ? 'PENDING' : 'SKIPPED',
      finalReply: accepted ? 'SKIPPED' : 'PENDING',
    },
  });
  if (updated.count !== 1) throw new Error('LARK_SUPPLEMENT_ADMISSION_LOST');
  await tx.auditEvent.create({
    data: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      action: 'lark.supplement_received',
      metadata: {
        invocationId: input.invocationId,
        targetMessageId: targetId,
        ...(accepted && round && { executionId: round.executionId }),
        state,
        reason:
          decision.kind === 'APPEND' && !accepted ? 'CHANGED' : decision.reason,
      },
    },
  });
  return state;
}

export async function openLarkChatSupplements(
  db: PrismaClient,
  scope: LarkChatSupplementScope,
) {
  await db.$transaction(async (tx) => {
    const target = await lockChat(tx, scope, scope.invocationId, 'open');
    if (!target) throw new Error('LARK_SUPPLEMENT_TARGET_UNAVAILABLE');
    await tx.larkMessage.update({
      where: { id: target.id },
      data: { acceptingSupplements: true },
    });
  });
}

export async function transitionLarkSupplements(
  tx: Transaction,
  workspaceId: string,
  targetIds: string[],
  from: 'PENDING' | 'PROCESSING',
  to: Exclude<LarkSupplementState, 'PENDING'>,
  ids?: string[] | { except: string[] },
  executionId: string | null = null,
  exclusionReason?: LarkSupplementExclusionReason,
  batch?: number,
) {
  const rows = await tx.larkMessage.updateManyAndReturn({
    where: {
      kind: 'SUPPLEMENT',
      processingState: 'RECORDED',
      supplementTargetId: { in: targetIds },
      supplementExecutionId: executionId,
      supplementState: from,
      invocation: { workspaceId, source: 'FEISHU' },
      ...(ids && {
        id: Array.isArray(ids) ? { in: ids } : { notIn: ids.except },
      }),
    },
    data: {
      supplementState: to,
      supplementExclusionReason: exclusionReason,
      ...(batch !== undefined && { supplementBatch: batch }),
      ...(to === 'NOT_INCLUDED' || to === 'UNKNOWN'
        ? { finalReply: 'PENDING' }
        : {}),
    },
    select: { id: true, supplementTargetId: true },
  });
  if (Array.isArray(ids) && rows.length !== ids.length)
    throw new Error('LARK_SUPPLEMENT_CLAIM_LOST');
  if (rows.length)
    await tx.auditEvent.createMany({
      data: rows.map(({ id, supplementTargetId }) => ({
        workspaceId,
        action: 'lark.supplement_transition',
        metadata: {
          messageId: id,
          targetMessageId: supplementTargetId,
          ...(executionId && { executionId }),
          from,
          to,
          ...(exclusionReason && { exclusionReason }),
        },
      })),
    });
}

// 一步成功后才能确认上一步取出的消息。最后一次查空与关闭窗口在同一把锁下完成。
export async function advanceLarkChatSupplements(
  db: PrismaClient,
  scope: LarkChatSupplementScope,
  step: {
    consumed?: string[];
    notDelivered?: string[];
    canContinue: boolean;
  },
) {
  return db.$transaction(
    async (tx) => {
      const target = await lockChat(tx, scope, scope.invocationId, 'consume');
      if (!target) throw new Error('LARK_SUPPLEMENT_TARGET_UNAVAILABLE');
      if (step.consumed?.length)
        await transitionLarkSupplements(
          tx,
          scope.workspaceId,
          [target.id],
          'PROCESSING',
          'CONSUMED',
          step.consumed,
        );
      if (step.notDelivered?.length)
        await transitionLarkSupplements(
          tx,
          scope.workspaceId,
          [target.id],
          'PROCESSING',
          'NOT_INCLUDED',
          step.notDelivered,
        );
      const pending = step.canContinue
        ? await tx.$queryRaw<{ id: string; instruction: string }[]>`
          SELECT m."id", i."instruction" FROM "LarkMessage" m
          JOIN "Invocation" i ON i."id" = m."invocationId"
          JOIN "WorkspaceMember" a ON a."workspaceId" = i."workspaceId"
            AND a."id" = i."actorId" AND a."larkOpenId" = m."senderOpenId" AND a."active"
          WHERE m."supplementTargetId" = ${target.id} AND m."supplementState" = 'PENDING'
            AND m."supplementExecutionId" IS NULL
            AND m."kind" = 'SUPPLEMENT' AND m."processingState" = 'RECORDED'
            AND m."appId" = ${scope.appId} AND m."tenantKey" = ${scope.tenantKey} AND m."chatId" = ${scope.chatId}
            AND m."chatType" = ${scope.chatType === 'p2p' ? 'P2P' : 'GROUP'}::"LarkChatType"
            AND (m."chatType" = 'GROUP' OR a."id" = ${scope.actorId})
            AND m."ingressSequence" > ${target.ingressSequence}
            AND i."workspaceId" = ${scope.workspaceId} AND i."conversationKey" = ${scope.conversationKey}
            AND i."source" = 'FEISHU' AND i."anchor" = 'MESSAGE'
            AND i."sourceEventId" = concat(m."appId", ':', m."tenantKey", ':', m."messageId")
          ORDER BY m."ingressSequence" FOR SHARE OF a`
        : [];
      if (pending.length) {
        await transitionLarkSupplements(
          tx,
          scope.workspaceId,
          [target.id],
          'PENDING',
          'PROCESSING',
          pending.map(({ id }) => id),
        );
      } else {
        await tx.larkMessage.update({
          where: { id: target.id },
          data: { acceptingSupplements: false },
        });
      }
      return pending;
    },
    { isolationLevel: 'ReadCommitted' },
  );
}

// 由已赢得原 Job 终态的事务调用，未投递和结果未知必须区分。
export async function settleLarkAnalysisSupplements(
  tx: Transaction,
  workspaceId: string,
  invocationId: string,
  executionId: string,
  consumed: boolean,
) {
  const target = await tx.larkMessage.findFirstOrThrow({
    where: {
      invocationId,
      kind: 'REPOSITORY_ANALYSIS',
      invocation: { workspaceId, source: 'FEISHU' },
    },
    select: { id: true },
  });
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
    consumed ? 'CONSUMED' : 'UNKNOWN',
    undefined,
    executionId,
  );
}

// 由持有原消息终态更新锁的事务调用。崩溃时不能把已取出但未确认的消息当成可重发。
export async function settleLarkChatSupplements(
  tx: Transaction,
  workspaceId: string,
  targetIds: string[],
) {
  if (!targetIds.length) return;
  await transitionLarkSupplements(
    tx,
    workspaceId,
    targetIds,
    'PENDING',
    'NOT_INCLUDED',
  );
  await transitionLarkSupplements(
    tx,
    workspaceId,
    targetIds,
    'PROCESSING',
    'UNKNOWN',
  );
}

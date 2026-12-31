import {
  officeRunLimits as limits,
  nativeWriteGrantsSchema,
  officeBudget,
  officeContextLifetimeMs,
  officeControl,
  officeReadScopes,
  officeReadSource,
  requestedOfficeBudget,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import type { ClaimedLarkMessage } from './lark-message';
import {
  issueLarkGrant,
  type LarkConnectionOwner,
  larkConnectionKey,
  larkRefreshInProgress,
  lockLarkMember,
  officeAuthorizationStatus,
  officeEnabled,
  waitForLarkRefresh,
} from './lark-oauth';
import {
  queueOfficeTerminal,
  recordOfficeAdmissionStops,
} from './lark-office-notice';
import {
  assertOfficeLease,
  closeOfficeRuns,
  createOfficeRun,
  OfficeBudgetExhausted,
  type OfficeCoverage,
  type OfficeLease,
  officeNow,
} from './lark-office-run';
import { transitionLarkSupplements } from './lark-task-supplement';
import type { LarkTokenCipher } from './lark-token-cipher';
import {
  larkMentions,
  resolveTeamMembers,
  type TeamMemberLookup,
} from './team-directory';

type Tx = Prisma.TransactionClient;
export type OfficeOwner = LarkConnectionOwner & {
  invocationId: string;
  conversationKey: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  allowedGroupChatIds: readonly string[];
};
export type OfficeRequest = OfficeOwner & { grant: bigint; lease: OfficeLease };
function tenant({ workspaceId, appId, tenantKey }: LarkConnectionOwner) {
  return { workspaceId, appId, tenantKey };
}

function currentMessage(owner: OfficeOwner) {
  if (
    owner.chatType === 'group' &&
    !owner.allowedGroupChatIds.includes(owner.chatId)
  )
    throw new Error('Lark office group outside scope');
  return {
    invocationId: owner.invocationId,
    appId: owner.appId,
    tenantKey: owner.tenantKey,
    chatId: owner.chatId,
    senderOpenId: owner.expectedOpenId,
    chatType: owner.chatType === 'p2p' ? 'P2P' : 'GROUP',
    kind: { in: ['CHAT', 'CONVERSATION'] },
    cancelledAt: null,
    acceptingSupplements: null,
    processingState: 'CLAIMED',
    processingFinishedAt: null,
    finalReply: 'PENDING',
    finalText: null,
    invocation: {
      workspaceId: owner.workspaceId,
      actorId: owner.actorId,
      conversationKey: owner.conversationKey,
      source: 'FEISHU',
      anchor: 'MESSAGE',
      repositoryId: null,
      job: null,
      larkToolOperations: { none: {} },
    },
  } satisfies Prisma.LarkMessageWhereInput;
}

async function checkOwner(tx: Tx, owner: OfficeOwner) {
  const role = await lockLarkMember(tx, owner);
  const message = await tx.larkMessage.findFirst({
    where: currentMessage(owner),
    select: {
      id: true,
      messageId: true,
      mentions: true,
      officeQueuedAt: true,
      officeGrant: true,
      officeReplyTo: true,
      officeFollowup: true,
      contextSource: true,
      invocation: { select: { sourceEventId: true, instruction: true } },
    },
  });
  const prefix = [
    'feishu',
    owner.appId,
    owner.tenantKey,
    owner.chatId,
    '',
  ].join(':');
  if (
    !message ||
    message.invocation.sourceEventId !==
      [owner.appId, owner.tenantKey, message.messageId].join(':') ||
    !owner.conversationKey.startsWith(prefix) ||
    !owner.conversationKey.slice(prefix.length) ||
    (owner.chatType === 'p2p' && owner.conversationKey !== `${prefix}direct`)
  )
    throw new Error('Lark office request lost ownership');
  return { role, message };
}

export class OfficeAuditUnavailable extends Error {}

// 内部成员资料独立于办公检索开关，仍需核实当前消息的发起者、工作区和会话。
export function lookupLarkTeamMembers(
  db: PrismaClient,
  owner: OfficeOwner,
  instruction: string,
  lookups: readonly TeamMemberLookup[],
) {
  return db.$transaction(async (tx) => {
    const { message } = await checkOwner(tx, owner);
    if (message.officeQueuedAt || message.contextSource === officeReadSource)
      throw new Error('Office request requires a valid lease');
    const mentions = larkMentions.parse(message.mentions ?? []);
    if (
      message.invocation.instruction !== instruction ||
      lookups.some(
        ({ type, value }) =>
          type === 'openId' &&
          value !== owner.expectedOpenId &&
          !mentions.some(
            (m) => m.openId === value && instruction.includes(m.key),
          ),
      )
    )
      throw new Error('Lark member lookup outside the original message');
    await audit(tx, owner, 'member_lookup', { count: lookups.length });
    return resolveTeamMembers(tx, owner.workspaceId, lookups);
  });
}

async function audit(
  tx: Tx,
  owner: OfficeOwner,
  action: string,
  metadata: Prisma.InputJsonObject = {},
) {
  try {
    return await tx.auditEvent.create({
      data: {
        workspaceId: owner.workspaceId,
        actorId: owner.actorId,
        action: `lark.office.${action}`,
        metadata: { invocationId: owner.invocationId, ...metadata },
      },
    });
  } catch {
    throw new OfficeAuditUnavailable('Office audit unavailable');
  }
}

async function cancelOfficeReads(
  tx: Tx,
  workspaceId: string,
  where: Prisma.LarkMessageWhereInput,
) {
  const now = new Date();
  const stopped = await tx.larkMessage.updateManyAndReturn({
    where: {
      ...where,
      contextSource: officeReadSource,
      finalReply: 'PENDING',
      processingState: { in: ['WAITING_OAUTH', 'QUEUED', 'CLAIMED'] },
    },
    data: {
      processingState: 'FAILED',
      cancelledAt: now,
      processingFinishedAt: now,
      finalReply: 'SKIPPED',
    },
    select: { id: true },
  });
  await closeOfficeRuns(
    tx,
    workspaceId,
    stopped.map((m) => m.id),
    'REVOKED',
  );
  for (const m of stopped)
    await queueOfficeTerminal(tx, workspaceId, m.id, 'REVOKED');
}

export async function officeManagement(
  db: PrismaClient,
  owner: OfficeOwner,
  command: NonNullable<ReturnType<typeof officeControl>>,
) {
  return db.$transaction(async (tx) => {
    const { role, message } = await checkOwner(tx, owner);
    if (
      owner.chatType !== 'p2p' ||
      message.officeQueuedAt ||
      officeControl(message.invocation.instruction) !== command
    )
      throw new Error('Lark office private control required');
    const scope = tenant(owner);
    const key = { ...larkConnectionKey(owner), officeRead: true };
    if (
      command === 'native_v1' ||
      command === 'native_v2' ||
      command === 'native_clear' ||
      command === 'native_grants'
    ) {
      if (role !== 'ADMIN') return { kind: 'denied' } as const;
      let requested: unknown = [];
      if (command === 'native_grants') {
        try {
          requested = JSON.parse(
            message.invocation.instruction
              .trim()
              .slice('设置飞书云端写入范围 '.length),
          );
        } catch {
          return { kind: 'invalid_native_grants' } as const;
        }
      }
      const grants = nativeWriteGrantsSchema.safeParse(requested);
      if (!grants.success) return { kind: 'invalid_native_grants' } as const;
      const members = [...new Set(grants.data.map((row) => row.memberId))];
      if (
        grants.data.some(
          (row) =>
            row.chat !== 'direct' &&
            !owner.allowedGroupChatIds.includes(row.chat),
        ) ||
        members.length !==
          (await tx.workspaceMember.count({
            where: {
              workspaceId: owner.workspaceId,
              id: { in: members },
              active: true,
              larkOpenId: { not: null },
            },
          }))
      )
        return { kind: 'invalid_native_grants' } as const;
      const nativeVersion = command === 'native_v1' ? 1 : 2;
      // 修改范围只能收紧在途任务。新开或重新开启时由管理员单独配置，不继承上次授权。
      const changed = await tx.larkOfficePolicy.updateMany({
        where: {
          ...scope,
          nativeEnabled: true,
          ...((command === 'native_grants' || command === 'native_clear') && {
            nativeVersion: 2,
          }),
        },
        data: {
          nativeVersion,
          nativeRevision: { increment: 1 },
          nativeGrants: grants.data,
        },
      });
      if (!changed.count) return { kind: 'native_unavailable' } as const;
      await audit(tx, owner, command, {
        nativeVersion,
        grantCount: grants.data.length,
      });
      return {
        kind: 'native_policy',
        version: nativeVersion,
        count: grants.data.length,
      } as const;
    }
    if (command === 'enable_native' || command === 'disable_native') {
      if (role !== 'ADMIN') return { kind: 'denied' } as const;
      const nativeEnabled = command === 'enable_native';
      await tx.larkOfficePolicy.upsert({
        where: { workspaceId_appId_tenantKey: scope },
        create: { ...scope, nativeEnabled },
        update: {
          nativeEnabled,
          ...(!nativeEnabled && {
            nativeVersion: 1,
            nativeGrants: [],
            nativeRevision: { increment: 1 },
          }),
        },
      });
      await audit(tx, owner, command);
      return { kind: 'native', enabled: nativeEnabled } as const;
    }
    if (command === 'budget') {
      if (role !== 'ADMIN') return { kind: 'denied' } as const;
      const text = message.invocation.instruction.trim();
      const where = { workspaceId_appId_tenantKey: scope };
      if (text === '查看飞书办公检索预算') {
        const policy = await tx.larkOfficePolicy.findUnique({ where });
        return {
          kind: 'budget',
          budget: officeBudget(policy ? policy.budget : null),
        } as const;
      }
      const budget = requestedOfficeBudget(text);
      if (!budget) return { kind: 'invalid_budget' } as const;
      await tx.larkOfficePolicy.upsert({
        where,
        create: { ...scope, budget },
        update: { budget },
      });
      await audit(tx, owner, 'budget', budget);
      return { kind: 'budget', budget } as const;
    }
    if (command === 'enable' || command === 'disable') {
      if (role !== 'ADMIN') return { kind: 'denied' } as const;
      const enabled = command === 'enable';
      await tx.larkOfficePolicy.upsert({
        where: { workspaceId_appId_tenantKey: scope },
        create: { ...scope, enabled },
        update: { enabled },
      });
      if (!enabled) {
        const now = new Date();
        await tx.larkOAuthState.updateMany({
          where: { ...scope, officeRead: true, expiresAt: { gt: now } },
          data: { expiresAt: now },
        });
        await cancelOfficeReads(tx, owner.workspaceId, {
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          invocation: { workspaceId: scope.workspaceId, source: 'FEISHU' },
        });
      }
      await audit(tx, owner, command);
      return { kind: 'policy', enabled } as const;
    }
    if (command === 'revoke') {
      // 同时清除正在换证的只读 state，迟到的回调不能恢复旧连接。写入和评论另行授权。
      await tx.larkOAuthState.deleteMany({ where: key });
      await tx.larkUserConnection.deleteMany({
        where: { ...key, openId: owner.expectedOpenId },
      });
      const bound = {
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        senderOpenId: owner.expectedOpenId,
        contextSource: officeReadSource,
        invocation: { workspaceId: scope.workspaceId, actorId: owner.actorId },
      };
      await tx.larkMessage.updateMany({
        where: { ...bound, officeExpiresAt: { not: null } },
        data: {
          officeContextEncrypted: null,
          officeExpiresAt: null,
          officeDirectChatId: null,
          officeTopicId: null,
        },
      });
      await cancelOfficeReads(tx, owner.workspaceId, bound);
      await audit(tx, owner, 'revoked');
      return { kind: 'revoked' } as const;
    }
    if (command === 'status')
      return {
        kind: 'status',
        ...(await officeAuthorizationStatus(tx, owner)),
      } as const;
    if (!(await officeEnabled(tx, owner))) return { kind: 'disabled' } as const;
    return { kind: 'authorization', ...(await authorize(tx, owner)) } as const;
  });
}

async function authorize(tx: Tx, owner: OfficeOwner, resumeMessageId?: string) {
  const scopes = [...officeReadScopes];
  const state = await issueLarkGrant(tx, {
    ...owner,
    officeRead: true,
    scopes,
    resumeMessageId,
  });
  await audit(tx, owner, 'authorization_requested', {
    resume: !!resumeMessageId,
  });
  return { state, scopes };
}

function referenceScope(
  owner: OfficeOwner & { grant: bigint },
  replyTo: string | null,
): Prisma.LarkMessageWhereInput {
  return {
    appId: owner.appId,
    tenantKey: owner.tenantKey,
    senderOpenId: owner.expectedOpenId,
    contextSource: officeReadSource,
    officeGrant: owner.grant,
    processingState: 'COMPLETED',
    cancelledAt: null,
    finalReply: 'SENT',
    officeContextEncrypted: { not: null },
    officeExpiresAt: { gt: new Date() },
    invocation: {
      workspaceId: owner.workspaceId,
      actorId: owner.actorId,
      source: 'FEISHU',
    },
    AND: [
      {
        OR: [
          {
            chatId: owner.chatId,
            invocation: { conversationKey: owner.conversationKey },
          },
          ...(owner.chatType === 'p2p'
            ? [
                {
                  officeDirectChatId: owner.chatId,
                  chatId: { in: [...owner.allowedGroupChatIds] },
                  chatType: 'GROUP' as const,
                },
              ]
            : []),
        ],
      },
      ...(replyTo
        ? [
            {
              OR: [
                { messageId: replyTo },
                { finalReplyMessageId: replyTo },
                // 群里私发后，原发起人可以在同一话题引用已送达的固定回执继续问。
                {
                  chatId: owner.chatId,
                  chatType: 'GROUP' as const,
                  notifications: {
                    some: {
                      workspaceId: owner.workspaceId,
                      kind: 'OFFICE_RECEIPT',
                      state: 'SENT' as const,
                      providerMessageId: replyTo,
                    },
                  },
                },
              ],
            },
          ]
        : []),
    ],
  };
}

export async function officeRoute(
  db: PrismaClient,
  owner: OfficeOwner,
  instruction: string,
) {
  if (!(await officeEnabled(db, owner))) return null;
  return db.$transaction(async (tx) => {
    const { message } = await checkOwner(tx, owner);
    if (message.invocation.instruction !== instruction)
      throw new Error('Lark office request mismatch');
    if (message.officeQueuedAt)
      return { resume: true, followup: message.officeFollowup };
    const connection = await tx.larkUserConnection.findFirst({
      where: {
        ...larkConnectionKey(owner),
        officeRead: true,
        openId: owner.expectedOpenId,
      },
      select: { grantSequence: true },
    });
    if (!connection) return { resume: false, followup: false };
    const prior = await tx.larkMessage.findFirst({
      where: referenceScope(
        { ...owner, grant: connection.grantSequence },
        message.officeReplyTo,
      ),
      select: { id: true },
    });
    return { resume: false, followup: Boolean(prior) };
  });
}

export async function beginOfficeRead(
  db: PrismaClient,
  owner: OfficeOwner,
  instruction: string,
  followup: boolean,
) {
  return db.$transaction(async (tx) => {
    const { message } = await checkOwner(tx, owner);
    if (
      message.invocation.instruction !== instruction ||
      !(await officeEnabled(tx, owner))
    )
      throw new Error('Lark office not admitted');
    const connection = await tx.larkUserConnection.findFirst({
      where: {
        ...larkConnectionKey(owner),
        officeRead: true,
        openId: owner.expectedOpenId,
      },
      select: {
        officeRead: true,
        grantSequence: true,
        refreshExpiresAt: true,
        accessExpiresAt: true,
        refreshUncertainAt: true,
      },
    });
    const resumed = !!message.officeQueuedAt;
    if (
      resumed &&
      (message.contextSource !== officeReadSource ||
        message.officeGrant !== connection?.grantSequence)
    )
      throw new Error('Lark office resume lost authorization');
    // 同一用户在其他会话中正在换证时，先按当前授权版本登记请求。
    // 首次读取仍须在换证结束后重新通过 requireOfficeRead。
    const ready =
      connection?.officeRead &&
      (!connection.refreshUncertainAt ||
        larkRefreshInProgress(connection.refreshUncertainAt)) &&
      (connection.refreshExpiresAt > new Date() ||
        connection.accessExpiresAt.getTime() > Date.now() + 60000);
    if (!ready || !connection) {
      if (resumed) return { kind: 'expired' } as const;
      const grant = await authorize(tx, owner, message.id);
      const notice = await tx.larkNotification.create({
        data: {
          workspaceId: owner.workspaceId,
          messageId: message.id,
          kind: 'OFFICE_AUTH',
          version: '1',
          state: 'CLAIMED',
          claimedAt: new Date(),
        },
      });
      await tx.larkMessage.update({
        where: { id: message.id, ...currentMessage(owner) },
        data: {
          contextSource: officeReadSource,
          officeFollowup: followup,
          processingState: 'WAITING_OAUTH',
          processingStartedAt: null,
        },
      });
      return { kind: 'wait', noticeId: notice.id, ...grant } as const;
    }
    await tx.larkMessage.update({
      where: { id: message.id, ...currentMessage(owner) },
      data: {
        contextSource: officeReadSource,
        officeFollowup: followup,
        officeGrant: connection.grantSequence,
      },
    });
    await createOfficeRun(
      tx,
      owner,
      message.id,
      owner.chatType === 'p2p' || followup,
    );
    await audit(tx, owner, 'started', { resumed });
    return {
      kind: 'ready',
      grant: connection.grantSequence,
    } as const;
  });
}

export async function finishOfficeNotice(
  db: PrismaClient,
  owner: OfficeOwner,
  id: string,
  providerMessageId?: string,
) {
  await db.larkNotification.update({
    where: {
      id,
      workspaceId: owner.workspaceId,
      state: 'CLAIMED',
      kind: { in: ['OFFICE_AUTH', 'OFFICE_RECEIPT'] },
      message: {
        appId: owner.appId,
        tenantKey: owner.tenantKey,
        senderOpenId: owner.expectedOpenId,
        invocationId: owner.invocationId,
      },
    },
    data: {
      state: providerMessageId ? 'SENT' : 'UNKNOWN',
      sentAt: providerMessageId ? new Date() : null,
      providerMessageId,
    },
  });
}

// 异常可能来自授权提示、正文或群回执。只关闭尚未发起投递的本次读取，
// 不能抢占等待授权的消息、回调已恢复的新领取或已经发出的投递。
export async function stopFailedOfficeRead(
  db: PrismaClient,
  message: ClaimedLarkMessage,
  reason: 'TIMEOUT' | 'UNAVAILABLE' = 'UNAVAILABLE',
) {
  return db.$transaction(async (tx) => {
    const where = {
      id: message.id,
      invocationId: message.invocationId,
      appId: message.anchor.appId,
      tenantKey: message.anchor.tenantKey,
      chatId: message.anchor.chatId,
      senderOpenId: message.senderOpenId,
      contextSource: officeReadSource,
      invocation: {
        workspaceId: message.workspaceId,
        actorId: message.actorId,
      },
    };
    const stopped = await tx.larkMessage.updateMany({
      where: {
        ...where,
        processingState: 'CLAIMED',
        finalReply: 'PENDING',
        officeRun: { is: null },
        officeQueuedAt: message.officeRead ? { not: null } : null,
      },
      data: {
        processingState: 'FAILED',
        processingFinishedAt: new Date(),
        finalReply: 'SKIPPED',
      },
    });
    if (stopped.count) {
      await queueOfficeTerminal(tx, message.workspaceId, message.id, reason);
      await tx.auditEvent.create({
        data: {
          workspaceId: message.workspaceId,
          actorId: message.actorId,
          action: 'lark.office.stopped',
          metadata: { invocationId: message.invocationId, reason },
        },
      });
      return true;
    }
    return Boolean(
      await tx.larkMessage.findFirst({ where, select: { id: true } }),
    );
  });
}

export async function expireOfficeReads(
  db: PrismaClient,
  scope: Pick<OfficeOwner, 'appId' | 'tenantKey' | 'workspaceId'>,
  now = new Date(),
) {
  const where = {
    appId: scope.appId,
    tenantKey: scope.tenantKey,
    contextSource: officeReadSource,
    invocation: { workspaceId: scope.workspaceId },
  };
  await db.$transaction(async (tx) => {
    await tx.larkMessage.updateMany({
      where: { ...where, officeExpiresAt: { lte: now } },
      data: {
        officeContextEncrypted: null,
        officeExpiresAt: null,
        officeDirectChatId: null,
        officeTopicId: null,
      },
    });
    const expired = await tx.larkMessage.updateManyAndReturn({
      where: {
        ...where,
        processingState: 'WAITING_OAUTH',
        finalReply: 'PENDING',
        cancelledAt: null,
        officeAuthorization: {
          is: {
            workspaceId: scope.workspaceId,
            appId: scope.appId,
            tenantKey: scope.tenantKey,
            officeRead: true,
            expiresAt: { lte: now },
          },
        },
      },
      data: {
        processingState: 'FAILED',
        processingFinishedAt: now,
        finalReply: 'SKIPPED',
      },
      select: {
        id: true,
        invocationId: true,
        invocation: { select: { actorId: true } },
      },
    });
    await recordOfficeAdmissionStops(
      tx,
      scope.workspaceId,
      expired,
      'OAUTH_EXPIRED',
    );
    await tx.larkNotification.updateMany({
      where: {
        workspaceId: scope.workspaceId,
        message: where,
        kind: {
          in: [
            'OFFICE_AUTH',
            'OFFICE_RECEIPT',
            'OFFICE_CARD',
            'OFFICE_PROGRESS',
            'OFFICE_TERMINAL',
            'OFFICE_REAUTHORIZE',
          ],
        },
        state: 'CLAIMED',
        claimedAt: { lte: new Date(now.getTime() - 600000) },
      },
      data: { state: 'UNKNOWN' },
    });
  });
}

class RefreshInProgress extends Error {}

async function requireOfficeRead(tx: Tx, owner: OfficeRequest) {
  const { message } = await checkOwner(tx, owner);
  if (
    message.contextSource !== officeReadSource ||
    message.officeGrant !== owner.grant ||
    !(await officeEnabled(tx, owner))
  )
    throw new Error('Lark office read stopped');
  const connection = await tx.larkUserConnection.findFirst({
    where: {
      ...larkConnectionKey(owner),
      openId: owner.expectedOpenId,
      grantSequence: owner.grant,
      officeRead: true,
    },
    select: { scopes: true, refreshUncertainAt: true },
  });
  if (
    connection?.refreshUncertainAt &&
    larkRefreshInProgress(connection.refreshUncertainAt)
  )
    throw new RefreshInProgress();
  if (!connection || connection.refreshUncertainAt)
    throw new Error('Lark office connection changed');
  const run = await assertOfficeLease(tx, owner);
  if (run.usedScopes.some((s) => !connection.scopes.includes(s)))
    throw new Error('Office grant narrowed');
  return { message, scopes: connection.scopes, run };
}

// 查询前必须先写入审计。这里只记受控命令名称和序号，不保存搜索词、资源地址和返回结果。
export async function checkOfficeRead(
  db: PrismaClient,
  owner: OfficeRequest,
  operation?: { name: string; index: number },
) {
  const verify = () =>
    db.$transaction(async (tx) => {
      const { scopes, run } = await requireOfficeRead(tx, owner);
      if (operation) {
        // 留出的收尾时间内只允许复核身份和群可见性。首次读取前的身份校验不扩大资料范围。
        if (
          ![
            'identity',
            'delivery_identity',
            'drive.permission.members.list',
          ].includes(operation.name)
        ) {
          const now = await officeNow(tx);
          if (
            !run.accepting ||
            now.getTime() + limits.summaryMs >= run.deadlineAt.getTime()
          )
            throw new OfficeBudgetExhausted('TIME');
        }
        await tx.larkOfficeRun.update({
          where: { messageId: owner.lease.messageId },
          data: { pending: { increment: 1 } },
        });
        await audit(tx, owner, 'read', {
          operation: operation.name,
          index: operation.index,
          generation: owner.lease.generation,
        });
      }
      return scopes;
    });
  try {
    return await verify();
  } catch (error) {
    if (!(error instanceof RefreshInProgress)) throw error;
    await waitForLarkRefresh(db, owner, true, owner.grant);
    return verify();
  }
}

export async function recordOfficeRead(
  db: PrismaClient,
  owner: OfficeRequest,
  operation: { name: string; index: number },
  outcome:
    | 'ok'
    | 'empty'
    | 'denied'
    | 'missing_scope'
    | 'timeout'
    | 'unknown'
    | 'aborted'
    | 'oversize'
    | 'rejected',
  elapsedMs: number,
  required: readonly string[] = [],
  privateOnly = false,
) {
  return db.$transaction(async (tx) => {
    const { run, scopes } = await requireOfficeRead(tx, owner);
    if (!required.every((s) => scopes.includes(s)))
      throw new Error('Office grant narrowed');
    await tx.larkOfficeRun.update({
      where: { messageId: run.messageId, pending: { gt: 0 } },
      data: {
        pending: { decrement: 1 },
        usedScopes: [...new Set([...run.usedScopes, ...required])],
        privateOnly: run.privateOnly || privateOnly,
        // 未确认的外部操作不能因后续限流或失联而被重放。仍可用其他已确认的只读结果收尾。
        ...(outcome === 'unknown' && { reason: 'UNCERTAIN' }),
      },
    });
    await audit(tx, owner, 'read_finished', {
      operation: operation.name,
      index: operation.index,
      generation: run.generation,
      outcome,
      elapsedMs: Math.round(elapsedMs),
    });
  });
}

export type OfficeModelCharge = { input: number; output: number };
export async function reserveOfficeStep(
  db: PrismaClient,
  owner: OfficeRequest,
  maximum: OfficeModelCharge,
  summary: boolean,
) {
  return db.$transaction(async (tx) => {
    const { run } = await requireOfficeRead(tx, owner);
    const budget = officeBudget(run.budget);
    const steps = run.steps + 1;
    const inputTokens = run.inputTokens + maximum.input;
    const outputTokens = run.outputTokens + maximum.output;
    if (steps > budget.steps - (summary ? 0 : 2))
      throw new OfficeBudgetExhausted('STEPS');
    if (inputTokens > budget.inputTokens - (summary ? 0 : limits.reserveInput))
      throw new OfficeBudgetExhausted(
        'INPUT',
        budget.inputTokens - run.inputTokens,
      );
    if (
      outputTokens >
      budget.outputTokens - (summary ? 0 : limits.reserveOutput)
    )
      throw new OfficeBudgetExhausted('OUTPUT');
    const now = await officeNow(tx);
    if (
      now.getTime() + (summary ? limits.deliveryMs : limits.summaryMs) >=
      run.deadlineAt.getTime()
    )
      throw new OfficeBudgetExhausted('TIME');
    await tx.larkOfficeRun.update({
      where: { messageId: run.messageId },
      data: {
        steps,
        inputTokens,
        outputTokens,
        pending: { increment: 1 },
        ...(summary && { phase: 'SUMMARY' }),
      },
    });
    await audit(tx, owner, 'model_started', {
      generation: run.generation,
      step: steps,
      phase: summary ? 'SUMMARY' : 'SEARCH',
    });
    return steps;
  });
}

export async function settleOfficeStep(
  db: PrismaClient,
  owner: OfficeRequest,
  maximum: OfficeModelCharge,
  actual: Partial<OfficeModelCharge>,
) {
  return db.$transaction(async (tx) => {
    const { run } = await requireOfficeRead(tx, owner);
    const input = actual.input ?? maximum.input;
    const output = actual.output ?? maximum.output;
    if (
      !Number.isSafeInteger(input) ||
      input < 0 ||
      !Number.isSafeInteger(output) ||
      output < 0
    )
      throw new Error('Invalid office usage');
    await tx.larkOfficeRun.update({
      where: { messageId: run.messageId, pending: { gt: 0 } },
      data: {
        pending: { decrement: 1 },
        inputTokens: { increment: input - maximum.input },
        outputTokens: { increment: output - maximum.output },
      },
    });
    await audit(tx, owner, 'model_step', {
      generation: run.generation,
      step: run.steps,
      input,
      output,
      estimated: actual.input === undefined || actual.output === undefined,
    });
  });
}

function referenceContext(owner: OfficeRequest, invocation: string) {
  return JSON.stringify([
    'office-refs',
    owner.workspaceId,
    owner.appId,
    owner.tenantKey,
    owner.actorId,
    owner.expectedOpenId,
    owner.grant.toString(),
    invocation,
  ]);
}

export async function officeHistory(
  db: PrismaClient,
  owner: OfficeRequest,
  cipher: LarkTokenCipher,
) {
  const history = await db.$transaction(async (tx) => {
    const { message } = await requireOfficeRead(tx, owner);
    if (!message.officeFollowup)
      throw new Error('Lark office followup not requested');
    return tx.larkMessage.findMany({
      where: referenceScope(owner, message.officeReplyTo),
      select: {
        invocationId: true,
        officeContextEncrypted: true,
        officeTopicId: true,
      },
      orderBy: { ingressSequence: 'desc' },
      distinct: ['officeTopicId'],
      take: 2,
    });
  });
  if (history.length > 1) return 'ambiguous';
  const [row] = history;
  return row?.officeContextEncrypted && row.officeTopicId
    ? {
        references: cipher.decrypt(
          row.officeContextEncrypted,
          referenceContext(owner, row.invocationId),
        ),
        topic: row.officeTopicId,
      }
    : null;
}

export async function reportOfficeCoverage(
  db: PrismaClient,
  owner: OfficeRequest,
  coverage: string[],
) {
  await db.$transaction(async (tx) => {
    const { run } = await requireOfficeRead(tx, owner);
    if (
      coverage.some(
        (code) =>
          !/^(docs|group|direct|chat|meetings|minutes|tasks|calendar|sheets|base|people)_(pending|read|empty|missing|failed|partial|metadata)$/.test(
            code,
          ),
      )
    )
      throw new Error('Invalid coverage');
    if (run.coverage.join() === coverage.join()) return;
    const now = await officeNow(tx);
    const proposed = new Date(now.getTime() + limits.heartbeatMs);
    await tx.larkOfficeRun.update({
      where: { messageId: run.messageId },
      data: {
        coverage,
        nextProgressAt:
          run.nextProgressAt && run.nextProgressAt < proposed
            ? run.nextProgressAt
            : proposed,
      },
    });
  });
}

export async function takeOfficeSupplements(
  db: PrismaClient,
  owner: OfficeRequest,
  close: boolean | 'stop',
  reason?: OfficeBudgetExhausted['limit'] | 'STALLED' | 'STEP_TIMEOUT',
) {
  return db.$transaction(async (tx) => {
    const { run } = await requireOfficeRead(tx, owner);
    if (!run.accepting) return [];
    if (close === 'stop') {
      // 已无法开展下一轮时，在同一把原消息锁内结束接收，避免连续迟到的补充挤掉已有结果。
      await transitionLarkSupplements(
        tx,
        owner.workspaceId,
        [run.messageId],
        'PENDING',
        'NOT_INCLUDED',
      );
      await tx.larkOfficeRun.update({
        where: { messageId: run.messageId },
        data: { accepting: false, phase: 'CHECKING' },
      });
      if (reason)
        await audit(tx, owner, 'search_limit', {
          generation: run.generation,
          reason,
        });
      return [];
    }
    const pending = await tx.larkMessage.findMany({
      where: {
        supplementTargetId: run.messageId,
        kind: 'SUPPLEMENT',
        supplementState: 'PENDING',
        supplementExecutionId: null,
        processingState: 'RECORDED',
      },
      orderBy: { ingressSequence: 'asc' },
      select: {
        id: true,
        appId: true,
        tenantKey: true,
        chatId: true,
        messageId: true,
        senderOpenId: true,
        mentions: true,
        invocation: {
          select: {
            workspaceId: true,
            actorId: true,
            conversationKey: true,
            sourceEventId: true,
            instruction: true,
          },
        },
      },
    });
    for (const m of pending)
      if (
        m.appId !== owner.appId ||
        m.tenantKey !== owner.tenantKey ||
        m.chatId !== owner.chatId ||
        m.senderOpenId !== owner.expectedOpenId ||
        m.invocation.workspaceId !== owner.workspaceId ||
        m.invocation.actorId !== owner.actorId ||
        m.invocation.conversationKey !== owner.conversationKey ||
        m.invocation.sourceEventId !==
          [owner.appId, owner.tenantKey, m.messageId].join(':')
      )
        throw new Error('Office supplement ownership changed');
    if (pending.length)
      await transitionLarkSupplements(
        tx,
        owner.workspaceId,
        [run.messageId],
        'PENDING',
        'PROCESSING',
        pending.map((m) => m.id),
      );
    else if (close)
      await tx.larkOfficeRun.update({
        where: { messageId: run.messageId },
        data: { accepting: false, phase: 'CHECKING' },
      });
    return pending.map((m) => ({
      id: m.id,
      text: m.invocation.instruction,
      ...(m.mentions !== null && { mentions: larkMentions.parse(m.mentions) }),
    }));
  });
}

export async function finishOfficeSupplements(
  db: PrismaClient,
  owner: OfficeRequest,
  ids: string[],
  consumed: boolean,
) {
  if (!ids.length) return;
  await db.$transaction(async (tx) => {
    const { run } = await requireOfficeRead(tx, owner);
    await transitionLarkSupplements(
      tx,
      owner.workspaceId,
      [run.messageId],
      'PROCESSING',
      consumed ? 'CONSUMED' : 'NOT_INCLUDED',
      ids,
    );
  });
}

export async function claimOfficeResult(
  db: PrismaClient,
  owner: OfficeRequest,
  channel: 'original' | 'private',
  required: string[],
  coverage: OfficeCoverage,
) {
  return db.$transaction(async (tx) => {
    const { message, scopes, run } = await requireOfficeRead(tx, owner);
    if (
      run.pending ||
      run.accepting ||
      (channel === 'original' && owner.chatType === 'group' && run.privateOnly)
    )
      throw new Error('Office delivery gate closed');
    const now = await officeNow(tx);
    if (
      run.deadlineAt.getTime() <= now.getTime() + limits.deliveryMs ||
      !run.leaseUntil ||
      run.leaseUntil <= now
    )
      throw new DOMException('Office deadline passed', 'TimeoutError');
    await tx.larkOfficeRun.update({
      where: { messageId: run.messageId },
      data: { phase: 'DELIVERY', reason: coverage, nextProgressAt: null },
    });
    if (!required.every((s) => scopes.includes(s)))
      throw new Error('Lark office consent changed');
    await audit(tx, owner, 'delivery_claimed', { channel, coverage });
    await tx.larkMessage.update({
      where: {
        id: message.id,
        ...currentMessage(owner),
        officeGrant: owner.grant,
      },
      data: { finalReply: 'CLAIMED', finalReplyAt: now },
    });
    return message.messageId;
  });
}

export async function settleOfficeResult(
  db: PrismaClient,
  owner: OfficeRequest,
  cipher: LarkTokenCipher,
  outcome?:
    | 'REJECTED'
    | {
        replyId: string;
        directChatId?: string;
        references?: string;
        topic?: string;
      },
) {
  return db.$transaction(async (tx) => {
    const rejected = outcome === 'REJECTED';
    const result = rejected ? undefined : outcome;
    const locked = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "WorkspaceMember"
      WHERE "workspaceId"=${owner.workspaceId} AND id=${owner.actorId} AND active AND "larkOpenId"=${owner.expectedOpenId} FOR SHARE`;
    const authorized =
      locked.length === 1 &&
      (await officeEnabled(tx, owner)) &&
      (await tx.larkUserConnection.findFirst({
        where: {
          ...larkConnectionKey(owner),
          openId: owner.expectedOpenId,
          grantSequence: owner.grant,
          officeRead: true,
          refreshUncertainAt: null,
        },
        select: { id: true },
      }));
    const save = authorized && result?.references;
    const updated = await tx.larkMessage.update({
      where: {
        invocationId: owner.invocationId,
        appId: owner.appId,
        tenantKey: owner.tenantKey,
        senderOpenId: owner.expectedOpenId,
        officeGrant: owner.grant,
        contextSource: officeReadSource,
        processingState: 'CLAIMED',
        finalReply: 'CLAIMED',
        officeRun: {
          generation: owner.lease.generation,
          leaseOwner: owner.lease.leaseOwner,
          phase: 'DELIVERY',
        },
        invocation: { workspaceId: owner.workspaceId, actorId: owner.actorId },
      },
      data: {
        processingState: result ? 'COMPLETED' : rejected ? 'FAILED' : 'UNKNOWN',
        processingFinishedAt: new Date(),
        finalReply: result ? 'SENT' : rejected ? 'SKIPPED' : 'UNKNOWN',
        finalReplyMessageId: result?.replyId,
        officeDirectChatId: save ? result?.directChatId : null,
        officeTopicId: save ? (result?.topic ?? owner.invocationId) : null,
        officeContextEncrypted: save
          ? cipher.encrypt(save, referenceContext(owner, owner.invocationId))
          : null,
        officeExpiresAt: save
          ? new Date(Date.now() + officeContextLifetimeMs)
          : null,
      },
      select: { id: true, officeRun: { select: { reason: true } } },
    });
    const reason = result
      ? updated.officeRun?.reason
      : rejected
        ? 'DELIVERY_REJECTED'
        : 'DELIVERY_UNKNOWN';
    if (!reason) throw new Error('Office delivery outcome missing');
    await closeOfficeRuns(tx, owner.workspaceId, [updated.id], reason);
    await audit(
      tx,
      owner,
      result ? 'sent' : rejected ? 'delivery_rejected' : 'delivery_unknown',
    );
    if (authorized && result?.directChatId && owner.chatType === 'group') {
      await tx.larkNotification.create({
        data: {
          workspaceId: owner.workspaceId,
          messageId: updated.id,
          kind: 'OFFICE_RECEIPT',
          version: '1',
        },
      });
    } else await queueOfficeTerminal(tx, owner.workspaceId, updated.id, reason);
  });
}

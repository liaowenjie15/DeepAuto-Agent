import {
  larkOAuthTokenTimeoutMs,
  officeRunLimits as limits,
  officeBudget,
  officeReadSource,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import { larkRefreshInProgress, officeEnabled } from './lark-oauth';
import type { OfficeRequest } from './lark-office-context';
import { type OfficeScope, queueOfficeTerminal } from './lark-office-notice';
import { settleLarkChatSupplements } from './lark-task-supplement';
import { larkMentions } from './team-directory';

type Tx = Prisma.TransactionClient;
export type OfficeWake = { messageId: string; generation: number };
export type OfficeLease = OfficeWake & { leaseOwner: string; deadlineAt: Date };
export type OfficeFailure =
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'AUTHORIZATION'
  | 'AUTH_CHANGED'
  | 'MODEL'
  | 'TRANSIENT'
  | 'UNCERTAIN'
  | 'BUDGET'
  | 'AUDIT'
  | 'IDENTITY'
  | 'LOST';
export type OfficeCoverage = 'COMPLETE' | 'PARTIAL' | 'EMPTY' | 'CLARIFY';
export class OfficeLeaseLost extends Error {}
export class OfficeBudgetExhausted extends Error {
  constructor(
    readonly limit: 'STEPS' | 'INPUT' | 'OUTPUT' | 'TIME' = 'STEPS',
    readonly remaining?: number,
  ) {
    super('Office budget exhausted');
  }
}

export async function officeNow(tx: Tx) {
  const [row] = await tx.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AS now`;
  if (!row) throw new Error('Office clock unavailable');
  return row.now;
}

export async function createOfficeRun(
  tx: Tx,
  scope: OfficeScope,
  messageId: string,
  privateOnly: boolean,
) {
  const now = await officeNow(tx);
  const { workspaceId, appId, tenantKey } = scope;
  const policy = await tx.larkOfficePolicy.findUniqueOrThrow({
    where: { workspaceId_appId_tenantKey: { workspaceId, appId, tenantKey } },
    select: { budget: true, enabled: true },
  });
  if (!policy.enabled) throw new Error('Office unavailable');
  const budget = officeBudget(policy.budget);
  await tx.larkOfficeRun.create({
    data: {
      messageId,
      createdAt: now,
      availableAt: now,
      deadlineAt: new Date(now.getTime() + budget.minutes * 60_000),
      privateOnly,
      budget,
    },
  });
  await tx.larkNotification.updateMany({
    where: {
      workspaceId: scope.workspaceId,
      messageId,
      kind: 'CHAT_WAITING',
      state: 'PENDING',
    },
    data: { state: 'SKIPPED' },
  });
  await tx.larkNotification.create({
    data: {
      messageId,
      workspaceId: scope.workspaceId,
      kind: 'OFFICE_CARD',
      version: '1',
    },
  });
}

function inScope(scope: OfficeScope) {
  return {
    appId: scope.appId,
    tenantKey: scope.tenantKey,
    contextSource: officeReadSource,
    kind: { in: ['CHAT', 'CONVERSATION'] },
    processingState: 'CLAIMED',
    cancelledAt: null,
    processingFinishedAt: null,
    finalText: null,
    acceptingSupplements: null,
    invocation: {
      workspaceId: scope.workspaceId,
      source: 'FEISHU',
      anchor: 'MESSAGE',
      repositoryId: null,
      job: null,
      larkToolOperations: { none: {} },
    },
  } satisfies Prisma.LarkMessageWhereInput;
}

export async function listOfficeWakes(db: PrismaClient, scope: OfficeScope) {
  const now = await officeNow(db);
  return db.larkOfficeRun.findMany({
    where: {
      availableAt: { lte: now },
      leaseOwner: null,
      deadlineAt: { gt: now },
      pending: 0,
      message: { ...inScope(scope), finalReply: 'PENDING' },
    },
    select: { messageId: true, generation: true },
    orderBy: [{ availableAt: 'asc' }, { messageId: 'asc' }],
    take: 64,
  });
}

// 代次只能在原任务锁内递增。所有领取、续约、投递和失联回收均使用同一锁序。
async function lockOfficeTarget(tx: Tx, scope: OfficeScope, wake: OfficeWake) {
  const candidate = await tx.larkMessage.findFirst({
    where: {
      id: wake.messageId,
      ...inScope(scope),
      officeRun: { generation: wake.generation },
    },
    select: { invocation: { select: { actorId: true } } },
  });
  if (!candidate) return null;
  const actorId = candidate.invocation.actorId;
  const [member] = await tx.$queryRaw<
    { active: boolean; larkOpenId: string | null }[]
  >`
 SELECT active,"larkOpenId" FROM "WorkspaceMember" WHERE id=${actorId} AND "workspaceId"=${scope.workspaceId} FOR UPDATE`;
  const enabled = await officeEnabled(tx, scope);
  const [locked] = await tx.$queryRaw<{ id: string }[]>`
 SELECT m.id FROM "LarkMessage" m JOIN "LarkOfficeRun" r ON r."messageId"=m.id
 WHERE m.id=${wake.messageId} AND r.generation=${wake.generation} FOR UPDATE OF m,r`;
  if (!locked) return null;
  const m = await tx.larkMessage.findFirst({
    where: { id: locked.id, ...inScope(scope) },
    select: {
      id: true,
      invocationId: true,
      chatType: true,
      chatId: true,
      messageId: true,
      senderOpenId: true,
      mentions: true,
      officeGrant: true,
      officeFollowup: true,
      finalReply: true,
      finalReplyAt: true,
      officeRun: true,
      invocation: {
        select: {
          actorId: true,
          instruction: true,
          conversationKey: true,
          sourceEventId: true,
          receivedAt: true,
        },
      },
      supplements: {
        where: {
          supplementState: { in: ['PROCESSING', 'CONSUMED', 'UNKNOWN'] },
        },
        take: 1,
        select: { id: true },
      },
    },
  });
  if (
    !m?.officeRun ||
    m.officeRun.generation !== wake.generation ||
    m.invocation.actorId !== actorId
  )
    return null;
  const run = m.officeRun;
  const now = await officeNow(tx);
  const connection =
    m.officeGrant !== null
      ? await tx.larkUserConnection.findFirst({
          where: {
            workspaceId: scope.workspaceId,
            appId: scope.appId,
            tenantKey: scope.tenantKey,
            actorId,
            openId: m.senderOpenId,
            officeRead: true,
            grantSequence: m.officeGrant,
          },
          select: { refreshUncertainAt: true, scopes: true },
        })
      : null;
  const prefix = ['feishu', scope.appId, scope.tenantKey, m.chatId, ''].join(
    ':',
  );
  const authorized =
    enabled &&
    member?.active &&
    member.larkOpenId === m.senderOpenId &&
    m.invocation.sourceEventId ===
      [scope.appId, scope.tenantKey, m.messageId].join(':') &&
    (m.chatType === 'P2P'
      ? m.invocation.conversationKey === `${prefix}direct`
      : scope.allowedGroupChatIds?.includes(m.chatId) &&
        m.invocation.conversationKey.startsWith(prefix) &&
        m.invocation.conversationKey.length > prefix.length) &&
    connection !== null &&
    (!connection.refreshUncertainAt ||
      larkRefreshInProgress(connection.refreshUncertainAt)) &&
    run.usedScopes.every((s) => connection.scopes.includes(s)) &&
    connection.scopes.includes('offline_access');
  return { m, run, authorized, now, actorId, workspaceId: scope.workspaceId };
}
type Locked = NonNullable<Awaited<ReturnType<typeof lockOfficeTarget>>>;

async function auditRun(
  tx: Tx,
  t: Locked,
  action: string,
  details: Prisma.InputJsonObject = {},
) {
  await tx.auditEvent.create({
    data: {
      workspaceId: t.workspaceId,
      actorId: t.actorId,
      action: `lark.office.${action}`,
      metadata: {
        invocationId: t.m.invocationId,
        generation: t.run.generation,
        ...details,
      },
    },
  });
}

export async function closeOfficeRuns(
  tx: Tx,
  workspaceId: string,
  ids: string[],
  reason: string,
) {
  if (!ids.length) return;
  await tx.larkOfficeRun.updateMany({
    where: {
      messageId: { in: ids },
      message: { invocation: { workspaceId }, contextSource: officeReadSource },
    },
    data: {
      phase: 'CLOSED',
      leaseOwner: null,
      leaseUntil: null,
      availableAt: null,
      nextProgressAt: null,
      accepting: false,
      reason,
    },
  });
  await tx.larkNotification.updateMany({
    where: {
      workspaceId,
      messageId: { in: ids },
      state: 'PENDING',
      kind: { in: ['OFFICE_CARD', 'OFFICE_PROGRESS'] },
    },
    data: { state: 'SKIPPED' },
  });
  await settleLarkChatSupplements(tx, workspaceId, ids);
}

async function stopLocked(tx: Tx, t: Locked, reason: OfficeFailure) {
  const { run, m, now, workspaceId } = t;
  const sending = m.finalReply === 'CLAIMED' || m.finalReply === 'UNKNOWN';
  const uncertain = sending || reason === 'UNCERTAIN';
  await tx.larkMessage.update({
    where: { id: m.id, processingState: 'CLAIMED', finalReply: m.finalReply },
    data: {
      processingState: uncertain ? 'UNKNOWN' : 'FAILED',
      finalReply: sending ? 'UNKNOWN' : 'SKIPPED',
      processingFinishedAt: now,
    },
  });
  await closeOfficeRuns(tx, workspaceId, [m.id], reason);
  await auditRun(tx, t, 'stopped', {
    reason,
    phase: run.phase,
    pending: run.pending,
    steps: run.steps,
    sending,
  });
  await queueOfficeTerminal(tx, workspaceId, m.id, reason);
  if (reason === 'AUTHORIZATION' && !sending) {
    await tx.larkNotification.create({
      data: {
        workspaceId,
        messageId: m.id,
        kind: 'OFFICE_REAUTHORIZE',
        version: '1',
      },
    });
  }
}

export async function claimOfficeRun(
  db: PrismaClient,
  scope: OfficeScope,
  wake: OfficeWake,
  leaseOwner: string,
) {
  if (!leaseOwner) throw new Error('Office worker required');
  return db.$transaction(async (tx) => {
    const t = await lockOfficeTarget(tx, scope, wake);
    if (!t) return null;
    const { m, run, now, actorId } = t;
    if (
      m.finalReply !== 'PENDING' ||
      run.leaseOwner ||
      !run.availableAt ||
      run.availableAt > now ||
      run.pending !== 0
    )
      return null;
    if (!t.authorized || m.officeGrant === null || run.deadlineAt <= now) {
      await stopLocked(tx, t, !t.authorized ? 'AUTH_CHANGED' : 'TIMEOUT');
      return null;
    }
    const running = await tx.larkOfficeRun.count({
      where: {
        leaseUntil: { gt: now },
        message: {
          ...inScope(scope),
          senderOpenId: m.senderOpenId,
          invocation: { workspaceId: scope.workspaceId, actorId },
        },
      },
    });
    const other = await tx.larkMessage.findFirst({
      where: {
        id: { not: m.id },
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        contextSource: { not: 'OFFICE_MANAGEMENT' },
        processingState: { in: ['CLAIMED', 'WAITING_PR', 'WAITING_ANALYSIS'] },
        kind: {
          in: [
            'CHAT',
            'CONVERSATION',
            'REPOSITORY_ANALYSIS',
            'FEEDBACK',
            'ATTACHMENT',
            'PLAN_EXECUTION',
          ],
        },
        invocation: {
          workspaceId: scope.workspaceId,
          conversationKey: m.invocation.conversationKey,
        },
      },
      select: { id: true },
    });
    if (running >= limits.memberConcurrency || other) {
      await tx.larkOfficeRun.update({
        where: { messageId: m.id },
        data: { availableAt: new Date(now.getTime() + limits.rescanMs) },
      });
      return null;
    }
    const lease = {
      messageId: m.id,
      generation: run.generation,
      leaseOwner,
      deadlineAt: run.deadlineAt,
    };
    await tx.larkOfficeRun.update({
      where: { messageId: m.id, generation: run.generation, leaseOwner: null },
      data: {
        availableAt: null,
        leaseOwner,
        leaseUntil: new Date(now.getTime() + limits.leaseMs),
        phase: 'SEARCH',
        nextProgressAt: new Date(now.getTime() + limits.heartbeatMs),
      },
    });
    await auditRun(tx, t, 'claimed', {
      waitMs: now.getTime() - run.createdAt.getTime(),
    });
    const request: OfficeRequest = {
      workspaceId: scope.workspaceId,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      actorId,
      invocationId: m.invocationId,
      expectedOpenId: m.senderOpenId,
      chatId: m.chatId,
      chatType: m.chatType === 'GROUP' ? 'group' : 'p2p',
      allowedGroupChatIds: scope.allowedGroupChatIds ?? [],
      conversationKey: m.invocation.conversationKey,
      grant: m.officeGrant,
      lease,
    };
    return {
      request,
      originalMessageId: m.messageId,
      ...(m.mentions !== null && { mentions: larkMentions.parse(m.mentions) }),
      instruction: m.invocation.instruction,
      receivedAt: m.invocation.receivedAt,
      followup: m.officeFollowup,
      privateOnly: run.privateOnly,
      usedScopes: run.usedScopes,
    };
  });
}

export type ClaimedOfficeRun = NonNullable<
  Awaited<ReturnType<typeof claimOfficeRun>>
>;

export async function assertOfficeLease(tx: Tx, owner: OfficeRequest) {
  const { lease } = owner;
  const [row] = await tx.$queryRaw<{ id: string }[]>`
 SELECT m.id FROM "LarkMessage" m JOIN "LarkOfficeRun" r ON r."messageId"=m.id
 WHERE m.id=${lease.messageId} AND m."invocationId"=${owner.invocationId}
   AND m."processingState"='CLAIMED' AND m."finalReply"='PENDING' AND m."cancelledAt" IS NULL
   AND m."contextSource"=${officeReadSource} AND m."officeGrant"=${owner.grant}
   AND r.generation=${lease.generation} AND r."leaseOwner"=${lease.leaseOwner}
   AND r."leaseUntil">clock_timestamp() AND r."deadlineAt">clock_timestamp()
 FOR UPDATE OF m,r`;
  if (!row) throw new OfficeLeaseLost('Office lease unavailable');
  return tx.larkOfficeRun.findUniqueOrThrow({ where: { messageId: row.id } });
}

// 控制通道不等心跳。仅返回已绑定的有效执行标识，不带指令和授权内容。
export async function liveOfficeLeases(
  db: PrismaClient,
  scope: OfficeScope,
  leases: readonly OfficeLease[],
) {
  if (!leases.length) return new Set<string>();
  const rows = await db.$queryRaw<{ owner: string }[]>`
 SELECT r."leaseOwner" AS owner FROM "LarkOfficeRun" r
 JOIN "LarkMessage" m ON m.id=r."messageId"
 JOIN "Invocation" i ON i.id=m."invocationId"
 JOIN "WorkspaceMember" a ON a.id=i."actorId" AND a."workspaceId"=i."workspaceId"
 JOIN "LarkOfficePolicy" p ON p."workspaceId"=i."workspaceId" AND p."tenantKey"=m."tenantKey" AND p."appId"=m."appId"
 JOIN "LarkUserConnection" c ON c."workspaceId"=i."workspaceId" AND c."tenantKey"=m."tenantKey"
 AND c."appId"=m."appId" AND c."actorId"=a.id AND c."openId"=m."senderOpenId" AND c."officeRead"
 WHERE m."appId"=${scope.appId} AND m."tenantKey"=${scope.tenantKey} AND i."workspaceId"=${scope.workspaceId}
 AND a.active AND a."larkOpenId"=m."senderOpenId" AND p.enabled AND c."grantSequence"=m."officeGrant"
 AND c.scopes @> r."usedScopes" AND 'offline_access'=ANY(c.scopes)
 AND (c."refreshUncertainAt" IS NULL OR c."refreshUncertainAt">clock_timestamp()-${larkOAuthTokenTimeoutMs} * interval '1 millisecond')
 AND (r."leaseOwner",r."messageId",r.generation) IN (
   SELECT * FROM unnest(${leases.map((l) => l.leaseOwner)}::text[],${leases.map((l) => l.messageId)}::text[],${leases.map((l) => l.generation)}::int[])
 )
 AND m."processingState"='CLAIMED' AND m."finalReply" IN ('PENDING','CLAIMED') AND m."cancelledAt" IS NULL
 AND r."leaseUntil">clock_timestamp() AND r."deadlineAt">clock_timestamp()`;
  return new Set(rows.map((r) => r.owner));
}

export async function heartbeatOfficeRun(
  db: PrismaClient,
  owner: OfficeRequest,
) {
  return db.$transaction(async (tx) => {
    const t = await lockOfficeTarget(tx, owner, owner.lease);
    if (
      !t?.authorized ||
      t.run.leaseOwner !== owner.lease.leaseOwner ||
      t.m.invocationId !== owner.invocationId ||
      t.m.officeGrant !== owner.grant ||
      t.m.finalReply !== 'PENDING' ||
      !t.run.leaseUntil ||
      t.run.leaseUntil <= t.now ||
      t.run.deadlineAt <= t.now
    )
      return false;
    const { run, now, m } = t;
    const refresh = run.nextProgressAt && run.nextProgressAt <= now;
    await tx.larkOfficeRun.update({
      where: { messageId: m.id },
      data: {
        leaseUntil: new Date(now.getTime() + limits.leaseMs),
        ...(refresh && { nextProgressAt: new Date(now.getTime() + 60_000) }),
      },
    });
    if (refresh) {
      await tx.larkNotification.updateMany({
        where: { messageId: m.id, kind: 'OFFICE_PROGRESS', state: 'PENDING' },
        data: { state: 'SKIPPED' },
      });
      await tx.larkNotification.create({
        data: {
          workspaceId: t.workspaceId,
          messageId: m.id,
          kind: 'OFFICE_PROGRESS',
          version: `${run.generation}-${now.getTime()}`,
        },
      });
    }
    return true;
  });
}

async function recoverLocked(
  tx: Tx,
  t: Locked,
  reason: OfficeFailure,
  delayMs = 0,
) {
  const { run, m, now } = t;
  if (m.finalReply !== 'PENDING') return stopLocked(tx, t, 'UNCERTAIN');
  if (reason === 'AUTHORIZATION') return stopLocked(tx, t, 'AUTHORIZATION');
  if (!t.authorized) return stopLocked(tx, t, 'AUTH_CHANGED');
  if (run.deadlineAt <= now) return stopLocked(tx, t, 'TIMEOUT');
  if (reason !== 'TRANSIENT' && reason !== 'LOST')
    return stopLocked(tx, t, reason);
  if (
    run.pending ||
    run.reason === 'UNCERTAIN' ||
    m.supplements.length ||
    !run.accepting
  )
    return stopLocked(tx, t, 'UNCERTAIN');
  const backoff = limits.retryMs[run.generation - 1];
  const delay = Math.max(backoff ?? 0, delayMs);
  const budget = officeBudget(run.budget);
  if (
    backoff === undefined ||
    now.getTime() + delay + limits.summaryMs >= run.deadlineAt.getTime() ||
    run.steps >= budget.steps - 2 ||
    run.inputTokens >= budget.inputTokens - limits.reserveInput ||
    run.outputTokens >= budget.outputTokens - limits.reserveOutput
  )
    return stopLocked(tx, t, reason);
  await tx.larkOfficeRun.update({
    where: { messageId: m.id, generation: run.generation },
    data: {
      generation: { increment: 1 },
      availableAt: new Date(now.getTime() + delay),
      phase: 'RETRY',
      leaseOwner: null,
      leaseUntil: null,
      nextProgressAt: null,
      privateOnly: run.privateOnly || !!run.usedScopes.length,
    },
  });
  await tx.larkNotification.create({
    data: {
      messageId: m.id,
      workspaceId: t.workspaceId,
      kind: 'OFFICE_PROGRESS',
      version: `retry-${run.generation}`,
    },
  });
  await auditRun(tx, t, 'recovering', { reason, delayMs: delay });
}

export async function failOfficeRun(
  db: PrismaClient,
  owner: OfficeRequest,
  reason: OfficeFailure,
  delayMs?: number,
) {
  await db.$transaction(async (tx) => {
    const t = await lockOfficeTarget(tx, owner, owner.lease);
    if (
      !t ||
      t.m.invocationId !== owner.invocationId ||
      t.m.officeGrant !== owner.grant ||
      t.run.leaseOwner !== owner.lease.leaseOwner ||
      !t.run.leaseUntil ||
      t.run.leaseUntil <= t.now ||
      t.m.finalReply !== 'PENDING'
    )
      return;
    await recoverLocked(tx, t, reason, delayMs);
  });
}

// 只有数据库可以确认失联。发送已领取的任务永远不再交回读取队列。
export async function sweepOfficeRuns(db: PrismaClient, scope: OfficeScope) {
  const now = await officeNow(db);
  const rows = await db.larkOfficeRun.findMany({
    where: {
      message: inScope(scope),
      OR: [
        { deadlineAt: { lte: now } },
        { leaseUntil: { lte: now } },
        {
          message: {
            finalReply: 'CLAIMED',
            finalReplyAt: { lte: new Date(now.getTime() - limits.leaseMs) },
          },
        },
      ],
    },
    select: { messageId: true, generation: true },
    orderBy: { deadlineAt: 'asc' },
    take: 64,
  });
  for (const row of rows)
    await db.$transaction(async (tx) => {
      const t = await lockOfficeTarget(tx, scope, row);
      if (!t) return;
      const { m, run, now } = t;
      if (
        m.finalReply === 'CLAIMED' &&
        m.finalReplyAt &&
        m.finalReplyAt.getTime() > now.getTime() - limits.leaseMs
      )
        return;
      if (
        run.deadlineAt <= now ||
        (run.leaseUntil && run.leaseUntil <= now) ||
        m.finalReply !== 'PENDING'
      )
        await recoverLocked(tx, t, 'LOST');
    });
}

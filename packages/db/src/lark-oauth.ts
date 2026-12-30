import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isOfficeReadGrant,
  larkOAuthTokenTimeoutMs,
  officeReadScopes,
  officeReadSource,
} from '@deepauto/contracts';
import type { Prisma, PrismaClient } from './generated/prisma/client';
import type { LarkTokenCipher } from './lark-token-cipher';

export const larkDocumentPermissionScope = 'docs:permission.member:auth';

export const larkCommentReadScope = 'docs:document.comment:read';
const officeScopes = new Set<string>(officeReadScopes);
const legacyScopes = new Set([
  larkCommentReadScope,
  'offline_access',
  'docx:document:readonly',
  'drive:drive.metadata:readonly',
  'wiki:wiki:readonly',
  'bitable:app:readonly',
  'docx:document:create',
  'docx:document:write_only',
  'base:app:create',
  'base:record:create',
  'base:record:update',
  'base:record:delete',
  'base:table:create',
  'base:table:delete',
  'base:field:create',
  'base:field:update',
  'base:field:delete',
  'space:document:move',
  'space:document:delete',
  larkDocumentPermissionScope,
  'docs:permission.member:create',
  'docs:permission.member:delete',
]);

export type LarkConnectionOwner = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
  actorId: string;
  expectedOpenId: string;
};

export type LarkOAuthGrantState = LarkConnectionOwner & {
  scopes: string[];
  sequence: bigint;
  officeRead: boolean;
  resumeMessageId: string | null;
};

export type LarkStoredTokens = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  scopes: string[];
};

function stateHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function tokenContext(input: {
  officeRead?: boolean;
  workspaceId: string;
  actorId: string;
  appId: string;
  tenantKey: string;
}): string {
  return JSON.stringify([
    input.workspaceId,
    input.actorId,
    input.appId,
    input.tenantKey,
    ...(input.officeRead ? ['office-read'] : []),
  ]);
}

type GrantRequest = LarkConnectionOwner & {
  scopes: readonly string[];
  officeRead?: boolean;
  resumeMessageId?: string;
};

export async function lockLarkMember(
  tx: Prisma.TransactionClient,
  owner: LarkConnectionOwner,
) {
  const rows = await tx.$queryRaw<{ role: string }[]>`
    SELECT "role" FROM "WorkspaceMember"
    WHERE "id" = ${owner.actorId} AND "workspaceId" = ${owner.workspaceId}
      AND active AND "larkOpenId" = ${owner.expectedOpenId} FOR UPDATE`;
  if (!rows[0]) throw new Error('Lark OAuth member is unavailable');
  return rows[0].role;
}

export function larkConnectionKey(owner: LarkConnectionOwner) {
  const { workspaceId, actorId, appId, tenantKey } = owner;
  return { workspaceId, actorId, appId, tenantKey };
}

// 由授权或投递事务持有共享锁，与管理员关闭开关串行。锁不跨飞书或模型请求。
export async function officeEnabled(
  db: Prisma.TransactionClient,
  {
    appId,
    tenantKey,
    workspaceId,
  }: Pick<LarkConnectionOwner, 'appId' | 'tenantKey' | 'workspaceId'>,
) {
  const [policy] = await db.$queryRaw<{ enabled: boolean }[]>`
    SELECT enabled FROM "LarkOfficePolicy"
    WHERE "workspaceId"=${workspaceId} AND "appId"=${appId} AND "tenantKey"=${tenantKey}
    FOR SHARE`;
  return policy?.enabled === true;
}

export async function createLarkOAuthState(
  prisma: PrismaClient,
  input: GrantRequest,
): Promise<string> {
  return prisma.$transaction(async (tx) => {
    await lockLarkMember(tx, input);
    return issueLarkGrant(tx, input);
  });
}

// 在同一事务中关联请求与一次性授权，回调绝不依据 URL 中的任务或用户标识恢复。
export async function issueLarkGrant(
  tx: Prisma.TransactionClient,
  input: GrantRequest,
) {
  const scopes = [...new Set([...input.scopes, 'offline_access'])];
  const allowed = input.officeRead ? officeScopes : legacyScopes;
  if (
    scopes.some((scope) => !allowed.has(scope)) ||
    (input.officeRead && !isOfficeReadGrant(scopes)) ||
    (input.resumeMessageId && !input.officeRead)
  )
    throw new Error('Lark OAuth scope is not registered');
  const state = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  await tx.larkOAuthState.create({
    data: {
      stateHash: stateHash(state),
      ...larkConnectionKey(input),
      expectedOpenId: input.expectedOpenId,
      scopes,
      officeRead: input.officeRead,
      resumeMessageId: input.resumeMessageId,
      expiresAt,
    },
  });
  return state;
}

export async function consumeLarkOAuthState(
  prisma: PrismaClient,
  state: string,
  scope: { appId: string; tenantKey: string; workspaceId: string },
): Promise<LarkOAuthGrantState | null> {
  const usedAt = new Date();
  const [stored] = await prisma.larkOAuthState.updateManyAndReturn({
    where: {
      stateHash: stateHash(state),
      ...scope,
      usedAt: null,
      expiresAt: { gt: usedAt },
      expectedOpenId: { not: null },
    },
    data: { usedAt },
  });
  if (!stored?.expectedOpenId) return null;
  const member = await prisma.workspaceMember.findFirst({
    where: {
      id: stored.actorId,
      workspaceId: scope.workspaceId,
      active: true,
      larkOpenId: stored.expectedOpenId,
    },
    select: { id: true },
  });
  if (!member) return null;
  if (stored.officeRead && !isOfficeReadGrant(stored.scopes)) return null;
  return {
    ...scope,
    actorId: stored.actorId,
    expectedOpenId: stored.expectedOpenId,
    scopes: [...new Set(stored.scopes)],
    sequence: stored.sequence,
    officeRead: stored.officeRead,
    resumeMessageId: stored.resumeMessageId,
  };
}

export async function saveLarkUserConnection(
  prisma: PrismaClient,
  input: {
    state: LarkOAuthGrantState;
    appId: string;
    openId: string;
    tenantKey: string;
    displayName?: string;
    tokens: LarkStoredTokens;
    cipher: LarkTokenCipher;
  },
): Promise<boolean> {
  const { state, tokens, openId, cipher } = input;
  if (state.officeRead && !isOfficeReadGrant(state.scopes)) return false;
  const allowed = state.officeRead ? officeScopes : legacyScopes;
  const actual = [
    ...new Set(
      tokens.scopes.filter(
        (scope) => state.scopes.includes(scope) && allowed.has(scope),
      ),
    ),
  ];
  if (
    openId !== state.expectedOpenId ||
    input.appId !== state.appId ||
    input.tenantKey !== state.tenantKey ||
    !actual.includes('offline_access') ||
    !tokens.refreshToken ||
    !tokens.accessToken ||
    (state.officeRead
      ? !isOfficeReadGrant(actual)
      : state.scopes.some((scope) => !actual.includes(scope)))
  )
    return false;
  const key = { ...larkConnectionKey(state), officeRead: state.officeRead };
  const context = tokenContext(key);
  return prisma.$transaction(async (tx) => {
    await lockLarkMember(tx, state);
    if (state.officeRead && !(await officeEnabled(tx, key))) return false;
    const grant = await tx.larkOAuthState.findFirst({
      where: {
        ...key,
        sequence: state.sequence,
        expectedOpenId: openId,
        usedAt: { not: null },
        expiresAt: { gt: new Date() },
        officeRead: state.officeRead,
        resumeMessageId: state.resumeMessageId,
      },
    });
    if (!grant || actual.some((s) => !grant.scopes.includes(s))) return false;
    const where = { workspaceId_actorId_appId_tenantKey_officeRead: key };
    const previous = await tx.larkUserConnection.findUnique({ where });
    if (
      previous &&
      (previous.openId !== openId || previous.grantSequence >= state.sequence)
    )
      return false;
    if (state.resumeMessageId) {
      const resumed = await tx.larkMessage.updateMany({
        where: {
          id: state.resumeMessageId,
          appId: key.appId,
          tenantKey: key.tenantKey,
          senderOpenId: openId,
          kind: { in: ['CHAT', 'CONVERSATION'] },
          contextSource: officeReadSource,
          processingState: 'WAITING_OAUTH',
          cancelledAt: null,
          finalReply: 'PENDING',
          officeQueuedAt: null,
          invocation: {
            workspaceId: key.workspaceId,
            actorId: key.actorId,
            source: 'FEISHU',
            anchor: 'MESSAGE',
            repositoryId: null,
            job: null,
            larkToolOperations: { none: {} },
          },
        },
        data: {
          processingState: 'QUEUED',
          processingStartedAt: null,
          officeQueuedAt: new Date(),
          officeGrant: state.sequence,
        },
      });
      if (resumed.count !== 1) return false;
    }
    const data = {
      openId,
      accessTokenEncrypted: cipher.encrypt(tokens.accessToken, context),
      refreshTokenEncrypted: cipher.encrypt(tokens.refreshToken, context),
      accessExpiresAt: tokens.accessExpiresAt,
      refreshExpiresAt: tokens.refreshExpiresAt,
      refreshUncertainAt: null,
      scopes: actual,
      nativeReadVerified:
        state.officeRead && isOfficeReadGrant(tokens.scopes, actual),
      grantSequence: state.sequence,
    };
    await tx.larkUserConnection.upsert({
      where,
      create: { ...key, ...data },
      update: data,
    });
    // 只补齐本次授权者的空姓名，后续授权保留管理员修正的值。
    const name = input.displayName?.trim();
    if (name && name.length <= 128 && !/\p{Cc}/u.test(name)) {
      await tx.workspaceMember.updateMany({
        where: {
          workspaceId: state.workspaceId,
          id: state.actorId,
          active: true,
          larkOpenId: openId,
          OR: [{ displayName: null }, { displayName: '' }],
        },
        data: { displayName: name },
      });
    }
    await tx.auditEvent.create({
      data: {
        workspaceId: key.workspaceId,
        actorId: key.actorId,
        action: 'lark.oauth_granted',
        metadata: {
          officeRead: state.officeRead,
          resumed: Boolean(state.resumeMessageId),
          scopeCount: actual.length,
          ...(state.officeRead && {
            requestedCount: new Set(grant.scopes).size,
            returnedCount: new Set(tokens.scopes).size,
            nativeReadVerified: data.nativeReadVerified,
          }),
        },
      },
    });
    return true;
  });
}

export async function getRetainedLarkOAuthScopes(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    appId: string;
    tenantKey: string;
    expectedOpenId: string;
  },
): Promise<string[]> {
  const connection = await prisma.larkUserConnection.findFirst({
    where: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      appId: input.appId,
      tenantKey: input.tenantKey,
      openId: input.expectedOpenId,
      officeRead: false,
      member: { is: { active: true, larkOpenId: input.expectedOpenId } },
    },
    select: { scopes: true },
  });
  return connection?.scopes.filter((scope) => legacyScopes.has(scope)) ?? [];
}

export function larkRefreshInProgress(since: Date) {
  return since.getTime() + larkOAuthTokenTimeoutMs > Date.now();
}

function officeConnectionState(
  connection: {
    scopes: string[];
    nativeReadVerified: boolean;
    refreshUncertainAt: Date | null;
    refreshExpiresAt: Date;
  } | null,
) {
  if (!connection) return 'missing';
  if (connection.refreshUncertainAt)
    return larkRefreshInProgress(connection.refreshUncertainAt)
      ? 'refreshing'
      : 'uncertain';
  if (connection.refreshExpiresAt <= new Date()) return 'expired';
  return connection.nativeReadVerified && isOfficeReadGrant(connection.scopes)
    ? 'ready'
    : 'unverified';
}

// 状态查询只读当前事实。历史连接只保留交集，只有本次回调才知道是否额外返回了权限。
export async function officeAuthorizationStatus(
  db: Prisma.TransactionClient,
  owner: LarkConnectionOwner,
  callback?: { sequence: bigint; excess: boolean },
) {
  const { workspaceId, appId, tenantKey } = owner;
  const policy = await db.larkOfficePolicy.findUnique({
    where: { workspaceId_appId_tenantKey: { workspaceId, appId, tenantKey } },
    select: { enabled: true, nativeEnabled: true },
  });
  const connection = await db.larkUserConnection.findFirst({
    where: {
      ...larkConnectionKey(owner),
      openId: owner.expectedOpenId,
      officeRead: true,
      member: { is: { active: true, larkOpenId: owner.expectedOpenId } },
    },
    select: {
      grantSequence: true,
      scopes: true,
      nativeReadVerified: true,
      refreshExpiresAt: true,
      refreshUncertainAt: true,
    },
  });
  const state = officeConnectionState(connection);
  return {
    enabled: policy?.enabled === true,
    nativeEnabled: policy?.nativeEnabled === true,
    state:
      state === 'unverified' &&
      callback?.excess &&
      callback.sequence === connection?.grantSequence
        ? 'excess'
        : state,
    scopes: connection?.scopes ?? [],
  } as const;
}

// 换证领取在网络请求前已提交。竞争者只等同一版授权的领取标记清除，不能持锁等待、
// 重发换证请求或把等待结束当作授权成功。返回后调用方仍须重新核验成员和实际权限。
export async function waitForLarkRefresh(
  db: PrismaClient,
  owner: LarkConnectionOwner,
  officeRead: boolean,
  grantSequence: bigint,
) {
  const deadline = Date.now() + larkOAuthTokenTimeoutMs;
  let interval = 50;
  for (;;) {
    const current = await db.larkUserConnection.findFirst({
      where: {
        ...larkConnectionKey(owner),
        openId: owner.expectedOpenId,
        officeRead,
        grantSequence,
      },
      select: { refreshUncertainAt: true },
    });
    if (!current?.refreshUncertainAt) return;
    const remaining =
      Math.min(
        deadline,
        current.refreshUncertainAt.getTime() + larkOAuthTokenTimeoutMs,
      ) - Date.now();
    if (remaining <= 0) return;
    await delay(Math.min(interval, remaining));
    interval = Math.min(500, interval * 2);
  }
}

export async function getLarkUserAccessToken(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    expectedOpenId: string;
    appId: string;
    tenantKey: string;
    requiredScopes: readonly string[];
    officeGrant?: bigint;
    cipher: LarkTokenCipher;
    refresh: (
      refreshToken: string,
      officeScopes: readonly string[] | null,
    ) => Promise<LarkStoredTokens>;
  },
): Promise<string | null> {
  const key = {
    officeRead: input.officeGrant !== undefined,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    appId: input.appId,
    tenantKey: input.tenantKey,
  };
  const connection = await prisma.larkUserConnection.findUnique({
    where: { workspaceId_actorId_appId_tenantKey_officeRead: key },
    include: { member: { select: { active: true, larkOpenId: true } } },
  });
  if (
    !connection?.member.active ||
    connection.member.larkOpenId !== connection.openId ||
    connection.openId !== input.expectedOpenId ||
    (input.officeGrant !== undefined &&
      (!connection.officeRead ||
        connection.grantSequence !== input.officeGrant)) ||
    input.requiredScopes.some((scope) => !connection.scopes.includes(scope))
  ) {
    return null;
  }
  const context = tokenContext(key);
  const binding = {
    ...key,
    id: connection.id,
    openId: input.expectedOpenId,
    grantSequence: connection.grantSequence,
    member: { is: { active: true, larkOpenId: input.expectedOpenId } },
  };
  const committed = async () => {
    await waitForLarkRefresh(
      prisma,
      input,
      key.officeRead,
      binding.grantSequence,
    );
    const fresh = await prisma.larkUserConnection.findFirst({
      where: {
        ...binding,
        refreshUncertainAt: null,
        scopes: { hasEvery: [...input.requiredScopes] },
        accessExpiresAt: { gt: new Date(Date.now() + 60_000) },
      },
      select: { accessTokenEncrypted: true },
    });
    return fresh
      ? input.cipher.decrypt(fresh.accessTokenEncrypted, context)
      : null;
  };
  if (connection.refreshUncertainAt)
    return larkRefreshInProgress(connection.refreshUncertainAt)
      ? committed()
      : null;
  if (connection.accessExpiresAt.getTime() > Date.now() + 60_000) {
    return input.cipher.decrypt(connection.accessTokenEncrypted, context);
  }
  if (connection.refreshExpiresAt.getTime() <= Date.now()) return null;

  // 操作所需的最低权限只用于准入。整个连接续期以上一轮保留范围为上限，策略新增项不能补给旧授权。
  const requested = key.officeRead
    ? [...new Set(connection.scopes.filter((s) => officeScopes.has(s)))]
    : null;
  if (requested !== null && !isOfficeReadGrant(requested)) return null;
  // 先持久化领取再调用飞书。即使外部已轮换而本地进程退出或提交失败，也不能重复消费旧刷新令牌。
  const claimedAt = new Date();
  const { count } = await prisma.larkUserConnection.updateMany({
    where: {
      ...binding,
      refreshUncertainAt: null,
      refreshExpiresAt: { gt: claimedAt },
      refreshTokenEncrypted: connection.refreshTokenEncrypted,
      scopes: { equals: connection.scopes },
      accessExpiresAt: { lte: new Date(claimedAt.getTime() + 60_000) },
    },
    data: { refreshUncertainAt: claimedAt },
  });
  if (count !== 1) return committed();
  let tokens: LarkStoredTokens;
  try {
    tokens = await input.refresh(
      input.cipher.decrypt(connection.refreshTokenEncrypted, context),
      requested,
    );
  } catch {
    // 结果未确认时保留领取标记，只有本人重新授权才能恢复。
    return null;
  }
  if (
    !tokens.accessToken ||
    !tokens.refreshToken ||
    !tokens.scopes.includes('offline_access') ||
    tokens.accessExpiresAt <= new Date() ||
    tokens.refreshExpiresAt <= new Date()
  )
    return null;
  const scopes = (requested ?? connection.scopes).filter((scope) =>
    tokens.scopes.includes(scope),
  );
  const withinGrant =
    requested !== null && isOfficeReadGrant(tokens.scopes, requested);
  const saved = await prisma.$transaction(async (tx) => {
    const [rotated] = await tx.larkUserConnection.updateManyAndReturn({
      where: {
        ...binding,
        refreshUncertainAt: claimedAt,
        scopes: { equals: connection.scopes },
      },
      data: {
        accessTokenEncrypted: input.cipher.encrypt(tokens.accessToken, context),
        refreshTokenEncrypted: input.cipher.encrypt(
          tokens.refreshToken,
          context,
        ),
        accessExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
        scopes,
        // 续期只能撤下资格，绝不把刷新期间因本人身份不符而失效的标记写回为真。
        ...(!withinGrant && { nativeReadVerified: false }),
        refreshUncertainAt: null,
      },
      select: { nativeReadVerified: true },
    });
    if (rotated && requested !== null) {
      await tx.auditEvent.create({
        data: {
          workspaceId: key.workspaceId,
          actorId: key.actorId,
          action: 'lark.oauth_refreshed',
          metadata: {
            officeRead: true,
            requestedCount: requested.length,
            returnedCount: new Set(tokens.scopes).size,
            scopeCount: scopes.length,
            nativeReadVerified: rotated.nativeReadVerified,
          },
        },
      });
    }
    return Boolean(rotated);
  });
  return saved && input.requiredScopes.every((scope) => scopes.includes(scope))
    ? tokens.accessToken
    : null;
}

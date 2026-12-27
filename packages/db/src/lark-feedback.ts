import { executionBindingSelect } from './execution-binding';
import { executionBindingWhere } from './execution-scope';
import type {
  LarkFeedbackChat,
  Prisma,
  PrismaClient,
} from './generated/prisma/client';
import type { GitHubIdentityBindingRecord } from './github-oauth';
import {
  type CollaborationScope,
  collaborationScope,
} from './lark-doc-comment';

export type LarkFeedbackScope = CollaborationScope & {
  allowedGroupChatIds: readonly string[];
};

type FeedbackLimit = Pick<
  LarkFeedbackChat,
  'windowSeconds' | 'maxInvestigations'
>;
type FeedbackWindow = FeedbackLimit &
  Pick<LarkFeedbackChat, 'windowStartedAt' | 'windowCount'>;

export function nextLarkFeedbackWindow(row: FeedbackWindow, now: Date) {
  if (
    !row.windowStartedAt ||
    now.getTime() - row.windowStartedAt.getTime() >= row.windowSeconds * 1000
  )
    return { windowStartedAt: now, windowCount: 1 };
  if (row.windowCount >= row.maxInvestigations) return null;
  return {
    windowStartedAt: row.windowStartedAt,
    windowCount: row.windowCount + 1,
  };
}

// 同一群串行计数。与消息唯一键共用事务，重投或失租回滚时也撤销本次计数。
export async function reserveLarkFeedback(
  tx: Prisma.TransactionClient,
  scope: CollaborationScope & {
    chatId: string;
    actorId: string;
    senderOpenId: string;
  },
) {
  const [row] = await tx.$queryRaw<(FeedbackWindow & { now: Date })[]>`
    SELECT f."windowSeconds", f."maxInvestigations", f."windowStartedAt", f."windowCount",
           clock_timestamp() AT TIME ZONE 'UTC' AS "now"
    FROM "LarkFeedbackChat" f JOIN "WorkspaceMember" m ON m."workspaceId" = f."workspaceId"
    WHERE f."workspaceId" = ${scope.workspaceId} AND f."appId" = ${scope.appId}
      AND f."tenantKey" = ${scope.tenantKey} AND f."chatId" = ${scope.chatId}
      AND m."id" = ${scope.actorId} AND m."larkOpenId" = ${scope.senderOpenId} AND m."active"
    FOR UPDATE OF f FOR SHARE OF m`;
  if (!row) return 'denied';
  const data = nextLarkFeedbackWindow(row, row.now);
  if (!data) return 'limited';
  await tx.larkFeedbackChat.update({
    where: { workspaceId_appId_tenantKey: collaborationScope(scope) },
    data,
  });
  return 'accepted';
}

// 领取、读取、派发和交付都从原消息复核身份。转入仓库分析后仍须保留反馈来源。
async function feedbackOwner(
  db: Prisma.TransactionClient,
  scope: LarkFeedbackScope,
  messageId: string,
  phase: 'notify' | 'investigate' | 'deliver',
) {
  const rows = await db.$queryRaw<
    {
      chatId: string;
      actorId: string;
      senderOpenId: string;
      invocationId: string;
    }[]
  >`
    SELECT m."chatId", i."actorId", m."senderOpenId", m."invocationId" FROM "LarkMessage" m
    JOIN "Invocation" i ON i."id" = m."invocationId"
    JOIN "LarkFeedbackChat" f ON f."workspaceId" = i."workspaceId" AND f."appId" = m."appId"
      AND f."tenantKey" = m."tenantKey" AND f."chatId" = m."chatId"
    JOIN "WorkspaceMember" a ON a."workspaceId" = i."workspaceId" AND a."id" = i."actorId"
      AND a."larkOpenId" = m."senderOpenId" AND a."active"
    WHERE m."id" = ${messageId} AND m."appId" = ${scope.appId} AND m."tenantKey" = ${scope.tenantKey}
      AND i."workspaceId" = ${scope.workspaceId} AND i."source" = 'FEISHU' AND i."anchor" = 'MESSAGE'
      AND m."contextSource" = 'FEEDBACK' AND m."kind" IN ('FEEDBACK','REPOSITORY_ANALYSIS')
      AND (${phase === 'notify'} OR (m."kind" = 'FEEDBACK' AND (
        (${phase === 'investigate'} AND m."processingState" = 'CLAIMED') OR
        (${phase === 'deliver'} AND m."processingState" = 'COMPLETED' AND m."finalReply" = 'CLAIMED')
      )))
      AND m."chatType" = 'GROUP' AND m."cancelledAt" IS NULL
      AND i."sourceEventId" = concat(m."appId", ':', m."tenantKey", ':', m."messageId")
      AND i."conversationKey" = concat('feishu:',m."appId",':',m."tenantKey",':',m."chatId",':',m."messageId")
    FOR SHARE OF f, a`;
  const [row] = rows;
  return row && scope.allowedGroupChatIds.includes(row.chatId) ? row : null;
}

export async function authorizeLarkFeedback(
  db: Prisma.TransactionClient,
  scope: LarkFeedbackScope,
  messageId: string,
  phase: 'notify' | 'investigate' = 'notify',
) {
  return !!(await feedbackOwner(db, scope, messageId, phase));
}

type RunScope = LarkFeedbackScope & {
  repository: string;
  repositoryId: string;
};
type RunSource = { id: string; invocationId: string };
type RunPhase = 'investigate' | 'deliver';

// 每次外部读取前先提交授权审计，读完再复核原成员及本次领取状态，不跨网持锁。
export async function readAuthorizedFeedbackBase<T>(
  db: PrismaClient,
  scope: LarkFeedbackScope,
  message: RunSource,
  phase: RunPhase,
  operation: 'resolve_share' | 'get_record',
  read: () => Promise<T | null>,
): Promise<T | null> {
  const owner = await db.$transaction(async (tx) => {
    const current = await feedbackOwner(tx, scope, message.id, phase);
    if (!current || current.invocationId !== message.invocationId) return null;
    await tx.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId,
        actorId: current.actorId,
        action: 'lark.feedback_base_authorized',
        metadata: { invocationId: message.invocationId, phase, operation },
      },
    });
    return current;
  });
  if (!owner) return null;
  const result = await read();
  const current = await feedbackOwner(db, scope, message.id, phase);
  if (
    !current ||
    current.invocationId !== message.invocationId ||
    current.actorId !== owner.actorId ||
    current.senderOpenId !== owner.senderOpenId ||
    current.chatId !== owner.chatId
  )
    return null;
  return result;
}

// 只从原反馈确定请求人。即使持有仓库权限，也不能借一条链接读取其他成员的任务。
async function feedbackRunIdentity(
  db: Prisma.TransactionClient,
  scope: RunScope,
  message: RunSource,
  phase: RunPhase,
) {
  const owner = await feedbackOwner(db, scope, message.id, phase);
  if (!owner || owner.invocationId !== message.invocationId) return null;
  const [identity] = await db.$queryRaw<GitHubIdentityBindingRecord[]>`
    SELECT b."id", b."version", b."workspaceId", b."actorId", b."githubUserId", b."githubLogin"
    FROM "GitHubIdentityBinding" b
    JOIN "WorkspaceMember" a ON a."id"=b."actorId" AND a."workspaceId"=b."workspaceId"
    JOIN "WorkspaceRepository" r ON r."workspaceId"=b."workspaceId"
    WHERE b."workspaceId"=${scope.workspaceId} AND b."actorId"=${owner.actorId}
      AND b."invalidatedAt" IS NULL AND b."githubUserId"=a."githubUserId"
      AND a."active" AND a."larkOpenId"=${owner.senderOpenId}
      AND r."enabled" AND r."providerRepositoryId"=${scope.repositoryId}
      AND (r."repositoryFullName" IS NULL OR r."repositoryFullName"=${scope.repository})
    FOR SHARE OF a,b,r`;
  return identity ? { ...identity, senderOpenId: owner.senderOpenId } : null;
}

const jobFields = executionBindingSelect.attempt.select.job.select;

export async function findFeedbackRun(
  db: PrismaClient,
  scope: RunScope,
  message: RunSource,
  locator: { runId: number; runAttempt?: number },
  phase: RunPhase,
  verify: (identity: GitHubIdentityBindingRecord) => Promise<boolean>,
) {
  if (
    !Number.isSafeInteger(locator.runId) ||
    locator.runId <= 0 ||
    (locator.runAttempt !== undefined &&
      (!Number.isSafeInteger(locator.runAttempt) || locator.runAttempt <= 0))
  )
    return null;
  const identity = await feedbackRunIdentity(db, scope, message, phase);
  if (!identity || !(await verify(identity))) return null;
  // 跨网查询期间可能换绑、移群或禁用仓库，权限结果只对原绑定有效。
  return db.$transaction(async (tx) => {
    const current = await feedbackRunIdentity(tx, scope, message, phase);
    if (
      !current ||
      identity.id !== current.id ||
      identity.version !== current.version ||
      identity.githubUserId !== current.githubUserId ||
      identity.actorId !== current.actorId ||
      identity.senderOpenId !== current.senderOpenId ||
      identity.githubLogin !== current.githubLogin
    )
      return null;
    const { workspaceId, repositoryId, repository, tenantKey, appId } = scope;
    const { actorId, githubUserId, senderOpenId } = current;
    const externalRunId = BigInt(locator.runId);
    const origin = { appId, tenantKey, senderOpenId };
    const execution = await tx.execution.findFirst({
      where: {
        externalRunId,
        AND: [executionBindingWhere],
        OR: [
          { capabilityId: null },
          {
            capabilityId: {
              in: ['repository.change-pr.v1', 'repository.analyze.v1'],
            },
          },
        ],
        attempt: {
          job: {
            invocation: {
              workspaceId,
              actorId,
              repositoryId,
              githubAutomationRequest: { is: null },
              OR: [
                { source: 'GITHUB', githubCommentAuthorId: githubUserId },
                {
                  source: 'FEISHU',
                  githubCommentAuthorId: null,
                  larkMessage: { is: origin },
                },
                {
                  source: 'FEISHU',
                  githubCommentAuthorId: null,
                  larkDocComment: {
                    is: { ...origin, workspaceId, repositoryId, repository },
                  },
                },
              ],
            },
            OR: [
              { repositoryAnalysis: { is: null } },
              {
                repositoryAnalysis: {
                  is: {
                    ...origin,
                    workspaceId,
                    actorId,
                    repositoryId,
                    repository,
                  },
                },
              },
            ],
          },
        },
      },
      select: {
        ...executionBindingSelect,
        failureCategory: true,
        testSummary: true,
        codeTaskChecks: true,
        attempt: {
          select: {
            ...executionBindingSelect.attempt.select,
            job: {
              select: {
                ...jobFields,
                repositoryAnalysis: {
                  select: {
                    ...jobFields.repositoryAnalysis.select,
                    resultStatus: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    const review = await tx.prReviewExecution.findFirst({
      where: {
        externalRunId,
        workspaceId,
        actorId,
        providerActorId: githubUserId,
        providerRepositoryId: repositoryId,
        repositoryFullName: repository,
        status: { notIn: ['PENDING', 'DISPATCHING'] },
      },
      select: {
        id: true,
        externalRunId: true,
        externalRunAttempt: true,
        status: true,
        publicationStatus: true,
      },
    });
    // 两表各自唯一，跨表冲突必须拒绝。请求中的轮次仅用于比对。
    const target =
      execution && !review
        ? {
            kind:
              execution.capabilityId === 'repository.analyze.v1'
                ? ('analysis' as const)
                : ('code' as const),
            record: execution,
          }
        : review && !execution
          ? { kind: 'review' as const, record: review }
          : null;
    if (!target || target.record.externalRunId !== externalRunId) return null;
    const runAttempt = target.record.externalRunAttempt;
    if (
      !runAttempt ||
      !Number.isSafeInteger(runAttempt) ||
      runAttempt < 1 ||
      (locator.runAttempt !== undefined && locator.runAttempt !== runAttempt)
    )
      return null;
    await tx.auditEvent.create({
      data: {
        workspaceId,
        actorId,
        action: 'lark.feedback_run_authorized',
        metadata: {
          invocationId: message.invocationId,
          phase,
          kind: target.kind,
        },
      },
    });
    return {
      target,
      reference: {
        kind: target.kind,
        executionId: target.record.id,
        repositoryId,
        runId: Number(target.record.externalRunId),
        runAttempt,
        bindingId: current.id,
        bindingVersion: current.version,
      },
    };
  });
}

// 快照只在入队和派发时授予执行资格。交付时只用它核对原身份，另查实时权限。
export async function feedbackRepositoryAuthority(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  input: {
    workspaceId: string;
    actorId: string;
    senderOpenId: string;
    messageId: string;
    repositoryId: string;
    repository: string;
    authorizationId: string;
  },
  stage: 'admit' | 'dispatch' | 'deliver',
) {
  const [binding] = await db.$queryRaw<
    {
      githubUserId: string;
      githubLogin: string;
      bindingId: string;
      bindingVersion: number;
    }[]
  >`
    SELECT b."githubUserId", b."githubLogin", b."id" AS "bindingId", b."version" AS "bindingVersion"
    FROM "GitHubAuthorizationSnapshot" s
    JOIN "WorkspaceMember" a ON a."id"=s."actorId" AND a."workspaceId"=s."workspaceId"
    JOIN "GitHubIdentityBinding" b ON b."id"=s."githubIdentityBindingId" AND b."version"=s."bindingVersion"
      AND b."workspaceId"=a."workspaceId" AND b."actorId"=a."id" AND b."invalidatedAt" IS NULL
    JOIN "WorkspaceRepository" r ON r."workspaceId"=s."workspaceId" AND r."providerRepositoryId"=s."repositoryId"
    JOIN "Invocation" i ON i."workspaceId"=a."workspaceId" AND i."actorId"=a."id" AND i."source"='FEISHU'
    JOIN "LarkMessage" m ON m."invocationId"=i."id" AND m."senderOpenId"=a."larkOpenId"
    JOIN "LarkFeedbackChat" f ON f."workspaceId"=i."workspaceId" AND f."appId"=m."appId"
      AND f."tenantKey"=m."tenantKey" AND f."chatId"=m."chatId"
    WHERE s."id"=${input.authorizationId} AND s."source"='FEISHU_OAUTH'
      AND s."workspaceId"=${input.workspaceId} AND s."actorId"=${input.actorId}
      AND s."repositoryId"=${input.repositoryId} AND s."repository"=${input.repository} AND r."enabled"
      AND (r."repositoryFullName" IS NULL OR r."repositoryFullName"=s."repository")
      AND s."permission" IN ('WRITE','MAINTAIN','ADMIN')
      AND (${stage === 'deliver'} OR s."expiresAt" > clock_timestamp())
      AND a."active" AND a."larkOpenId"=${input.senderOpenId} AND a."githubUserId"=b."githubUserId"
      AND s."githubUserId"=b."githubUserId" AND s."githubLogin"=b."githubLogin"
      AND i."anchor"='MESSAGE' AND i."sourceEventId"=concat(m."appId", ':', m."tenantKey", ':', m."messageId")
      AND i."conversationKey"=concat('feishu:',m."appId",':',m."tenantKey",':',m."chatId",':',m."messageId")
      AND m."id"=${input.messageId} AND m."contextSource"='FEEDBACK' AND m."chatType"='GROUP' AND m."cancelledAt" IS NULL
      AND (${stage !== 'dispatch'} OR m."processingState"='WAITING_ANALYSIS')
      AND (${stage !== 'deliver'} OR m."processingState"='COMPLETED')
      AND ((${stage === 'admit'} AND m."kind"='FEEDBACK' AND m."processingState"='CLAIMED') OR
        (${stage !== 'admit'} AND m."kind"='REPOSITORY_ANALYSIS' AND i."repositoryId"=s."repositoryId" AND EXISTS (
          SELECT 1 FROM "Job" j JOIN "RepositoryAnalysis" ra ON ra."jobId"=j."id"
          WHERE j."invocationId"=i."id" AND j."capabilityId"='repository.analyze.v1'
            AND ra."feedbackAuthorizationId"=s."id" AND ra."conversationKey"=i."conversationKey"
            AND ra."workspaceId"=i."workspaceId" AND ra."actorId"=i."actorId"
            AND ra."senderOpenId"=m."senderOpenId" AND ra."appId"=m."appId" AND ra."tenantKey"=m."tenantKey"
            AND ra."repository"=s."repository" AND ra."repositoryId"=s."repositoryId"
        )))
    FOR SHARE OF f,a,b,r,s`;
  return binding;
}

export async function getLarkFeedbackChatId(
  db: PrismaClient,
  scope: CollaborationScope,
): Promise<string | null> {
  const row = await db.larkFeedbackChat.findUnique({
    where: { workspaceId_appId_tenantKey: collaborationScope(scope) },
    select: { chatId: true },
  });
  return row ? row.chatId : null;
}

// 身份和允许群由服务端提供。移出允许范围的群仍可由管理员清除。
export async function setLarkFeedbackChat(
  db: PrismaClient,
  scope: LarkFeedbackScope,
  authenticatedActorId: string,
  chatId: string | null,
  limit?: FeedbackLimit,
): Promise<boolean> {
  const key = collaborationScope(scope);
  if (
    !key.appId.trim() ||
    !key.tenantKey.trim() ||
    (limit &&
      (chatId === null ||
        [limit.windowSeconds, limit.maxInvestigations].some(
          (value) =>
            !Number.isInteger(value) || value < 1 || value > 2147483647,
        ))) ||
    (chatId !== null &&
      (!chatId.trim() || !scope.allowedGroupChatIds.includes(chatId)))
  )
    return false;

  return db.$transaction(async (tx) => {
    const admins = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "WorkspaceMember"
      WHERE "workspaceId" = ${key.workspaceId} AND "id" = ${authenticatedActorId}
        AND "active" AND "role" = 'ADMIN'
      FOR SHARE`;
    if (admins.length !== 1) return false;
    if (chatId === null) {
      await tx.larkFeedbackChat.deleteMany({ where: key });
    } else {
      const policy = limit && {
        windowSeconds: limit.windowSeconds,
        maxInvestigations: limit.maxInvestigations,
      };
      await tx.larkFeedbackChat.updateMany({
        where: { ...key, chatId: { not: chatId } },
        data: { windowStartedAt: null, windowCount: 0 },
      });
      await tx.larkFeedbackChat.upsert({
        where: { workspaceId_appId_tenantKey: key },
        create: { ...key, chatId, ...policy },
        update: { chatId, ...policy },
      });
    }
    await tx.auditEvent.create({
      data: {
        workspaceId: key.workspaceId,
        actorId: authenticatedActorId,
        action:
          chatId === null
            ? 'lark.feedback_chat_cleared'
            : 'lark.feedback_chat_set',
        metadata: {
          appId: key.appId,
          tenantKey: key.tenantKey,
          ...(limit && {
            windowSeconds: limit.windowSeconds,
            maxInvestigations: limit.maxInvestigations,
          }),
        },
      },
    });
    return true;
  });
}

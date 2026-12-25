import type { InboundInvocation } from '@deepauto/contracts';
import type {
  Invocation,
  LarkDocComment,
  LarkMessage,
  MergeOwnerKind,
  Prisma,
  PrismaClient,
  PrMergeCardDelivery,
  PrMergeRequest,
  PrReviewExecution,
} from './generated/prisma/client';
import {
  type CollaborationScope,
  collaborationScope,
} from './lark-doc-comment';
import type { LarkTokenCipher } from './lark-token-cipher';

// 管理员身份由服务端会话给出，不能从卡片、评论或模型参数获取。
async function lockWorkspaceAdmin(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  actorId: string,
) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT w."id" FROM "Workspace" w
    JOIN "WorkspaceMember" m ON m."workspaceId" = w."id"
    WHERE w."id"=${workspaceId} AND m."id"=${actorId} AND m.active AND m.role='ADMIN'
    FOR UPDATE OF w FOR SHARE OF m`;
  return locked.length === 1;
}

// 只为已授权仓库维护定位名称。执行时仍由 Worker 及 GitHub 校验不可变的仓库 ID。
export async function setWorkspaceRepositoryName(
  db: PrismaClient,
  workspaceId: string,
  authenticatedActorId: string,
  input: { repositoryId: string; repository: string | null },
) {
  const { repositoryId, repository } = input;
  if (
    !/^[1-9]\d*$/.test(repositoryId) ||
    (repository !== null &&
      (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repository) ||
        repository.endsWith('/.') ||
        repository.includes('/..')))
  )
    return false;
  return db.$transaction(async (tx) => {
    if (!(await lockWorkspaceAdmin(tx, workspaceId, authenticatedActorId)))
      return false;
    if (
      repository &&
      (await tx.workspaceRepository.findFirst({
        where: {
          workspaceId,
          providerRepositoryId: { not: repositoryId },
          repositoryFullName: { equals: repository, mode: 'insensitive' },
        },
        select: { id: true },
      }))
    )
      return false;
    const matched = await tx.workspaceRepository.updateMany({
      where: { workspaceId, providerRepositoryId: repositoryId, enabled: true },
      data: { repositoryFullName: repository },
    });
    if (matched.count !== 1) return false;
    await tx.auditEvent.create({
      data: {
        workspaceId,
        actorId: authenticatedActorId,
        action: 'lark.repository_name_changed',
        metadata: { repositoryId },
      },
    });
    return true;
  });
}

export async function setWorkspaceMergeOwner(
  db: PrismaClient,
  workspaceId: string,
  authenticatedActorId: string,
  input: { kind: MergeOwnerKind; key: string; memberId: string | null },
) {
  const { kind, key, memberId } = input;
  if (
    !key.trim() ||
    key.trim() !== key ||
    key.length > 512 ||
    (kind === 'DEFAULT' && key !== '*')
  )
    return false;
  return db.$transaction(async (tx) => {
    if (!(await lockWorkspaceAdmin(tx, workspaceId, authenticatedActorId)))
      return false;
    const identity = { workspaceId, kind, key };
    if (memberId === null)
      await tx.workspaceMergeOwner.deleteMany({ where: identity });
    else {
      if (
        !(await tx.workspaceMember.findFirst({
          where: {
            id: memberId,
            workspaceId,
            active: true,
            larkOpenId: { not: null },
          },
          select: { id: true },
        }))
      )
        return false;
      await tx.workspaceMergeOwner.upsert({
        where: { workspaceId_kind_key: identity },
        create: { ...identity, memberId },
        update: { memberId },
      });
    }
    await tx.auditEvent.create({
      data: {
        workspaceId,
        actorId: authenticatedActorId,
        action: 'pr.merge_owner_changed',
        metadata: { kind, memberId, key },
      },
    });
    return true;
  });
}

type SignedRequest = Pick<
  PrMergeRequest,
  | 'workspaceId'
  | 'appId'
  | 'tenantKey'
  | 'id'
  | 'expiresAt'
  | 'headRef'
  | 'baseRef'
  | 'ownerId'
> & {
  review: Pick<
    PrReviewExecution,
    | 'id'
    | 'providerRepositoryId'
    | 'pullRequestNumber'
    | 'baseSha'
    | 'headSha'
    | 'reviewVersion'
  >;
};
function actionContext(row: SignedRequest, deliveryId: string) {
  const r = row.review;
  return JSON.stringify([
    'lark-squash-and-cleanup-v1',
    row.workspaceId,
    row.appId,
    row.tenantKey,
    row.id,
    deliveryId,
    row.ownerId,
    r.id,
    r.reviewVersion,
    r.providerRepositoryId,
    r.pullRequestNumber,
    row.headRef,
    r.headSha,
    row.baseRef,
    r.baseSha,
    row.expiresAt.getTime(),
  ]);
}
export function sealMergeAction(
  cipher: LarkTokenCipher,
  row: SignedRequest,
  deliveryId: string,
) {
  return cipher.encrypt('squash_merge', actionContext(row, deliveryId));
}
export function verifyMergeAction(
  cipher: LarkTokenCipher,
  row: SignedRequest,
  deliveryId: string,
  ticket: string,
) {
  try {
    return (
      cipher.decrypt(ticket, actionContext(row, deliveryId)) === 'squash_merge'
    );
  } catch {
    return false;
  }
}

type CardSource = Pick<
  Invocation,
  'anchor' | 'source' | 'workspaceId' | 'repositoryId'
> & {
  larkMessage: Pick<
    LarkMessage,
    | 'appId'
    | 'tenantKey'
    | 'chatType'
    | 'senderOpenId'
    | 'messageId'
    | 'chatId'
    | 'kind'
  > | null;
  larkDocComment: Pick<
    LarkDocComment,
    | 'workspaceId'
    | 'appId'
    | 'tenantKey'
    | 'senderOpenId'
    | 'privateChatId'
    | 'rootMessageId'
    | 'opener'
  > | null;
};

export function matchesMergeLocation(
  scope: CollaborationScope & { allowedGroupChatIds: readonly string[] },
  origin: CardSource,
  card: Pick<
    PrMergeCardDelivery,
    'location' | 'recipientOpenId' | 'parentMessageId' | 'chatId'
  >,
  actorOpenId: string,
  repositoryId: string,
) {
  const m = origin.larkMessage;
  const doc = origin.larkDocComment;
  if (
    !card.chatId ||
    origin.source !== 'FEISHU' ||
    origin.workspaceId !== scope.workspaceId ||
    origin.repositoryId !== repositoryId ||
    Boolean(m) === Boolean(doc)
  )
    return false;
  const direct =
    card.location === 'OWNER' &&
    card.parentMessageId === null &&
    card.recipientOpenId === actorOpenId;
  const original =
    card.location === 'ORIGIN' &&
    card.recipientOpenId === null &&
    Boolean(card.parentMessageId);
  if (
    doc &&
    origin.anchor === 'COMMENT' &&
    doc.workspaceId === scope.workspaceId &&
    doc.appId === scope.appId &&
    doc.tenantKey === scope.tenantKey &&
    doc.opener === 'SENT' &&
    doc.rootMessageId &&
    doc.privateChatId
  )
    return (
      direct ||
      (original &&
        doc.senderOpenId === actorOpenId &&
        doc.rootMessageId === card.parentMessageId &&
        doc.privateChatId === card.chatId)
    );
  if (
    !m ||
    origin.anchor !== 'MESSAGE' ||
    m.appId !== scope.appId ||
    m.tenantKey !== scope.tenantKey ||
    (m.kind !== 'CHAT' && m.kind !== 'PLAN_EXECUTION') ||
    (m.chatType === 'GROUP' && !scope.allowedGroupChatIds.includes(m.chatId))
  )
    return false;
  return (
    direct ||
    (original &&
      m.messageId === card.parentMessageId &&
      m.chatId === card.chatId &&
      (m.chatType === 'GROUP' ||
        (m.chatType === 'P2P' && m.senderOpenId === actorOpenId)))
  );
}

type MergeAdmission = 'accepted' | 'duplicate' | 'denied' | 'expired';

export async function acceptMergeClick(
  db: PrismaClient,
  scope: CollaborationScope & { allowedGroupChatIds: readonly string[] },
  input: {
    invocation: InboundInvocation;
    messageId: string;
    chatId: string;
    ticket: string;
    cipher: LarkTokenCipher;
    canAccept: () => boolean;
  },
): Promise<MergeAdmission> {
  const a = input.invocation;
  if (
    a.source !== 'feishu' ||
    a.workspaceId !== scope.workspaceId ||
    a.anchor !== 'message' ||
    !a.sourceEventId.startsWith('card:')
  )
    return 'denied';
  return db
    .$transaction(
      async (tx): Promise<MergeAdmission> => {
        const card = await tx.prMergeCardDelivery.findFirst({
          where: {
            messageId: input.messageId,
            chatId: input.chatId,
            delivery: 'SENT',
            request: collaborationScope(scope),
          },
          include: {
            request: {
              include: {
                review: true,
                origin: {
                  select: {
                    workspaceId: true,
                    repositoryId: true,
                    source: true,
                    anchor: true,
                    larkMessage: {
                      select: {
                        appId: true,
                        tenantKey: true,
                        chatType: true,
                        senderOpenId: true,
                        chatId: true,
                        messageId: true,
                        kind: true,
                      },
                    },
                    larkDocComment: {
                      select: {
                        workspaceId: true,
                        appId: true,
                        tenantKey: true,
                        senderOpenId: true,
                        privateChatId: true,
                        rootMessageId: true,
                        opener: true,
                      },
                    },
                  },
                },
              },
            },
          },
        });
        if (!card) return 'denied';
        const row = card.request;
        if (
          !row.ownerId ||
          row.review.workspaceId !== scope.workspaceId ||
          !matchesMergeLocation(
            scope,
            row.origin,
            card,
            a.providerActorId,
            row.review.providerRepositoryId,
          ) ||
          !verifyMergeAction(input.cipher, row, card.id, input.ticket)
        )
          return 'denied';
        const now = new Date();
        if (row.expiresAt <= now || row.state === 'EXPIRED') return 'expired';
        if (row.state !== 'READY') return 'duplicate';
        const member = await tx.workspaceMember.findFirst({
          where: {
            workspaceId: scope.workspaceId,
            active: true,
            larkOpenId: a.providerActorId,
          },
          select: {
            id: true,
            githubUserId: true,
            githubIdentityBinding: {
              select: {
                id: true,
                githubUserId: true,
                version: true,
                invalidatedAt: true,
              },
            },
          },
        });
        const binding = member?.githubIdentityBinding;
        if (
          !member ||
          (card.location === 'OWNER' && row.ownerId !== member.id) ||
          !binding ||
          binding.invalidatedAt ||
          member.githubUserId !== binding.githubUserId ||
          !input.canAccept()
        )
          return 'denied';
        const identity = await tx.invocation.create({
          data: {
            source: 'FEISHU',
            anchor: 'MESSAGE',
            sourceEventId: a.sourceEventId,
            conversationKey: a.conversationKey,
            actorId: member.id,
            workspaceId: scope.workspaceId,
            repositoryId: row.review.providerRepositoryId,
            instruction: a.instruction,
            receivedAt: new Date(a.receivedAt),
          },
        });
        const accepted = await tx.prMergeRequest.updateMany({
          where: {
            ...collaborationScope(scope),
            id: row.id,
            state: 'READY',
            clickId: null,
            expiresAt: { gt: new Date() },
            reviewId: row.reviewId,
            deliveries: {
              some: {
                id: card.id,
                delivery: 'SENT',
                chatId: input.chatId,
                messageId: input.messageId,
              },
            },
            review: {
              status: 'COMPLETED',
              publicationStatus: 'PUBLISHED',
              repository: { enabled: true },
              headSha: row.review.headSha,
              baseSha: row.review.baseSha,
            },
          },
          data: {
            state: 'ACCEPTED',
            clickId: identity.id,
            clickOpenId: a.providerActorId,
            clickDeliveryId: card.id,
            clickBindingId: binding.id,
            clickBindingVersion: binding.version,
            checkedAt: null,
          },
        });
        if (accepted.count !== 1) throw new MergeClickConflict();
        await tx.auditEvent.create({
          data: {
            workspaceId: scope.workspaceId,
            actorId: member.id,
            action: 'pr.merge_click_accepted',
            metadata: {
              requestId: row.id,
              invocationId: identity.id,
              deliveryId: card.id,
            },
          },
        });
        if (!input.canAccept()) throw new Error('Ingress lease lost');
        return 'accepted' as const;
      },
      { maxWait: 350, timeout: 1700 },
    )
    .catch((error: unknown) => {
      if (
        error instanceof MergeClickConflict ||
        (error instanceof Error && 'code' in error && error.code === 'P2002')
      )
        return 'duplicate' as const;
      throw error;
    });
}
class MergeClickConflict extends Error {}

// 发送前锁定与本次真人点击相同的绑定版本和仓库。远端请求在事务提交后发出。
export async function claimMergeWrite(
  db: PrismaClient,
  row: PrMergeRequest & { review: PrReviewExecution },
  grantId: string,
  action: 'squash' | 'cleanup',
) {
  const review = row.review;
  if (
    !review.publicationMarker ||
    !review.publishedReviewId ||
    !row.clickId ||
    !row.clickDeliveryId ||
    !row.clickOpenId ||
    !row.clickBindingId ||
    !row.clickBindingVersion ||
    !row.ownerId
  )
    return false;
  const {
    clickId,
    clickDeliveryId,
    clickOpenId,
    clickBindingId,
    clickBindingVersion,
    ownerId,
  } = row;
  return db.$transaction(async (tx) => {
    const authorized = await tx.$queryRaw<Array<{ actorId: string }>>`
    SELECT s."actorId" FROM "GitHubAuthorizationSnapshot" s
    JOIN "WorkspaceMember" m ON m."id"=s."actorId" AND m."workspaceId"=s."workspaceId"
    JOIN "GitHubIdentityBinding" b ON b."actorId"=m."id" AND b."workspaceId"=m."workspaceId"
    JOIN "WorkspaceRepository" r ON r."workspaceId"=s."workspaceId" AND r."providerRepositoryId"=s."repositoryId"
    JOIN "Invocation" i ON i."actorId"=m."id" AND i."workspaceId"=m."workspaceId" AND i."repositoryId"=s."repositoryId"
    WHERE s."id"=${grantId} AND s."source"='FEISHU_OAUTH' AND s."workspaceId"=${row.workspaceId}
      AND s."repository"=${review.repositoryFullName} AND s."repositoryId"=${review.providerRepositoryId}
      AND s."expiresAt">NOW() AND s."checkedAt">NOW()-INTERVAL '60 seconds'
      AND i."id"=${clickId} AND i.source='FEISHU' AND i.anchor='MESSAGE'
      AND m."active" AND m."larkOpenId"=${clickOpenId} AND m."githubUserId"=s."githubUserId"
      AND b."id"=${clickBindingId} AND b."version"=${clickBindingVersion} AND b."invalidatedAt" IS NULL
      AND b."githubUserId"=s."githubUserId" AND b."id"=s."githubIdentityBindingId" AND b."version"=s."bindingVersion"
      AND r.enabled AND (r."repositoryFullName" IS NULL OR r."repositoryFullName"=s."repository")
    FOR SHARE OF m,b,r,s,i
   `;
    const actor = authorized[0];
    if (!actor || authorized.length !== 1) return false;
    const cleanup = action === 'cleanup';
    if (cleanup && (!row.mergeSha || !row.authorizationId)) return false;
    const won = await tx.prMergeRequest.updateMany({
      where: {
        id: row.id,
        ...collaborationScope(row),
        ownerId,
        clickId,
        clickOpenId,
        clickBindingId,
        clickBindingVersion,
        clickDeliveryId,
        headRef: row.headRef,
        baseRef: row.baseRef,
        reviewId: review.id,
        review: {
          workspaceId: row.workspaceId,
          providerRepositoryId: review.providerRepositoryId,
          repositoryFullName: review.repositoryFullName,
          pullRequestNumber: review.pullRequestNumber,
          status: 'COMPLETED',
          publicationStatus: 'PUBLISHED',
          publishedReviewId: review.publishedReviewId,
          publicationMarker: review.publicationMarker,
          baseSha: review.baseSha,
          headSha: review.headSha,
          reviewVersion: review.reviewVersion,
        },
        deliveries: {
          some: {
            id: clickDeliveryId,
            delivery: 'SENT',
            messageId: { not: null },
          },
        },
        ...(cleanup
          ? {
              state: 'MERGED' as const,
              cleanup: 'PENDING' as const,
              mergeSha: row.mergeSha,
              authorizationId: row.authorizationId,
            }
          : {
              state: 'CHECKING' as const,
              authorizationId: null,
              expiresAt: { gt: new Date() },
            }),
      },
      data: cleanup
        ? { cleanup: 'CLAIMED' }
        : { state: 'MERGING', authorizationId: grantId, checkedAt: new Date() },
    });
    if (!won.count) return false;
    await tx.auditEvent.create({
      data: {
        workspaceId: row.workspaceId,
        actorId: actor.actorId,
        action: 'pr.' + action + '_claimed',
        metadata: {
          requestId: row.id,
          clickId,
          authorizationId: grantId,
          headSha: review.headSha,
          pullRequestNumber: review.pullRequestNumber,
        },
      },
    });
    return true;
  });
}

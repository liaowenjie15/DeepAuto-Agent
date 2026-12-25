import { createHash } from 'node:crypto';
import {
  defaultExecutionCapabilityId,
  prReviewResultSchema,
} from '@deepauto/contracts';
import {
  type CollaborationScope,
  collaborationScope,
  createOrGetPrReviewExecution,
  getActiveGitHubIdentityBinding,
  type LarkTokenCipher,
  type Prisma,
  type PrismaClient,
  type PrReviewExecution,
  sealMergeAction,
} from '@deepauto/db';
import type {
  GitHubMergeProvider,
  GitHubRepositoryPermissionReader,
  MergeSubject,
} from '@deepauto/github';
import type { CollaborationClient, FeishuClient } from '@deepauto/lark';
import { deliveredPullRequest } from './lark-doc-comment-runtime';
import { isProductProposal } from './lark-doc-intent';
import { resolveMergeOwner } from './pr-merge-owner';

export type MergeConfiguration = CollaborationScope & {
  repository: string;
  repositoryId: string;
  botUserId: string;
  botOpenId?: string;
  allowedGroupChatIds: readonly string[];
  provider: GitHubMergeProvider;
  permissions: GitHubRepositoryPermissionReader;
  client: FeishuClient;
  collaboration: CollaborationClient;
  cipher: LarkTokenCipher;
};
const originSelect = {
  id: true,
  source: true,
  workspaceId: true,
  actorId: true,
  repositoryId: true,
  anchor: true,
  conversationKey: true,
  instruction: true,
  larkMessage: {
    select: {
      appId: true,
      tenantKey: true,
      chatId: true,
      messageId: true,
      senderOpenId: true,
      chatType: true,
      kind: true,
      publicTaskId: true,
    },
  },
  larkDocComment: {
    select: {
      appId: true,
      tenantKey: true,
      workspaceId: true,
      deliveryClaimedAt: true,
      opener: true,
      authorization: {
        select: {
          githubIdentityBindingId: true,
          bindingVersion: true,
          githubUserId: true,
          source: true,
          workspaceId: true,
          repositoryId: true,
          repository: true,
          actorId: true,
        },
      },
      rootMessageId: true,
      privateChatId: true,
      senderOpenId: true,
      pullRequestNumber: true,
      headRef: true,
      productChange: true,
    },
  },
  job: {
    select: {
      status: true,
      capabilityId: true,
      planConfirmation: {
        select: {
          plan: { select: { publicId: true, sourceInvocationId: true } },
        },
      },
    },
  },
} satisfies Prisma.InvocationSelect;
const mergeInclude = {
  review: true,
  origin: { select: originSelect },
  click: {
    select: {
      actorId: true,
      workspaceId: true,
      repositoryId: true,
      source: true,
      anchor: true,
    },
  },
  deliveries: true,
} satisfies Prisma.PrMergeRequestInclude;
export type MergeTask = Prisma.PrMergeRequestGetPayload<{
  include: typeof mergeInclude;
}>;
export function mergeWhere(config: MergeConfiguration) {
  return {
    ...collaborationScope(config),
    review: {
      workspaceId: config.workspaceId,
      providerRepositoryId: config.repositoryId,
      repositoryFullName: config.repository,
    },
  };
}
export function loadMerge(
  db: PrismaClient,
  config: MergeConfiguration,
  id: string,
) {
  return db.prMergeRequest.findFirstOrThrow({
    where: { id, ...mergeWhere(config) },
    include: mergeInclude,
  });
}
export function mergeSubject(row: MergeTask): MergeSubject {
  const r = row.review;
  return {
    repositoryId: r.providerRepositoryId,
    repository: r.repositoryFullName,
    pullRequestNumber: r.pullRequestNumber,
    headSha: r.headSha,
    baseSha: r.baseSha,
    headRef: row.headRef,
    baseRef: row.baseRef,
  };
}

function location(origin: MergeTask['origin'], config: MergeConfiguration) {
  const m = origin.larkMessage;
  const doc = origin.larkDocComment;
  if (
    origin.source !== 'FEISHU' ||
    origin.workspaceId !== config.workspaceId ||
    origin.repositoryId !== config.repositoryId ||
    origin.job?.status !== 'COMPLETED' ||
    origin.job.capabilityId !== defaultExecutionCapabilityId ||
    Boolean(m) === Boolean(doc)
  )
    return null;
  if (
    doc &&
    doc.workspaceId === config.workspaceId &&
    doc.opener === 'SENT' &&
    doc.deliveryClaimedAt &&
    doc.appId === config.appId &&
    doc.tenantKey === config.tenantKey &&
    origin.anchor === 'COMMENT' &&
    doc.rootMessageId &&
    doc.privateChatId
  )
    return {
      chatId: doc.privateChatId,
      messageId: doc.rootMessageId,
      openId: doc.senderOpenId,
      group: false,
    };
  if (
    m &&
    m.appId === config.appId &&
    m.tenantKey === config.tenantKey &&
    origin.anchor === 'MESSAGE' &&
    (m.kind === 'CHAT' || m.kind === 'PLAN_EXECUTION') &&
    (m.chatType === 'P2P' || config.allowedGroupChatIds.includes(m.chatId))
  )
    return {
      chatId: m.chatId,
      messageId: m.messageId,
      openId: m.senderOpenId,
      group: m.chatType === 'GROUP',
    };
  return null;
}

export async function currentDeliveryIdentity(
  db: PrismaClient,
  config: MergeConfiguration,
  origin: MergeTask['origin'],
) {
  const address = location(origin, config);
  if (
    !address ||
    !(await db.workspaceRepository.findFirst({
      where: {
        workspaceId: config.workspaceId,
        providerRepositoryId: config.repositoryId,
        enabled: true,
        OR: [
          { repositoryFullName: null },
          { repositoryFullName: config.repository },
        ],
      },
      select: { id: true },
    }))
  )
    return null;
  const binding = await getActiveGitHubIdentityBinding(db, {
    workspaceId: config.workspaceId,
    actorId: origin.actorId,
    expectedLarkOpenId: address.openId,
  });
  if (
    !binding ||
    binding.githubUserId === config.botUserId ||
    binding.githubLogin.endsWith('[bot]')
  )
    return null;
  if (origin.larkDocComment) {
    const grant = origin.larkDocComment.authorization;
    if (
      !grant ||
      grant.source !== 'FEISHU_OAUTH' ||
      grant.workspaceId !== config.workspaceId ||
      grant.actorId !== origin.actorId ||
      grant.repositoryId !== config.repositoryId ||
      grant.repository !== config.repository ||
      grant.githubIdentityBindingId !== binding.id ||
      grant.bindingVersion !== binding.version ||
      grant.githubUserId !== binding.githubUserId
    )
      return null;
  }
  return binding;
}

export function passedReview(review: PrReviewExecution) {
  if (
    review.status !== 'COMPLETED' ||
    review.publicationStatus !== 'PUBLISHED' ||
    !review.publishedReviewId ||
    !review.publicationMarker
  )
    return null;
  const parsed = prReviewResultSchema.safeParse(review.result);
  if (
    !parsed.success ||
    parsed.data.status !== 'completed' ||
    parsed.data.findings.some((item) => item.severity === 'blocking')
  )
    return null;
  const subject = parsed.data.subject;
  return subject.workspaceId === review.workspaceId &&
    subject.repositoryId === review.providerRepositoryId &&
    subject.actorId === review.actorId &&
    subject.pullRequestNumber === review.pullRequestNumber &&
    subject.headSha === review.headSha &&
    subject.baseSha === review.baseSha
    ? subject
    : null;
}

// 仅新准入且有真实成功产物的飞书代码任务会产生评审。历史任务和 GitHub 评论不回扫发卡。
export async function startDeliveredReview(
  db: PrismaClient,
  config: MergeConfiguration,
) {
  const candidate = await db.job.findFirst({
    where: {
      prepareMergeCard: true,
      status: 'COMPLETED',
      capabilityId: defaultExecutionCapabilityId,
      invocation: {
        source: 'FEISHU',
        workspaceId: config.workspaceId,
        repositoryId: config.repositoryId,
        OR: [
          {
            larkMessage: {
              is: { appId: config.appId, tenantKey: config.tenantKey },
            },
          },
          {
            larkDocComment: {
              is: { appId: config.appId, tenantKey: config.tenantKey },
            },
          },
        ],
      },
    },
    orderBy: { updatedAt: 'asc' },
    select: {
      id: true,
      updatedAt: true,
      currentAttemptNumber: true,
      invocation: { select: originSelect },
      attempts: {
        orderBy: { number: 'desc' },
        take: 1,
        select: {
          number: true,
          execution: {
            select: {
              id: true,
              status: true,
              capabilityId: true,
              artifacts: {
                where: { name: { in: ['PULL_REQUEST', 'COMMIT_SHA'] } },
              },
            },
          },
        },
      },
    },
  });
  if (!candidate) return;
  const job = candidate;
  // 先轮转再读取远端，单个 PR 查询不可用时，其余交付仍可继续。
  const checkedAt = new Date();
  const turn = await db.job.updateMany({
    where: {
      id: job.id,
      prepareMergeCard: true,
      status: 'COMPLETED',
      updatedAt: job.updatedAt,
    },
    data: { updatedAt: checkedAt },
  });
  if (!turn.count) return;
  const origin = job.invocation;
  const address = location(origin, config);
  const attempt = job.attempts[0];
  const execution = attempt?.execution;
  const number = deliveredPullRequest(
    config.repository,
    execution?.artifacts.find((item) => item.name === 'PULL_REQUEST')?.value,
  );
  const commit = execution?.artifacts.find(
    (item) => item.name === 'COMMIT_SHA',
  )?.value;
  const doc = origin.larkDocComment;
  async function skip(reason: string) {
    await db.$transaction(async (tx) => {
      const won = await tx.job.updateMany({
        where: { id: job.id, prepareMergeCard: true, updatedAt: checkedAt },
        data: { prepareMergeCard: false },
      });
      if (won.count)
        await tx.auditEvent.create({
          data: {
            workspaceId: config.workspaceId,
            actorId: origin.actorId,
            jobId: job.id,
            action: 'pr.merge_card_skipped',
            metadata: { reason },
          },
        });
    });
  }
  if (
    !number ||
    !commit ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    execution?.artifacts.length !== 2 ||
    !address ||
    attempt?.number !== job.currentAttemptNumber ||
    !execution ||
    execution.status !== 'COMPLETED' ||
    execution.capabilityId !== defaultExecutionCapabilityId ||
    (doc?.pullRequestNumber && doc.pullRequestNumber !== number)
  )
    return skip('invalid_delivery');
  const identity = await currentDeliveryIdentity(db, config, origin);
  if (
    !identity ||
    !(await config.permissions.read({
      githubLogin: identity.githubLogin,
      githubUserId: identity.githubUserId,
      repository: config.repository,
      repositoryId: config.repositoryId,
    }))
  )
    return skip('authorization_missing');
  const pr = await config.provider.inspect(number);
  const branch =
    doc?.headRef ??
    'deepauto/execution-' +
      createHash('sha256').update(execution.id).digest('hex').slice(0, 16);
  if (pr.merged || !pr.open || pr.headSha !== commit || pr.headRef !== branch)
    return skip('delivery_changed');
  const review = await createOrGetPrReviewExecution(db, {
    workspaceId: config.workspaceId,
    actorId: origin.actorId,
    providerActorId: identity.githubUserId,
    providerRepositoryId: config.repositoryId,
    repositoryFullName: config.repository,
    pullRequestNumber: number,
    baseSha: pr.baseSha,
    headSha: pr.headSha,
    sourceEventId: `lark-review:${origin.id}:${pr.baseSha}:${pr.headSha}`,
  });
  if (review.status !== 'accepted') return skip('review_denied');
  await db.$transaction(async (tx) => {
    const won = await tx.job.updateMany({
      where: {
        id: job.id,
        invocationId: origin.id,
        updatedAt: checkedAt,
        status: 'COMPLETED',
        prepareMergeCard: true,
      },
      data: { prepareMergeCard: false },
    });
    if (!won.count) return;
    const linked = await tx.prReviewExecution.findFirstOrThrow({
      where: {
        id: review.executionId,
        workspaceId: config.workspaceId,
        providerRepositoryId: config.repositoryId,
        actorId: origin.actorId,
        providerActorId: identity.githubUserId,
        pullRequestNumber: number,
        baseSha: pr.baseSha,
        headSha: pr.headSha,
        repository: { enabled: true },
      },
    });
    const created = await tx.prMergeRequest.createMany({
      data: [
        {
          ...collaborationScope(config),
          originId: origin.id,
          reviewId: linked.id,
          baseRef: pr.baseRef,
          headRef: pr.headRef,
          expiresAt: new Date(Date.now() + 7 * 86400000),
        },
      ],
      skipDuplicates: true,
    });
    await tx.auditEvent.create({
      data: {
        workspaceId: config.workspaceId,
        actorId: origin.actorId,
        jobId: job.id,
        action: 'pr.merge_review_linked',
        metadata: { reviewId: linked.id, created: created.count === 1 },
      },
    });
  });
}

export async function sendReadyCards(
  db: PrismaClient,
  config: MergeConfiguration,
  row: MergeTask,
) {
  const address = location(row.origin, config);
  const subject = passedReview(row.review);
  if (
    !address ||
    !subject ||
    row.origin.actorId !== row.review.actorId ||
    !row.review.providerActorId
  )
    return;
  let proposer =
    row.origin.larkDocComment?.productChange ||
    (row.origin.larkMessage?.kind === 'CHAT' &&
      isProductProposal(row.origin.instruction));
  const plan = row.origin.job?.planConfirmation?.plan;
  if (plan && row.origin.larkMessage?.kind === 'PLAN_EXECUTION') {
    const source = await db.invocation.findFirst({
      where: {
        id: plan.sourceInvocationId,
        workspaceId: config.workspaceId,
        actorId: row.origin.actorId,
        source: 'FEISHU',
        anchor: 'MESSAGE',
        conversationKey: row.origin.conversationKey,
        larkMessage: {
          is: {
            appId: config.appId,
            tenantKey: config.tenantKey,
            senderOpenId: address.openId,
            chatId: address.chatId,
          },
        },
      },
      select: { instruction: true },
    });
    proposer = Boolean(source && isProductProposal(source.instruction));
  }
  const owner = await resolveMergeOwner(
    db,
    row.workspaceId,
    {
      repository: config.repository,
      number: row.review.pullRequestNumber,
      paths: subject.changedFiles.map((file) => file.path),
      proposerId: proposer ? row.origin.actorId : null,
      taskKey:
        row.origin.larkMessage?.publicTaskId ??
        row.origin.job?.planConfirmation?.plan.publicId ??
        null,
    },
    config.botUserId,
    config.botOpenId,
  );
  if (!owner) return;
  const author = await currentDeliveryIdentity(db, config, row.origin);
  if (
    !author ||
    author.githubUserId !== row.review.providerActorId ||
    !(await config.permissions.read({
      githubUserId: author.githubUserId,
      githubLogin: author.githubLogin,
      repositoryId: config.repositoryId,
      repository: config.repository,
    }))
  )
    return;
  if (row.state === 'REVIEWING') {
    let visible = owner.openId === address.openId;
    if (address.group && !visible) {
      try {
        visible = await config.collaboration.ownerInChat(
          address.chatId,
          owner.openId,
        );
      } catch {
        visible = false;
      }
    }
    const expiresAt = new Date(Date.now() + 7 * 86400000);
    await db.$transaction(async (tx) => {
      const updated = await tx.prMergeRequest.updateMany({
        where: {
          id: row.id,
          ...mergeWhere(config),
          state: 'REVIEWING',
          expiresAt: { gt: new Date() },
          review: {
            ...mergeWhere(config).review,
            repository: { enabled: true },
            status: 'COMPLETED',
            publicationStatus: 'PUBLISHED',
            headSha: row.review.headSha,
            baseSha: row.review.baseSha,
          },
        },
        data: {
          state: 'READY',
          ownerId: owner.memberId,
          ownerReason: owner.reason,
          expiresAt,
        },
      });
      if (!updated.count) return;
      await tx.prMergeCardDelivery.create({
        data: {
          requestId: row.id,
          location: 'ORIGIN',
          chatId: address.chatId,
          parentMessageId: address.messageId,
        },
      });
      if (!visible)
        await tx.prMergeCardDelivery.create({
          data: {
            requestId: row.id,
            location: 'OWNER',
            recipientOpenId: owner.openId,
          },
        });
      await tx.auditEvent.create({
        data: {
          workspaceId: row.workspaceId,
          actorId: row.origin.actorId,
          action: 'pr.merge_ready',
          metadata: {
            requestId: row.id,
            ownerId: owner.memberId,
            reason: owner.reason,
          },
        },
      });
    });
    row = await loadMerge(db, config, row.id);
  }
  if (
    row.state !== 'READY' ||
    row.ownerId !== owner.memberId ||
    row.expiresAt <= new Date()
  )
    return;
  for (const delivery of row.deliveries) {
    if (
      delivery.delivery !== 'PENDING' ||
      (delivery.recipientOpenId && delivery.recipientOpenId !== owner.openId)
    )
      continue;
    const ticket = sealMergeAction(config.cipher, row, delivery.id);
    const claimed = await db.prMergeCardDelivery.updateMany({
      where: {
        id: delivery.id,
        requestId: row.id,
        delivery: 'PENDING',
        request: {
          state: 'READY',
          expiresAt: { gt: new Date() },
          ...mergeWhere(config),
        },
      },
      data: { delivery: 'CLAIMED' },
    });
    if (!claimed.count) continue;
    try {
      const receipt = await config.collaboration.sendMergeCard(
        delivery,
        {
          repository: config.repository,
          number: row.review.pullRequestNumber,
          ownerOpenId: owner.openId,
          headSha: row.review.headSha,
          headRef: row.headRef,
          baseRef: row.baseRef,
          expiresAt: row.expiresAt,
          ticket,
        },
        'merge:' + delivery.id,
      );
      await db.prMergeCardDelivery.update({
        where: { id: delivery.id, requestId: row.id, delivery: 'CLAIMED' },
        data: { ...receipt, delivery: 'SENT' },
      });
    } catch {
      await db.prMergeCardDelivery.updateMany({
        where: { id: delivery.id, requestId: row.id, delivery: 'CLAIMED' },
        data: { delivery: 'UNKNOWN' },
      });
    }
  }
}

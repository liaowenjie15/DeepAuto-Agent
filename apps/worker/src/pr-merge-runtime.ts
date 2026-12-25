import {
  claimMergeWrite,
  createGitHubAuthorizationSnapshot,
  getActiveGitHubIdentityBinding,
  type LarkDeliveryState,
  matchesMergeLocation,
  type PrismaClient,
  type PrMergeState,
} from '@deepauto/db';
import {
  currentDeliveryIdentity,
  loadMerge,
  type MergeConfiguration,
  type MergeTask,
  mergeSubject,
  mergeWhere,
  passedReview,
  sendReadyCards,
  startDeliveredReview,
} from './pr-merge-card';

async function settle(
  db: PrismaClient,
  config: MergeConfiguration,
  row: MergeTask,
  next: 'MERGED' | 'ALREADY_MERGED' | 'REJECTED' | 'EXPIRED' | 'UNKNOWN',
  reason: string,
  mergeSha?: string,
) {
  await db.$transaction(async (tx) => {
    const updated = await tx.prMergeRequest.updateMany({
      where: {
        id: row.id,
        ...mergeWhere(config),
        state: row.state,
        clickId: row.clickId,
        reviewId: row.review.id,
      },
      data: {
        state: next,
        reason,
        checkedAt: new Date(),
        mergeSha,
        cleanup: next === 'MERGED' ? 'PENDING' : 'SKIPPED',
      },
    });
    if (!updated.count) return;
    if (row.state === 'UNKNOWN' && next === 'ALREADY_MERGED') {
      await tx.prMergeCardDelivery.updateMany({
        where: { requestId: row.id, updateState: 'SENT' },
        data: { updateState: 'PENDING' },
      });
    }
    await tx.auditEvent.create({
      data: {
        workspaceId: row.workspaceId,
        actorId: row.click?.actorId ?? row.origin.actorId,
        action: 'pr.merge_result',
        metadata: { requestId: row.id, state: next, reason },
      },
    });
  });
}

async function clickGrant(
  db: PrismaClient,
  config: MergeConfiguration,
  row: MergeTask,
) {
  const click = row.click;
  const card = row.deliveries.find((d) => d.id === row.clickDeliveryId);
  if (
    !click ||
    click.source !== 'FEISHU' ||
    click.anchor !== 'MESSAGE' ||
    !row.clickOpenId ||
    click.workspaceId !== config.workspaceId ||
    click.repositoryId !== config.repositoryId ||
    !card ||
    card.delivery !== 'SENT' ||
    !card.messageId ||
    !card.chatId ||
    (card.location === 'OWNER' && click.actorId !== row.ownerId) ||
    !matchesMergeLocation(
      config,
      row.origin,
      card,
      row.clickOpenId,
      config.repositoryId,
    )
  )
    return null;
  const identity = {
    workspaceId: row.workspaceId,
    actorId: click.actorId,
    expectedLarkOpenId: row.clickOpenId,
  };
  const binding = await getActiveGitHubIdentityBinding(db, identity);
  if (
    !binding ||
    binding.id !== row.clickBindingId ||
    binding.version !== row.clickBindingVersion ||
    binding.githubUserId === config.botUserId ||
    binding.githubLogin.endsWith('[bot]') ||
    !(await db.workspaceRepository.findFirst({
      where: {
        workspaceId: row.workspaceId,
        enabled: true,
        providerRepositoryId: config.repositoryId,
      },
    }))
  )
    return null;
  const grant = await createGitHubAuthorizationSnapshot(db, {
    ...identity,
    repository: config.repository,
    repositoryId: config.repositoryId,
    readPermission: (subject) => config.permissions.read(subject),
  });
  return grant &&
    grant.githubUserId === binding.githubUserId &&
    grant.bindingVersion === binding.version
    ? grant
    : null;
}

async function executeClick(
  db: PrismaClient,
  config: MergeConfiguration,
  row: MergeTask,
) {
  const subject = mergeSubject(row);
  const review = row.review;
  if (row.expiresAt <= new Date())
    return settle(db, config, row, 'EXPIRED', 'expired');
  if (
    !passedReview(review) ||
    !review.publicationMarker ||
    !review.publishedReviewId
  )
    return settle(db, config, row, 'REJECTED', 'review_changed');
  if (!(await clickGrant(db, config, row))) {
    // 尚未领取远端写入权。保留点击对应的 Invocation 去重，其他真人仍可单独发起。
    return db.$transaction(async (tx) => {
      const denied = await tx.prMergeRequest.updateMany({
        where: {
          id: row.id,
          ...mergeWhere(config),
          state: 'CHECKING',
          clickId: row.clickId,
          authorizationId: null,
        },
        data: {
          state: 'READY',
          clickId: null,
          clickOpenId: null,
          clickDeliveryId: null,
          clickBindingId: null,
          clickBindingVersion: null,
          checkedAt: null,
        },
      });
      if (denied.count)
        await tx.auditEvent.create({
          data: {
            workspaceId: row.workspaceId,
            actorId: row.click?.actorId,
            action: 'pr.merge_click_denied',
            metadata: { requestId: row.id, invocationId: row.clickId },
          },
        });
    });
  }
  const eligible = await config.provider.eligible(subject);
  if (eligible === 'merged')
    return settle(db, config, row, 'ALREADY_MERGED', 'observed_merged');
  if (
    eligible !== 'ready' ||
    !(await config.provider.hasReview(
      subject,
      review.publicationMarker,
      review.publishedReviewId,
      config.botUserId,
    ))
  )
    return settle(db, config, row, 'REJECTED', 'eligibility_changed');
  const result = await config.provider.squash(subject, async () => {
    const grant = await clickGrant(db, config, row);
    return Boolean(
      grant && (await claimMergeWrite(db, row, grant.id, 'squash')),
    );
  });
  const latest = await loadMerge(db, config, row.id);
  if (result.state === 'MERGED' && latest.state === 'MERGING')
    return settle(db, config, latest, 'MERGED', 'squashed', result.sha);
  if (latest.state === 'MERGING' || latest.state === 'CHECKING')
    await settle(
      db,
      config,
      latest,
      result.state === 'UNKNOWN' ? 'UNKNOWN' : 'REJECTED',
      result.state === 'UNKNOWN' ? 'receipt_unknown' : 'not_merged',
    );
}

async function cleanup(
  db: PrismaClient,
  config: MergeConfiguration,
  row: MergeTask,
) {
  if (!row.mergeSha || row.state !== 'MERGED' || row.cleanup !== 'PENDING')
    return;
  let sent = false;
  let status: LarkDeliveryState;
  try {
    if (!(await clickGrant(db, config, row))) status = 'SKIPPED';
    else
      status = await config.provider.cleanup(
        mergeSubject(row),
        row.mergeSha,
        async () => {
          const grant = await clickGrant(db, config, row);
          sent = Boolean(
            grant && (await claimMergeWrite(db, row, grant.id, 'cleanup')),
          );
          return sent;
        },
      );
  } catch {
    status = sent ? 'UNKNOWN' : 'SKIPPED';
  }
  await db.$transaction(async (tx) => {
    const finished = await tx.prMergeRequest.updateMany({
      where: {
        id: row.id,
        ...mergeWhere(config),
        state: 'MERGED',
        mergeSha: row.mergeSha,
        cleanup: sent ? 'CLAIMED' : 'PENDING',
      },
      data: { cleanup: status },
    });
    if (finished.count)
      await tx.auditEvent.create({
        data: {
          workspaceId: row.workspaceId,
          actorId: row.click?.actorId,
          action: 'pr.cleanup_result',
          metadata: { requestId: row.id, status },
        },
      });
  });
}

export function finalCard(state: PrMergeState, cleanup: LarkDeliveryState) {
  switch (state) {
    case 'MERGED':
      return {
        status: 'success' as const,
        title: 'PR 已 Squash 合并',
        text:
          cleanup === 'SENT'
            ? '已删除源分支。'
            : cleanup === 'UNKNOWN'
              ? '源分支清理结果待核对。'
              : '未执行源分支清理。',
      };
    case 'ALREADY_MERGED':
      return {
        status: 'info' as const,
        title: 'PR 已合并',
        text: '未重复合并，未执行源分支清理。',
      };
    case 'UNKNOWN':
      return {
        status: 'warning' as const,
        title: '合并结果待核对',
        text: '请查看 GitHub 状态。系统不会自动重发合并请求或删除源分支。',
      };
    case 'EXPIRED':
      return {
        status: 'warning' as const,
        title: '合并卡片已失效',
        text: '请查看最新的 PR 和评审结果。',
      };
    case 'REJECTED':
      return {
        status: 'warning' as const,
        title: '本次合并未执行成功',
        text: '请复核点击者权限、当前版本和必要检查。',
      };
    default:
      return null;
  }
}

async function updateNextCard(db: PrismaClient, config: MergeConfiguration) {
  const card = await db.prMergeCardDelivery.findFirst({
    where: {
      delivery: 'SENT',
      updateState: 'PENDING',
      request: {
        ...mergeWhere(config),
        state: {
          in: ['MERGED', 'ALREADY_MERGED', 'REJECTED', 'EXPIRED', 'UNKNOWN'],
        },
        cleanup: { in: ['SENT', 'UNKNOWN', 'SKIPPED'] },
      },
    },
    include: {
      request: { include: { review: { select: { pullRequestNumber: true } } } },
    },
    orderBy: { updatedAt: 'asc' },
  });
  if (!card || !card.chatId || !card.messageId) return;
  const row = card.request;
  const body = finalCard(row.state, row.cleanup);
  if (!body) return;
  const won = await db.prMergeCardDelivery.updateMany({
    where: {
      id: card.id,
      requestId: row.id,
      updateState: 'PENDING',
      request: { state: row.state },
    },
    data: { updateState: 'CLAIMED' },
  });
  if (!won.count) return;
  let updated = false;
  try {
    await config.client.updateStatusCard(
      {
        appId: config.appId,
        tenantKey: config.tenantKey,
        chatId: card.chatId,
        messageId: card.messageId,
      },
      {
        ...body,
        text: `[查看 PR #${row.review.pullRequestNumber}](https://github.com/${config.repository}/pull/${row.review.pullRequestNumber})\n${body.text}`,
      },
    );
    updated = true;
  } finally {
    await db.prMergeCardDelivery.updateMany({
      where: { id: card.id, requestId: row.id, updateState: 'CLAIMED' },
      data: { updateState: updated ? 'SENT' : 'UNKNOWN' },
    });
    if (updated && row.state === 'UNKNOWN') {
      // 只在先前更新明确送达后补发新的对账结论。
      await db.prMergeCardDelivery.updateMany({
        where: {
          id: card.id,
          requestId: row.id,
          updateState: 'SENT',
          request: { state: 'ALREADY_MERGED' },
        },
        data: { updateState: 'PENDING' },
      });
    }
  }
}

async function checkReview(
  db: PrismaClient,
  config: MergeConfiguration,
  row: MergeTask,
) {
  if (row.expiresAt <= new Date())
    return settle(db, config, row, 'EXPIRED', 'expired');
  const r = row.review;
  if (
    ['INCOMPLETE', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(r.status) ||
    ['FAILED', 'STALE'].includes(r.publicationStatus)
  )
    return settle(db, config, row, 'EXPIRED', 'no_current_review');
  if (r.status !== 'COMPLETED' || r.publicationStatus !== 'PUBLISHED') return;
  if (!passedReview(r) || !r.publicationMarker || !r.publishedReviewId)
    return settle(db, config, row, 'EXPIRED', 'blocking_or_invalid');
  const author = await currentDeliveryIdentity(db, config, row.origin);
  if (
    !author ||
    author.githubUserId !== r.providerActorId ||
    row.origin.actorId !== r.actorId
  )
    return settle(db, config, row, 'EXPIRED', 'delivery_authorization_changed');
  const subject = mergeSubject(row);
  const eligible = await config.provider.eligible(subject);
  if (eligible === 'merged')
    return settle(db, config, row, 'ALREADY_MERGED', 'observed_merged');
  if (eligible === 'stale') return settle(db, config, row, 'EXPIRED', 'stale');
  if (eligible !== 'ready') {
    if (row.state === 'READY')
      await settle(db, config, row, 'EXPIRED', 'no_longer_eligible');
    return;
  }
  if (
    !(await config.provider.hasReview(
      subject,
      r.publicationMarker,
      r.publishedReviewId,
      config.botUserId,
    ))
  ) {
    if (row.state === 'READY')
      await settle(db, config, row, 'EXPIRED', 'review_unavailable');
    return;
  }
  if (
    row.state === 'READY' &&
    !row.deliveries.some((d) => d.delivery === 'PENDING')
  )
    return;
  await sendReadyCards(db, config, row);
}

export async function processMergeTick(
  db: PrismaClient,
  config: MergeConfiguration,
) {
  const scope = mergeWhere(config);
  const now = new Date();
  const expired = new Date(now.getTime() - 5 * 60000);
  const candidate = await db.prMergeRequest.findFirst({
    where: {
      ...scope,
      OR: [
        { state: 'ACCEPTED' },
        { state: 'MERGED', cleanup: 'PENDING' },
        { state: { in: ['MERGING', 'CHECKING'] }, updatedAt: { lt: expired } },
        { state: 'MERGED', cleanup: 'CLAIMED', updatedAt: { lt: expired } },
      ],
    },
    orderBy: { updatedAt: 'asc' },
  });
  if (candidate) {
    const row = await loadMerge(db, config, candidate.id);
    if (row.state === 'ACCEPTED') {
      const won = await db.prMergeRequest.updateMany({
        where: {
          id: row.id,
          ...scope,
          state: 'ACCEPTED',
          clickId: row.clickId,
        },
        data: { state: 'CHECKING', checkedAt: now },
      });
      if (!won.count) return;
      try {
        await executeClick(db, config, await loadMerge(db, config, row.id));
      } catch {
        const latest = await loadMerge(db, config, row.id);
        if (latest.state === 'MERGING')
          await settle(db, config, latest, 'UNKNOWN', 'dispatch_uncertain');
        else if (latest.state === 'CHECKING')
          await settle(db, config, latest, 'REJECTED', 'check_unavailable');
        else throw new Error('Unexpected merge settlement');
      }
    } else if (row.state === 'MERGED' && row.cleanup === 'PENDING')
      await cleanup(db, config, row);
    else if (row.updatedAt < expired) {
      if (row.state === 'MERGING')
        await settle(db, config, row, 'UNKNOWN', 'abandoned_merge');
      if (row.state === 'CHECKING')
        await settle(db, config, row, 'REJECTED', 'abandoned_check');
      if (row.state === 'MERGED' && row.cleanup === 'CLAIMED')
        await db.prMergeRequest.updateMany({
          where: { id: row.id, ...scope, state: 'MERGED', cleanup: 'CLAIMED' },
          data: { cleanup: 'UNKNOWN' },
        });
    }
    return;
  }
  const pending = await db.prMergeRequest.findFirst({
    where: {
      ...scope,
      AND: [
        {
          OR: [
            { state: { in: ['REVIEWING', 'READY'] } },
            {
              state: 'UNKNOWN',
              expiresAt: { gt: now },
              review: { repository: { enabled: true } },
            },
          ],
        },
      ],
      OR: [
        { checkedAt: null },
        { checkedAt: { lt: new Date(now.getTime() - 60000) } },
      ],
    },
    orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
    select: { id: true, state: true, checkedAt: true },
  });
  if (!pending) return;
  const won = await db.prMergeRequest.updateMany({
    where: { ...scope, ...pending },
    data: { checkedAt: now },
  });
  if (!won.count) return;
  const row = await loadMerge(db, config, pending.id);
  if (row.state === 'UNKNOWN') {
    // 即使已合并也无法归因于本次点击，绝不继续清理。
    const observed = await config.provider.inspect(
      row.review.pullRequestNumber,
    );
    if (observed.merged)
      await settle(
        db,
        config,
        row,
        'ALREADY_MERGED',
        'reconciled_without_attribution',
      );
  } else if (row.state === 'REVIEWING' || row.state === 'READY')
    await checkReview(db, config, row);
}

export function startCollaborationRuntime(
  db: PrismaClient,
  config: MergeConfiguration,
  comment?: () => Promise<void>,
) {
  let closed = false;
  const running = new Set<Promise<void>>();
  const timers: ReturnType<typeof setInterval>[] = [];
  function poll(name: string, work: () => Promise<void>, ms: number) {
    let active = false;
    function tick() {
      if (closed || active) return;
      active = true;
      const pending = work()
        .catch(() => console.warn('Collaboration worker cycle failed: ' + name))
        .finally(() => {
          active = false;
          running.delete(pending);
        });
      running.add(pending);
    }
    timers.push(setInterval(tick, ms));
    tick();
  }
  if (comment) poll('comment', comment, 2000);
  poll('review', () => startDeliveredReview(db, config), 5000);
  poll('merge', () => processMergeTick(db, config), 2000);
  poll('card', () => updateNextCard(db, config), 2000);
  poll(
    'reconcile',
    async () => {
      const cutoff = new Date(Date.now() - 5 * 60000);
      const where = { request: mergeWhere(config), updatedAt: { lt: cutoff } };
      await db.prMergeCardDelivery.updateMany({
        where: { ...where, delivery: 'CLAIMED' },
        data: { delivery: 'UNKNOWN' },
      });
      await db.prMergeCardDelivery.updateMany({
        where: { ...where, updateState: 'CLAIMED' },
        data: { updateState: 'UNKNOWN' },
      });
    },
    60000,
  );
  return {
    async close() {
      closed = true;
      for (const timer of timers) clearInterval(timer);
      await Promise.all(running);
    },
  };
}

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  acceptMergeClick,
  claimDocComment,
  claimMergeWrite,
  continueDocComment,
  createGitHubAuthorizationSnapshot,
  createLarkTokenCipher,
  createPrismaClient,
  enqueueCommentPlan,
  getQueuedExecutionAuthority,
  getQueuedExecutionJob,
  getTestEnvironment,
  prepareCommentPlan,
  recordDocComment,
  sealMergeAction,
  setWorkspaceMergeOwner,
  setWorkspaceRepositoryName,
} from '../../packages/db/src';

const db = createPrismaClient(getTestEnvironment().databaseUrl);
const workspaceId = randomUUID();
const actorId = randomUUID();
const senderOpenId = 'ou_fixture';
const scope = {
  workspaceId,
  appId: 'cli_fixture',
  tenantKey: 'tenant',
  allowedGroupChatIds: ['oc_group'],
};
const cipher = createLarkTokenCipher(Buffer.alloc(32, 3).toString('base64'));
const repositoryId = '111';
const repository = 'example/project';
const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const authorized = {
  source: 'feishu' as const,
  workspaceId,
  actorId,
  memberRole: 'OPERATOR' as const,
  conversationKey: 'doc:' + workspaceId,
  anchor: 'comment' as const,
  instruction: 'Document comment mention',
  receivedAt: new Date().toISOString(),
};
beforeAll(async () => {
  await db.workspace.create({
    data: {
      id: workspaceId,
      members: {
        create: {
          id: actorId,
          larkOpenId: senderOpenId,
          githubUserId: '123',
          role: 'OPERATOR',
        },
      },
      repositories: {
        create: {
          providerRepositoryId: repositoryId,
          repositoryFullName: repository,
        },
      },
    },
  });
  await db.gitHubIdentityBinding.create({
    data: { workspaceId, actorId, githubUserId: '123', githubLogin: 'fixture' },
  });
});
afterAll(async () => {
  try {
    await db.prMergeRequest.deleteMany({ where: { workspaceId } });
    await db.larkDocComment.deleteMany({ where: { workspaceId } });
    await db.planConfirmation.deleteMany({ where: { actorId } });
    await db.conversationContext.deleteMany({ where: { workspaceId } });
    await db.auditEvent.deleteMany({ where: { workspaceId } });
    await db.invocation.deleteMany({ where: { workspaceId } });
    await db.gitHubAuthorizationSnapshot.deleteMany({ where: { workspaceId } });
    await db.workspace.deleteMany({ where: { id: workspaceId } });
  } finally {
    await db.$disconnect();
  }
});

test('同条评论并发重投只受理一次，私聊确认只产生一个具有授权的任务和 outbox', async () => {
  const deliveryDigest = randomUUID();
  const input = {
    ...scope,
    senderOpenId,
    botOpenId: 'ou_bot',
    fileType: 'docx',
    fileDigest: 'd'.repeat(64),
    commentId: '110',
    replyId: '200',
    fileToken: 'syntheticFile',
    deliveryDigest,
    cipher,
    authorized: { ...authorized, sourceEventId: 'doc:' + deliveryDigest },
    canAccept: () => true,
  };
  const claims = await Promise.all([
    recordDocComment(db, input),
    recordDocComment(db, input),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const duplicate = randomUUID();
  expect(
    await recordDocComment(db, {
      ...input,
      deliveryDigest: duplicate,
      authorized: { ...authorized, sourceEventId: 'doc:' + duplicate },
    }),
  ).toBe(false);
  const claimed = await claimDocComment(db, { ...scope, repositoryId });
  if (!claimed) throw new Error('Expected a comment');
  expect(claimed.fileTokenEncrypted).not.toContain(input.fileToken);
  expect(
    await db.larkMessage.count({
      where: { invocationId: claimed.invocationId },
    }),
  ).toBe(0);
  const thread = {
    rootMessageId: randomUUID(),
    privateChatId: 'oc_private',
    opener: 'SENT' as const,
  };
  await db.larkDocComment.update({ where: { id: claimed.id }, data: thread });
  const grant = await createGitHubAuthorizationSnapshot(db, {
    workspaceId,
    actorId,
    repositoryId,
    repository,
    expectedLarkOpenId: senderOpenId,
    readPermission: async () => 'write',
  });
  if (!grant) throw new Error('Expected authorization');
  const target = {
    repositoryId,
    repository,
    baseSha,
    headRef: null,
    headSha: null,
    pullRequestNumber: null,
  };
  const planInput = {
    target,
    authorizationId: grant.id,
    contentDigest: 'e'.repeat(64),
    cipher,
  };
  await prepareCommentPlan(
    db,
    { ...claimed, ...thread },
    {
      ...planInput,
      draft: { objective: '调整文案', steps: ['修改按钮'], exclusions: [] },
      constraints: [],
      productChange: true,
      planTtlMs: 60000,
    },
  );
  await db.larkDocComment.update({
    where: { id: claimed.id },
    data: { prompt: 'SENT' },
  });
  const plan = await db.conversationPlan.findUniqueOrThrow({
    where: { sourceInvocationId: claimed.invocationId },
  });
  const control = {
    ...scope,
    rootMessageId: thread.rootMessageId,
    chatId: thread.privateChatId,
    senderOpenId,
    canAccept: () => true,
    authorized: {
      ...authorized,
      sourceEventId: randomUUID(),
      anchor: 'message' as const,
      instruction: '/execute ' + plan.publicId,
    },
  };
  expect(await continueDocComment(db, { ...control, chatId: 'other' })).toBe(
    false,
  );
  expect(
    await continueDocComment(db, { ...control, senderOpenId: 'ou_other' }),
  ).toBe(true);
  expect(await claimDocComment(db, { ...scope, repositoryId })).toBeNull();
  await continueDocComment(db, control);
  await continueDocComment(db, control);
  const pending = await claimDocComment(db, { ...scope, repositoryId });
  if (!pending) throw new Error('Expected a confirmed comment');
  await expect(
    enqueueCommentPlan(db, pending, {
      ...planInput,
      target: { ...target, baseSha: headSha },
    }),
  ).rejects.toThrow();
  const jobId = await enqueueCommentPlan(db, pending, planInput);
  const job = await getQueuedExecutionJob(db, jobId);
  if (!job) throw new Error('Expected a code job');
  expect(job.invocation.anchor).toBe('COMMENT');
  expect(await getQueuedExecutionAuthority(db, job)).not.toBeNull();
  expect(await db.outboxEvent.count({ where: { jobId } })).toBe(1);
  await db.gitHubIdentityBinding.update({
    where: { actorId_workspaceId: { actorId, workspaceId } },
    data: { version: { increment: 1 } },
  });
  expect(await getQueuedExecutionAuthority(db, job)).toBeNull();
});

test('无效位置不能领取合并，不同卡片的并发点击共享一次真人受理', async () => {
  const origin = await db.invocation.create({
    data: {
      source: 'FEISHU',
      anchor: 'MESSAGE',
      actorId,
      workspaceId,
      repositoryId,
      conversationKey: 'thread',
      instruction: 'Synthetic task',
      sourceEventId: randomUUID(),
      receivedAt: new Date(),
      larkMessage: {
        create: {
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          chatType: 'GROUP',
          chatId: 'oc_group',
          senderOpenId,
          messageId: 'parent',
        },
      },
    },
  });
  const review = await db.prReviewExecution.create({
    data: {
      actorId,
      workspaceId,
      providerActorId: '123',
      providerRepositoryId: repositoryId,
      pullRequestNumber: 7,
      baseSha,
      headSha,
      repositoryFullName: repository,
      sourceEventId: randomUUID(),
      status: 'COMPLETED',
      publicationStatus: 'PUBLISHED',
      publicationMarker: '<!-- deepauto-pr-review:' + 'c'.repeat(64) + ' -->',
      publishedReviewId: 900001n,
    },
  });
  const request = await db.prMergeRequest.create({
    data: {
      workspaceId,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      originId: origin.id,
      reviewId: review.id,
      ownerId: actorId,
      headRef: 'feature',
      baseRef: 'main',
      state: 'READY',
      expiresAt: new Date(Date.now() + 60000),
      deliveries: {
        create: [
          {
            location: 'ORIGIN',
            parentMessageId: 'parent',
            chatId: 'oc_group',
            messageId: randomUUID(),
            delivery: 'SENT',
          },
          {
            location: 'OWNER',
            recipientOpenId: senderOpenId,
            chatId: 'oc_private',
            messageId: randomUUID(),
            delivery: 'SENT',
          },
        ],
      },
    },
    include: { review: true, deliveries: true },
  });
  const actions = request.deliveries.map((card) => {
    if (!card.messageId || !card.chatId) throw new Error('Missing card');
    return {
      cipher,
      canAccept: () => true,
      messageId: card.messageId,
      chatId: card.chatId,
      ticket: sealMergeAction(cipher, request, card.id),
      invocation: {
        ...authorized,
        providerActorId: senderOpenId,
        anchor: 'message' as const,
        idempotencyKey: randomUUID(),
        sourceEventId: 'card:' + randomUUID(),
      },
    };
  });
  const first = actions[0];
  if (!first) throw new Error('Missing action');
  expect(
    await acceptMergeClick(db, scope, { ...first, chatId: 'unrelated' }),
  ).toBe('denied');
  expect(
    await acceptMergeClick(db, { ...scope, allowedGroupChatIds: [] }, first),
  ).toBe('denied');
  const result = await Promise.all(
    actions.map((action) => acceptMergeClick(db, scope, action)),
  );
  expect(result.sort()).toEqual(['accepted', 'duplicate']);
  expect(
    await db.auditEvent.count({
      where: { workspaceId, action: 'pr.merge_click_accepted' },
    }),
  ).toBe(1);
  const checking = await db.prMergeRequest.update({
    where: { id: request.id, state: 'ACCEPTED' },
    data: { state: 'CHECKING' },
    include: { review: true },
  });
  const clickGrant = await createGitHubAuthorizationSnapshot(db, {
    workspaceId,
    actorId,
    repositoryId,
    repository,
    expectedLarkOpenId: senderOpenId,
    readPermission: async () => 'write',
  });
  if (!clickGrant) throw new Error('Missing click grant');
  const claims = await Promise.all([
    claimMergeWrite(db, checking, clickGrant.id, 'squash'),
    claimMergeWrite(db, checking, clickGrant.id, 'squash'),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const unknown = await db.prMergeRequest.update({
    where: { id: request.id, state: 'MERGING' },
    data: { state: 'UNKNOWN' },
    include: { review: true },
  });
  expect(await claimMergeWrite(db, unknown, clickGrant.id, 'squash')).toBe(
    false,
  );
  expect(await claimMergeWrite(db, unknown, clickGrant.id, 'cleanup')).toBe(
    false,
  );
});

test('工作区映射需要管理员，不能启用额外仓库或指定跨工作区负责人', async () => {
  const adminId = randomUUID();
  await db.workspaceMember.create({
    data: { id: adminId, workspaceId, role: 'ADMIN' },
  });
  const owner = { kind: 'DEFAULT' as const, key: '*', memberId: actorId };
  expect(await setWorkspaceMergeOwner(db, workspaceId, actorId, owner)).toBe(
    false,
  );
  expect(
    await setWorkspaceMergeOwner(db, workspaceId, adminId, {
      ...owner,
      memberId: randomUUID(),
    }),
  ).toBe(false);
  expect(await setWorkspaceMergeOwner(db, workspaceId, adminId, owner)).toBe(
    true,
  );
  expect(
    await setWorkspaceRepositoryName(db, workspaceId, actorId, {
      repositoryId,
      repository,
    }),
  ).toBe(false);
  expect(
    await setWorkspaceRepositoryName(db, workspaceId, adminId, {
      repositoryId: '222',
      repository: 'example/other',
    }),
  ).toBe(false);
  expect(
    await setWorkspaceRepositoryName(db, workspaceId, adminId, {
      repositoryId,
      repository,
    }),
  ).toBe(true);
});

import { expect, mock, test } from 'bun:test';
import { PrismaClient } from '../../src/generated/prisma/client';
import {
  findFeedbackRun,
  nextLarkFeedbackWindow,
  readAuthorizedFeedbackBase,
} from '../../src/lark-feedback';
import {
  claimNextLarkMessage,
  createOrGetLarkMessage,
  feedbackDigestContext,
  finishLarkProcessing,
  LarkMessageAdmissionRejected,
  markStaleLarkDeliveriesUnknown,
  markStaleLarkMessagesUnknown,
  recordLarkFeedback,
} from '../../src/lark-message';
import {
  advanceLarkChatSupplements,
  openLarkChatSupplements,
} from '../../src/lark-task-supplement';
import { createLarkTokenCipher } from '../../src/lark-token-cipher';

const feedback = {
  authorized: {
    source: 'feishu',
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    memberRole: 'MEMBER',
    conversationKey: 'feishu:app:tenant:group:root',
    anchor: 'message',
    instruction: '合成反馈正文',
    sourceEventId: 'app:tenant:root',
    receivedAt: '2026-11-07T00:00:00.000Z',
  },
  anchor: {
    appId: 'app',
    tenantKey: 'tenant',
    chatId: 'group',
    messageId: 'root',
  },
  senderOpenId: 'sender',
  chatType: 'group',
  messageType: 'text',
  feedbackContentDigest: 'a'.repeat(64),
  cipher: createLarkTokenCipher(Buffer.alloc(32, 31).toString('base64')),
  canAccept: () => true,
} satisfies Parameters<typeof recordLarkFeedback>[1];
const first = new Date(feedback.authorized.receivedAt);
const windowPolicy = {
  windowStartedAt: first,
  windowCount: 4,
  windowSeconds: 600,
  maxInvestigations: 5,
};

function feedbackDatabase(stubs: object) {
  const client = new PrismaClient({
    adapter: {
      provider: 'postgres',
      adapterName: 'offline',
      async connect() {
        throw new Error('No database access');
      },
    },
  });
  return new Proxy(client, {
    get(_, key) {
      if (key === '$transaction')
        return (operation: (tx: object) => Promise<unknown>) =>
          operation(stubs);
      return Reflect.get(stubs, key);
    },
  });
}

const runScope = {
  workspaceId: feedback.authorized.workspaceId,
  appId: 'app',
  tenantKey: 'tenant',
  allowedGroupChatIds: ['group'],
  repository: 'example/synthetic',
  repositoryId: '42',
};
const runSource = { id: 'message', invocationId: 'feedback-invocation' };
const runOwner = {
  actorId: feedback.authorized.actorId,
  senderOpenId: feedback.senderOpenId,
  invocationId: runSource.invocationId,
  chatId: 'group',
};

const chatScope = {
  ...runScope,
  ...runOwner,
  conversationKey: feedback.authorized.conversationKey,
  chatType: 'group' as const,
};

test('只有本次领取者能取件，关闭接收前查空且不再次投递已领取的补充', async () => {
  const target = { id: 'question', ingressSequence: 1n };
  const lock = mock(
    async (
      _sql: TemplateStringsArray,
      ..._values: unknown[]
    ): Promise<object[]> => [target],
  );
  const update = mock(async (_query: object) => ({}));
  const transition = mock(async (_query: object) => [
    { id: 'supplement', supplementTargetId: target.id },
  ]);
  const audit = mock(async (_query: object) => ({}));
  const db = feedbackDatabase({
    $queryRaw: lock,
    larkMessage: { update, updateManyAndReturn: transition },
    auditEvent: { createMany: audit },
  });
  await openLarkChatSupplements(db, chatScope);
  expect(update.mock.calls[0]?.[0]).toMatchObject({
    data: { acceptingSupplements: true },
  });
  lock
    .mockResolvedValueOnce([target])
    .mockResolvedValueOnce([{ id: 'supplement', instruction: '合成补充' }]);
  const batch = await advanceLarkChatSupplements(db, chatScope, {
    canContinue: true,
  });
  expect(batch).toEqual([{ id: 'supplement', instruction: '合成补充' }]);
  expect(lock.mock.calls[2]?.[0].join(' ')).toContain(
    'ORDER BY m."ingressSequence"',
  );
  expect(transition.mock.calls[0]?.[0]).toMatchObject({
    where: {
      supplementTargetId: { in: [target.id] },
      supplementState: 'PENDING',
    },
    data: { supplementState: 'PROCESSING' },
  });
  lock.mockResolvedValueOnce([target]).mockResolvedValueOnce([]);
  expect(
    await advanceLarkChatSupplements(db, chatScope, {
      consumed: ['supplement'],
      canContinue: true,
    }),
  ).toEqual([]);
  expect(transition.mock.calls[1]?.[0]).toMatchObject({
    where: { id: { in: ['supplement'] }, supplementState: 'PROCESSING' },
    data: { supplementState: 'CONSUMED' },
  });
  expect(update.mock.calls[1]?.[0]).toMatchObject({
    data: { acceptingSupplements: false },
  });
  expect(JSON.stringify(audit.mock.calls)).not.toContain('合成补充');
  lock.mockResolvedValueOnce([]);
  await expect(
    advanceLarkChatSupplements(db, chatScope, { canContinue: true }),
  ).rejects.toThrow('LARK_SUPPLEMENT_TARGET_UNAVAILABLE');
  await expect(
    openLarkChatSupplements(db, { ...chatScope, allowedGroupChatIds: [] }),
  ).rejects.toThrow('LARK_SUPPLEMENT_TARGET_UNAVAILABLE');
  expect(transition).toHaveBeenCalledTimes(2);
});

test('正常结束与失联回收都将未读补充标为未纳入，未确认补充标为未知，均只提示一次', async () => {
  for (const stale of [true, false]) {
    const update = mock(async (_query: object) => [
      { id: 'original', kind: 'CHAT' },
    ]);
    const db = feedbackDatabase({
      larkMessage: { updateManyAndReturn: update },
      auditEvent: { createMany: mock() },
    });
    if (stale)
      await markStaleLarkMessagesUnknown(db, {
        ...runScope,
        before: first,
        kind: 'CHAT',
      });
    else
      await finishLarkProcessing(db, {
        workspaceId: runScope.workspaceId,
        id: 'original',
        state: 'COMPLETED',
      });
    expect(update.mock.calls[0]?.[0]).toMatchObject({
      where: { processingState: 'CLAIMED' },
      data: {
        acceptingSupplements: null,
        processingState: stale ? 'UNKNOWN' : 'COMPLETED',
      },
    });
    for (const [index, from, to] of [
      [1, 'PENDING', 'NOT_INCLUDED'],
      [2, 'PROCESSING', 'UNKNOWN'],
    ] as const)
      expect(update.mock.calls[index]?.[0]).toMatchObject({
        where: {
          kind: 'SUPPLEMENT',
          supplementTargetId: { in: ['original'] },
          supplementState: from,
        },
        data: { supplementState: to, finalReply: 'PENDING' },
      });
    expect(update).toHaveBeenCalledTimes(3);
  }
});

test('反馈记录读取先提交授权审计，只保留阶段和操作，跨网换人或撤权后拒绝使用结果', async () => {
  for (const phase of ['investigate', 'deliver'] as const) {
    const order: string[] = [];
    let owner: typeof runOwner | null = runOwner;
    const audit = mock(async (_event: object) => {
      order.push('audit');
    });
    const db = feedbackDatabase({
      $queryRaw: async () => {
        order.push('owner');
        return owner ? [owner] : [];
      },
      auditEvent: { create: audit },
    });
    const read = async () => {
      order.push('read');
      return '合成内容';
    };
    const authorized = () =>
      readAuthorizedFeedbackBase(
        db,
        runScope,
        runSource,
        phase,
        'get_record',
        read,
      );
    expect(await authorized()).toBe('合成内容');
    expect(order).toEqual(['owner', 'audit', 'read', 'owner']);
    expect(audit.mock.calls).toEqual([
      [
        {
          data: {
            workspaceId: runScope.workspaceId,
            actorId: runOwner.actorId,
            action: 'lark.feedback_base_authorized',
            metadata: {
              invocationId: runSource.invocationId,
              phase,
              operation: 'get_record',
            },
          },
        },
      ],
    ]);
    for (const changed of [
      null,
      { ...runOwner, senderOpenId: 'other' },
      { ...runOwner, actorId: 'other' },
    ]) {
      owner = runOwner;
      expect(
        await readAuthorizedFeedbackBase(
          db,
          runScope,
          runSource,
          phase,
          'get_record',
          async () => {
            owner = changed;
            return '合成内容';
          },
        ),
      ).toBeNull();
    }
  }
});

test('来源、群或领取资格不匹配以及审计失败时均不请求飞书', async () => {
  let owner: typeof runOwner | null = null;
  const audit = mock(async () => {
    throw new Error('audit unavailable');
  });
  const read = mock(async () => '合成数据');
  const db = feedbackDatabase({
    $queryRaw: async () => (owner ? [owner] : []),
    auditEvent: { create: audit },
  });
  const resolve = () =>
    readAuthorizedFeedbackBase(
      db,
      runScope,
      runSource,
      'investigate',
      'resolve_share',
      read,
    );
  expect(await resolve()).toBeNull();
  owner = { ...runOwner, invocationId: 'other' };
  expect(await resolve()).toBeNull();
  owner = { ...runOwner, chatId: 'other' };
  expect(await resolve()).toBeNull();
  expect(audit).not.toHaveBeenCalled();
  owner = runOwner;
  await expect(resolve()).rejects.toThrow('audit unavailable');
  expect(read).not.toHaveBeenCalled();
});

const runIdentity = {
  workspaceId: runScope.workspaceId,
  actorId: runOwner.actorId,
  githubUserId: '17',
  githubLogin: 'example',
  id: 'binding',
  version: 3,
};
const bound = {
  id: 'execution',
  externalRunId: 71n,
  externalRunAttempt: 2,
  status: 'COMPLETED',
};

function feedbackRuns({
  execution,
  review,
}: {
  execution?: object;
  review?: object;
}) {
  let version = runIdentity.version;
  const lookup = mock(async () => execution ?? null);
  const reviewLookup = mock(async () => review ?? null);
  const audit = mock();
  const db = feedbackDatabase({
    $queryRaw: async (query: TemplateStringsArray) =>
      query.join('').includes('FROM "GitHubIdentityBinding"')
        ? [{ ...runIdentity, version }]
        : [runOwner],
    execution: { findFirst: lookup },
    prReviewExecution: { findFirst: reviewLookup },
    auditEvent: { create: audit },
  });
  return {
    db,
    lookup,
    reviewLookup,
    audit,
    rebind: () => {
      version++;
    },
  };
}

test('只在原成员、原仓库和来源范围内定位运行，独立评审只选状态，审计不带运行和成员详情', async () => {
  const { db, lookup, reviewLookup, audit } = feedbackRuns({
    review: { ...bound, publicationStatus: 'STALE' },
  });
  const result = await findFeedbackRun(
    db,
    runScope,
    runSource,
    { runId: 71 },
    'investigate',
    async () => true,
  );
  expect(result?.reference).toEqual({
    kind: 'review',
    executionId: bound.id,
    repositoryId: '42',
    runId: 71,
    runAttempt: 2,
    bindingId: 'binding',
    bindingVersion: 3,
  });
  expect(lookup).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        externalRunId: 71n,
        attempt: expect.objectContaining({
          job: expect.objectContaining({
            invocation: expect.objectContaining({
              workspaceId: runScope.workspaceId,
              actorId: runOwner.actorId,
              repositoryId: '42',
              githubAutomationRequest: { is: null },
              OR: expect.arrayContaining([
                { source: 'GITHUB', githubCommentAuthorId: '17' },
                expect.objectContaining({
                  source: 'FEISHU',
                  larkMessage: {
                    is: {
                      appId: 'app',
                      tenantKey: 'tenant',
                      senderOpenId: runOwner.senderOpenId,
                    },
                  },
                }),
              ]),
            }),
          }),
        }),
      }),
    }),
  );
  expect(reviewLookup).toHaveBeenCalledWith({
    where: expect.objectContaining({
      externalRunId: 71n,
      workspaceId: runScope.workspaceId,
      actorId: runOwner.actorId,
      providerActorId: '17',
      providerRepositoryId: '42',
      repositoryFullName: runScope.repository,
    }),
    select: {
      id: true,
      externalRunId: true,
      externalRunAttempt: true,
      status: true,
      publicationStatus: true,
    },
  });
  expect(audit).toHaveBeenCalledWith({
    data: {
      workspaceId: runScope.workspaceId,
      actorId: runOwner.actorId,
      action: 'lark.feedback_run_authorized',
      metadata: {
        invocationId: runSource.invocationId,
        phase: 'investigate',
        kind: 'review',
      },
    },
  });
});

test('不接受错轮、无绑定、跨表冲突或身份切换，授权失败不会再查询运行', async () => {
  for (const records of [
    {},
    { execution: bound, review: bound },
    { review: { ...bound, externalRunAttempt: null } },
    { execution: { ...bound, externalRunAttempt: 3 } },
    { execution: { ...bound, externalRunId: 72n } },
  ]) {
    const { db, audit } = feedbackRuns(records);
    expect(
      await findFeedbackRun(
        db,
        runScope,
        runSource,
        { runId: 71, runAttempt: 2 },
        'deliver',
        async () => true,
      ),
    ).toBeNull();
    expect(audit).not.toHaveBeenCalled();
  }
  const { db, rebind, lookup, reviewLookup, audit } = feedbackRuns({
    review: bound,
  });
  for (const verify of [
    async () => false,
    async () => {
      rebind();
      return true;
    },
  ])
    expect(
      await findFeedbackRun(
        db,
        runScope,
        runSource,
        { runId: 71 },
        'deliver',
        verify,
      ),
    ).toBeNull();
  const verify = mock(async () => true);
  expect(
    await findFeedbackRun(
      db,
      runScope,
      { ...runSource, invocationId: 'other' },
      { runId: 71 },
      'investigate',
      verify,
    ),
  ).toBeNull();
  expect(verify).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  expect(reviewLookup).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
});

test('固定窗口从首次受理开始，第五条通过，第六条受限，恰好到期时重新计数', () => {
  const end = new Date(first.getTime() + 600_000);
  const full = { ...windowPolicy, windowCount: 5 };
  expect(
    nextLarkFeedbackWindow(
      { ...windowPolicy, windowStartedAt: null, windowCount: 0 },
      first,
    ),
  ).toEqual({ windowStartedAt: first, windowCount: 1 });
  expect(
    nextLarkFeedbackWindow(windowPolicy, new Date(first.getTime() + 1)),
  ).toEqual({ windowStartedAt: first, windowCount: 5 });
  expect(nextLarkFeedbackWindow(full, new Date(end.getTime() - 1))).toBeNull();
  expect(nextLarkFeedbackWindow(full, end)).toEqual({
    windowStartedAt: end,
    windowCount: 1,
  });
});

test('仅受理调查时保存绑定原消息的加密摘要，正文和明文摘要不进入持久化记录', async () => {
  for (const windowCount of [4, 5]) {
    const create = mock(
      async (_input: {
        data: {
          larkMessage: {
            create: { feedbackContentDigestEncrypted: string | null };
          };
        };
      }) => ({ id: 'invocation' }),
    );
    const update = mock(async () => undefined);
    const audit = mock(async () => undefined);
    const db = feedbackDatabase({
      $queryRaw: async () => [{ ...windowPolicy, windowCount, now: first }],
      larkFeedbackChat: { update },
      invocation: { create },
      auditEvent: { create: audit },
    });
    await recordLarkFeedback(db, feedback);
    const limited = windowCount === 5;
    expect(update).toHaveBeenCalledTimes(limited ? 0 : 1);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          instruction: 'Feishu feedback',
          larkMessage: {
            create: expect.objectContaining({
              kind: 'FEEDBACK',
              contextSource: 'FEEDBACK',
              processingState: limited ? 'RECORDED' : 'QUEUED',
              acknowledgement: limited ? 'SKIPPED' : 'PENDING',
              finalReply: limited ? 'SKIPPED' : 'PENDING',
              notifications: {
                create: {
                  workspaceId: 'workspace-1',
                  kind: limited ? 'FEEDBACK_LIMIT' : 'FEEDBACK_CARD',
                  version: '1',
                },
              },
            }),
          },
        }),
      }),
    );
    const encrypted =
      create.mock.calls[0]?.[0].data.larkMessage.create
        .feedbackContentDigestEncrypted;
    if (limited) expect(encrypted).toBeNull();
    else {
      if (!encrypted) throw new Error('Missing encrypted digest');
      const { workspaceId, actorId } = feedback.authorized;
      expect(
        feedback.cipher.decrypt(
          encrypted,
          feedbackDigestContext(workspaceId, actorId, feedback.anchor),
        ),
      ).toBe(feedback.feedbackContentDigest);
      expect(() =>
        feedback.cipher.decrypt(
          encrypted,
          feedbackDigestContext(workspaceId, actorId, {
            ...feedback.anchor,
            messageId: 'other',
          }),
        ),
      ).toThrow();
      expect(JSON.stringify(audit.mock.calls)).not.toContain(encrypted);
    }
    const writes = JSON.stringify([create.mock.calls, audit.mock.calls]);
    expect(writes).not.toContain(feedback.authorized.instruction);
    expect(writes).not.toContain(feedback.feedbackContentDigest);
  }
});

test('旧反馈重投只核对原身份，既不补跑也不接受跨话题或跨发送人的碰撞', async () => {
  const prior = {
    ...feedback.anchor,
    invocation: feedback.authorized,
    senderOpenId: feedback.senderOpenId,
    chatType: 'GROUP',
    kind: 'FEEDBACK',
    processingState: 'RECORDED',
    feedbackContentDigestEncrypted: null,
  };
  const audit = mock(async () => undefined);
  const findUnique = mock(async () => prior);
  const db = feedbackDatabase({
    $queryRaw: async () => [{ ...windowPolicy, now: first }],
    larkFeedbackChat: { update: mock() },
    invocation: {
      async create() {
        throw { code: 'P2002' };
      },
    },
    larkMessage: { findUnique },
    auditEvent: { create: audit },
  });
  await recordLarkFeedback(db, feedback);
  await recordLarkFeedback(db, {
    ...feedback,
    feedbackContentDigest: 'b'.repeat(64),
  });
  expect(findUnique).toHaveBeenCalledTimes(2);
  expect(prior.feedbackContentDigestEncrypted).toBeNull();
  await expect(
    recordLarkFeedback(db, { ...feedback, senderOpenId: 'other' }),
  ).rejects.toThrow(LarkMessageAdmissionRejected);
  await expect(
    recordLarkFeedback(db, {
      ...feedback,
      authorized: { ...feedback.authorized, conversationKey: 'other' },
    }),
  ).rejects.toThrow(LarkMessageAdmissionRejected);
  expect(audit).not.toHaveBeenCalled();
});

test('领取调查只透传已保存的密文，历史空值不补写', async () => {
  const { workspaceId, actorId } = feedback.authorized;
  const encrypted = feedback.cipher.encrypt(
    feedback.feedbackContentDigest,
    feedbackDigestContext(workspaceId, actorId, feedback.anchor),
  );
  for (const feedbackContentDigestEncrypted of [encrypted, null]) {
    const db = feedbackDatabase({
      $queryRaw: async () => [{ id: 'candidate' }],
      larkMessage: {
        findUnique: async () => ({
          ...feedback.anchor,
          id: 'candidate',
          invocationId: 'request',
          chatType: 'GROUP',
          senderOpenId: feedback.senderOpenId,
          processingState: 'QUEUED',
          kind: 'FEEDBACK',
          contextSource: 'FEEDBACK',
          feedbackContentDigestEncrypted,
          invocation: {
            ...feedback.authorized,
            instruction: 'Feishu feedback',
            receivedAt: first,
          },
        }),
        updateMany: async () => ({ count: 1 }),
      },
      workspaceMember: { findFirst: async () => ({ id: actorId }) },
    });
    expect(
      await claimNextLarkMessage(db, {
        ...feedback.anchor,
        workspaceId,
        feedbackEnabled: true,
      }),
    ).toMatchObject({
      kind: 'FEEDBACK',
      feedbackContentDigestEncrypted,
    });
  }
});

test('普通消费者和历史仅登记的反馈均不得领取调查', async () => {
  const scope = {
    ...feedback.anchor,
    workspaceId: feedback.authorized.workspaceId,
  };
  for (const feedbackEnabled of [false, true]) {
    const updateMany = mock();
    const db = feedbackDatabase({
      $queryRaw: async () => [{ id: 'candidate' }],
      larkMessage: {
        findUnique: async () => ({
          ...scope,
          kind: 'FEEDBACK',
          contextSource: 'FEEDBACK',
          invocation: feedback.authorized,
          processingState: feedbackEnabled ? 'RECORDED' : 'QUEUED',
        }),
        updateMany,
      },
    });
    expect(
      await claimNextLarkMessage(db, { ...scope, feedbackEnabled }),
    ).toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
  }
});

test('persists an automation-group conversation outside the legacy CHAT PR path', async () => {
  const create = mock(async () => ({
    id: 'invocation-1',
    larkMessage: { id: 'message-1' },
  }));
  const prisma = { invocation: { create } } as never;

  await createOrGetLarkMessage(prisma, {
    authorized: {
      source: 'feishu',
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      memberRole: 'MEMBER',
      conversationKey: 'feishu:cli_test_app:tenant_test:chat-1:root',
      anchor: 'message',
      instruction: '你在执行吗',
      sourceEventId: 'cli_test_app:tenant_test:om_message',
      receivedAt: '2026-11-07T00:00:00.000Z',
    },
    anchor: {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      chatId: 'chat-1',
      messageId: 'om_message',
    },
    senderOpenId: 'ou-user',
    chatType: 'group',
    githubAutomationGroup: true,
  });

  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        larkMessage: {
          create: expect.objectContaining({ kind: 'CONVERSATION' }),
        },
      }),
    }),
  );
});

test('returns the existing invocation for a repeated Lark event', async () => {
  const invocation = {
    create: mock(async () => {
      throw { code: 'P2002' };
    }),
  };
  const larkMessage = {
    findUnique: mock(async () => ({
      chatId: 'chat-1',
      senderOpenId: 'ou-user',
      chatType: 'P2P',
      kind: 'CHAT',
      id: 'message-1',
      invocationId: 'invocation-1',
      invocation: {
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        sourceEventId: 'cli_test_app:tenant_test:om_message',
        conversationKey: 'feishu:cli_test_app:tenant_test:chat-1:direct',
      },
    })),
  };
  const prisma = { invocation, larkMessage } as never;

  await expect(
    createOrGetLarkMessage(prisma, {
      authorized: {
        source: 'feishu',
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        memberRole: 'MEMBER',
        conversationKey: 'feishu:cli_test_app:tenant_test:chat-1:direct',
        anchor: 'message',
        instruction: 'test instruction',
        sourceEventId: 'cli_test_app:tenant_test:om_message',
        receivedAt: '2026-11-07T00:00:00.000Z',
      },
      anchor: {
        appId: 'cli_test_app',
        tenantKey: 'tenant_test',
        chatId: 'chat-1',
        messageId: 'om_message',
      },
      senderOpenId: 'ou-user',
      chatType: 'p2p',
    }),
  ).resolves.toEqual({
    invocationId: 'invocation-1',
    larkMessageId: 'message-1',
    kind: 'CHAT',
    jobId: undefined,
    created: false,
  });
  expect(invocation.create).toHaveBeenCalledTimes(1);
  expect(larkMessage.findUnique).toHaveBeenCalledTimes(1);
});

test('audits each delivery that is transitioned to unknown', async () => {
  const auditEvent = { create: mock(async () => undefined) };
  const larkMessage = {
    findMany: mock(async (query: { where: { acknowledgement?: string } }) =>
      query.where.acknowledgement === 'CLAIMED'
        ? [
            {
              id: 'message-acknowledgement',
              invocationId: 'invocation-acknowledgement',
            },
          ]
        : [
            {
              id: 'message-final-reply',
              invocationId: 'invocation-final-reply',
            },
          ],
    ),
    updateMany: mock(async () => ({ count: 1 })),
  };
  const prisma = {
    $transaction: mock(
      async (operation: (transaction: unknown) => Promise<void>) =>
        operation({ larkMessage, auditEvent }),
    ),
  } as never;

  await markStaleLarkDeliveriesUnknown(prisma, {
    appId: 'cli_test_app',
    tenantKey: 'tenant_test',
    workspaceId: 'workspace-1',
    before: new Date('2026-11-07T00:00:00.000Z'),
  });

  expect(auditEvent.create).toHaveBeenCalledWith({
    data: {
      workspaceId: 'workspace-1',
      actorId: null,
      action: 'lark.delivery_acknowledgement_unknown',
      metadata: { invocationId: 'invocation-acknowledgement' },
    },
  });
  expect(auditEvent.create).toHaveBeenCalledWith({
    data: {
      workspaceId: 'workspace-1',
      actorId: null,
      action: 'lark.delivery_final_reply_unknown',
      metadata: { invocationId: 'invocation-final-reply' },
    },
  });
});

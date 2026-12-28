import { expect, mock, test } from 'bun:test';
import { attachmentPolicySchema } from '@deepauto/contracts';
import {
  createLarkTokenCipher,
  feedbackDigestContext,
  PrismaClient,
} from '@deepauto/db';
import { parseLarkFeedbackMessage, parseLarkSdkMessage } from '@deepauto/lark';
import type { LarkChatConfiguration } from '../../src/lark-chat-agent';
import {
  deliverNextFeedbackNotice,
  type LarkChatRuntimeDependencies,
  larkChatFailureCategory,
  startLarkChatRuntime,
} from '../../src/lark-chat-runtime';
import {
  type FeedbackConfiguration,
  feedbackConclusion,
  feedbackFailure,
  feedbackReportCard,
  investigateFeedback,
  publishableFeedback,
  storedFeedbackCard,
} from '../../src/lark-feedback-investigation';
import { selectLarkReaction } from '../../src/lark-reaction';

const anchor = {
  appId: 'cli_test_app',
  tenantKey: 'tenant_test',
  chatId: 'chat-1',
  messageId: 'om_message',
};
const claimLarkDelivery = mock(async () => anchor);
const finishLarkDelivery = mock(async () => undefined);

const dependencies: LarkChatRuntimeDependencies = {
  createFeishuClient: mock(),
  claimRepositoryAnalysisReceipt: mock(async () => null),
  finishRepositoryAnalysisReceipt: mock(),
  claimLarkDelivery,
  claimNextLarkMessage: mock(async () => null),
  finishLarkDelivery,
  finishLarkProcessing: mock(),
  markStaleLarkDeliveriesUnknown: mock(),
  markStaleLarkMessagesUnknown: mock(),
  runLarkChatAgent: mock(),
};

const configuration: LarkChatConfiguration & { repository: string } = {
  appId: 'cli_test_app',
  appSecret: 'test-secret',
  tenantKey: 'tenant_test',
  workspaceId: 'workspace-1',
  repositoryId: 'repository-1',
  repository: 'owner/repository',
  redirectUri: 'https://example.test/callback',
  cipher: {} as LarkChatConfiguration['cipher'],
  responsesUrl: 'https://model.example.test/v1/responses',
  apiKey: 'test-api-key',
  model: 'test-model',
  botResourceTokens: [],
};

const feedbackScope = {
  workspaceId: configuration.workspaceId,
  appId: anchor.appId,
  tenantKey: anchor.tenantKey,
  allowedGroupChatIds: [anchor.chatId],
};

function feedbackStore(stubs: object) {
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
function feedbackClient() {
  return {
    react: mock(async () => undefined),
    replyStatusCard: mock(async () => 'card-1'),
    updateStatusCard: mock(async () => undefined),
    reply: mock(async () => 'reply-1'),
    replyCard: mock(async () => 'other-card'),
    start: mock(async () => undefined),
    close: mock(),
  };
}

function noticeStore(phase: 'start' | 'limit' | 'source', authorized = true) {
  let state = 'PENDING';
  const row = {
    id: 'notice-1',
    kind: phase === 'limit' ? 'FEEDBACK_LIMIT' : 'FEEDBACK_CARD',
    version: phase === 'source' ? '2' : '1',
    message: {
      ...anchor,
      id: 'message-1',
      invocationId: 'invocation-1',
      processingState:
        phase === 'start'
          ? 'QUEUED'
          : phase === 'limit'
            ? 'RECORDED'
            : 'WAITING_ANALYSIS',
      notifications:
        phase === 'source' ? [{ providerMessageId: 'card-1' }] : [],
    },
  };
  const change = mock(
    async ({
      where,
      data,
    }: {
      where: { state: string };
      data: { state: string };
    }) => {
      if (where.state !== state) return { count: 0 };
      state = data.state;
      return { count: 1 };
    },
  );
  const prisma = feedbackStore({
    $queryRaw: async () => (authorized ? [{ chatId: anchor.chatId }] : []),
    larkNotification: {
      findFirst: async () => (state === 'PENDING' ? { ...row, state } : null),
      updateMany: change,
    },
    larkMessage: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => anchor,
    },
    auditEvent: { create: mock() },
  });
  return { prisma, change, state: () => state };
}

test('反馈首卡只投一次，源码核查只更新原卡片', async () => {
  const client = feedbackClient();
  const start = noticeStore('start');
  await Promise.all(
    [1, 2].map(() =>
      deliverNextFeedbackNotice(start.prisma, feedbackScope, client),
    ),
  );
  expect(client.react).toHaveBeenCalledWith(anchor, 'OnIt');
  expect(client.replyStatusCard).toHaveBeenCalledTimes(1);
  expect(start.change).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        state: 'SENT',
        providerMessageId: 'card-1',
      }),
    }),
  );
  await deliverNextFeedbackNotice(
    noticeStore('source').prisma,
    feedbackScope,
    client,
  );
  expect(client.updateStatusCard).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: 'card-1' }),
    expect.objectContaining({ title: '正在核查代码' }),
  );
  expect(client.replyStatusCard).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled();
});

test('限频只提示一次，失去成员身份时不向群内发送消息', async () => {
  const limited = noticeStore('limit');
  const client = feedbackClient();
  await deliverNextFeedbackNotice(limited.prisma, feedbackScope, client);
  await deliverNextFeedbackNotice(limited.prisma, feedbackScope, client);
  const denied = noticeStore('start', false);
  await deliverNextFeedbackNotice(denied.prisma, feedbackScope, client);
  expect(denied.state()).toBe('SKIPPED');
  expect(client.reply).toHaveBeenCalledTimes(1);
  expect(client.react).not.toHaveBeenCalled();
  expect(client.replyStatusCard).not.toHaveBeenCalled();
});

test('首卡发送结果不明时保留未知状态，不再补发', async () => {
  const start = noticeStore('start');
  const client = feedbackClient();
  client.replyStatusCard.mockRejectedValue(new Error('transport interrupted'));
  await expect(
    deliverNextFeedbackNotice(start.prisma, feedbackScope, client),
  ).rejects.toThrow('transport interrupted');
  await deliverNextFeedbackNotice(start.prisma, feedbackScope, client);
  expect(start.state()).toBe('UNKNOWN');
  expect(client.replyStatusCard).toHaveBeenCalledTimes(1);
});

test('反馈结论区分补充材料与权限受限，拒绝群内展示路径、标识和提及', () => {
  const result = {
    decision: 'NEED_MORE_INFO' as const,
    summary: '列表刷新异常',
    conclusion: '现有信息不足',
    basis: '缺少复现步骤',
    suggestion: '保存后是否出现提示？',
  };
  expect(feedbackConclusion(result, false).title).toBe('需要补充信息');
  expect(
    feedbackConclusion({ ...result, decision: 'REPOSITORY_ANALYSIS' }, true)
      .text,
  ).toContain('仅基于本条反馈');
  for (const basis of [
    'src/private/data.ts',
    '<at id=all>',
    'ou_synthetic',
    '00000000-0000-0000-0000-000000000001',
  ]) {
    expect(publishableFeedback(basis)).toBe(false);
    expect(feedbackConclusion({ ...result, basis }, false)).toEqual(
      feedbackFailure,
    );
  }
});

test('反馈原消息无法核对时终止处理，已有终态只更新首卡，不进入普通聊天', async () => {
  const client = feedbackClient();
  const getFeedback = mock(async () => null);
  const runLarkChatAgent = mock();
  const finishLarkProcessing = mock();
  const finishLarkDelivery = mock();
  const cipher = {
    encrypt: (value: string) => value,
    decrypt: (value: string) => value,
  };
  const final = {
    title: '调查完成',
    status: 'success',
    text: '保存后需要手动刷新。',
  };
  const prisma = feedbackStore({
    $queryRaw: async () => [{ chatId: anchor.chatId }],
    larkNotification: { findFirst: async () => null },
    larkMessage: {
      updateMany: async () => ({ count: 0 }),
      findMany: async ({ where }: { where: { contextSource: unknown } }) =>
        where.contextSource === 'FEEDBACK'
          ? [
              {
                id: 'previous',
                invocationId: 'previous-request',
                kind: 'FEEDBACK',
                processingState: 'COMPLETED',
                finalText: JSON.stringify(final),
                notifications: [{ providerMessageId: 'card-1' }],
              },
            ]
          : [],
    },
  });
  const runtime = startLarkChatRuntime(
    prisma,
    {
      ...configuration,
      cipher,
      feedback: {
        ...configuration,
        ...feedbackScope,
        cipher,
        enabled: false,
        policy: attachmentPolicySchema.parse({ storageRoot: 'unused' }),
        permissions: { read: mock() },
        runs: { forExecution: mock(), review: mock(), jobs: mock() },
        base: { resolveShare: mock(), getRecord: mock() },
        reader: { getFeedback, prepare: mock(), modelInput: mock() },
      },
    },
    client,
    {
      ...dependencies,
      claimNextLarkMessage: async () => ({
        id: 'new',
        invocationId: 'new-request',
        workspaceId: configuration.workspaceId,
        senderOpenId: 'sender',
        actorId: 'member',
        kind: 'FEEDBACK',
        feedbackContentDigestEncrypted: null,
        receivedAt: new Date(1),
        conversationKey: 'thread',
        chatType: 'group',
        instruction: 'Feishu feedback',
        conversationProtocol: false,
        legacyPullRequestAllowed: false,
        anchor,
      }),
      claimLarkDelivery: async () => anchor,
      runLarkChatAgent,
      finishLarkProcessing,
      finishLarkDelivery,
    },
  );
  await runtime.close();
  expect(getFeedback).toHaveBeenCalledTimes(1);
  expect(runLarkChatAgent).not.toHaveBeenCalled();
  expect(finishLarkProcessing).toHaveBeenCalledWith(
    prisma,
    expect.objectContaining({ id: 'new', state: 'FAILED' }),
  );
  expect(client.updateStatusCard).toHaveBeenCalledWith(
    { ...anchor, messageId: 'card-1' },
    final,
  );
  expect(finishLarkDelivery).toHaveBeenCalledWith(
    prisma,
    expect.objectContaining({
      invocationId: 'previous-request',
      sent: true,
      replyMessageId: 'card-1',
    }),
  );
  expect(client.reply).not.toHaveBeenCalled();
  expect(client.replyStatusCard).not.toHaveBeenCalled();
});

function feedbackRunFixture() {
  const source = {
    id: 'feedback',
    invocationId: 'request',
    actorId: 'member',
    workspaceId: configuration.workspaceId,
    senderOpenId: 'sender',
    anchor,
    receivedAt: new Date(1),
    kind: 'FEEDBACK',
    feedbackContentDigestEncrypted: null,
    chatType: 'group',
    instruction: 'Feishu feedback',
    conversationProtocol: false,
    legacyPullRequestAllowed: false,
    conversationKey: 'thread',
  } as const;
  const identity = {
    workspaceId: source.workspaceId,
    actorId: source.actorId,
    githubUserId: '17',
    githubLogin: 'example',
    id: 'internal-binding',
    version: 1,
  };
  const run = 'https://github.com/owner/repository/actions/runs/7123456';
  let text = run;
  let permitted = true;
  let state: 'running' | 'completed' | 'failed' = 'running';
  const review = mock(async () => state);
  const jobs = mock(async () => [
    {
      run_id: 7123456,
      run_attempt: 2,
      id: 3,
      name: 'review',
      status: 'completed' as const,
      conclusion: 'failure',
      steps: [
        {
          number: 1,
          name: 'Private details',
          status: 'completed' as const,
          conclusion: 'failure',
        },
      ],
    },
  ]);
  let execution: object | null = null;
  const db = feedbackStore({
    $queryRaw: async (query: TemplateStringsArray) =>
      query.join('').includes('FROM "GitHubIdentityBinding"')
        ? [{ ...identity }]
        : [{ ...source, chatId: anchor.chatId }],
    execution: { findFirst: async () => execution },
    prReviewExecution: {
      findFirst: async () =>
        execution
          ? null
          : {
              id: 'internal-execution',
              externalRunId: 7123456n,
              externalRunAttempt: 2,
              status: 'COMPLETED',
              publicationStatus: 'FAILED',
            },
    },
    auditEvent: { create: mock() },
  });
  const config: FeedbackConfiguration = {
    ...configuration,
    ...feedbackScope,
    enabled: false,
    policy: attachmentPolicySchema.parse({ storageRoot: 'unused' }),
    reader: {
      getFeedback: async () => ({ text, attachments: [] }),
      prepare: mock(),
      modelInput: mock(),
    },
    permissions: { read: async () => (permitted ? 'write' : null) },
    base: { resolveShare: mock(), getRecord: mock() },
    runs: { forExecution: mock(), review, jobs },
  };
  const investigate = () => investigateFeedback(db, config, source);
  return {
    investigate,
    db,
    source,
    config,
    review,
    jobs,
    run,
    identity,
    setText: (value: string) => {
      text = value;
    },
    setPermission: (value: boolean) => {
      permitted = value;
    },
    setState: (value: 'running' | 'completed' | 'failed') => {
      state = value;
    },
    setExecution: (value: object) => {
      execution = value;
    },
  };
}

const baseTarget = {
  appToken: 'base12345',
  tableId: 'tbl123456',
  recordId: 'rec123456',
};
const baseUrl =
  'https://workspace.feishu.cn/base/base12345?table=tbl123456&record=rec123456';
const shareUrl = 'https://workspace.feishu.cn/record/share12345';

test('同一记录分享链接和直接链接只查一次，交付前校验原记录、步骤及运行权限', async () => {
  const {
    db,
    config,
    source,
    investigate,
    review,
    jobs,
    run,
    setText,
    setPermission,
  } = feedbackRunFixture();
  const resolveShare = mock(async (_token: string) => baseTarget);
  let actionsLink = `${run}/job/3#step:1:10`;
  const getRecord = mock(async (_target: typeof baseTarget) => ({
    actionsLink,
  }));
  config.base = { resolveShare, getRecord };
  setText([shareUrl, shareUrl, baseUrl, `${run}/attempts/2`].join(' '));
  const result = await investigate();
  if (!('card' in result) || !result.run || !result.base)
    throw new Error('缺少记录或运行引用');
  expect(result.base.target).toEqual(baseTarget);
  expect(resolveShare.mock.calls).toEqual([['share12345']]);
  expect(getRecord.mock.calls).toEqual([[baseTarget]]);
  expect(review).toHaveBeenCalledTimes(1);
  expect(jobs).toHaveBeenCalledTimes(1);
  expect(result.card.text).toContain('运行中');
  expect(JSON.stringify(result.card)).not.toMatch(
    /base12345|tbl123456|rec123456|https|7123456/,
  );
  const stored = JSON.stringify(result);
  expect(stored).not.toMatch(/share12345|https/);
  const deliver = () => storedFeedbackCard(db, config, source, stored);
  expect(await deliver()).toEqual(result.card);
  expect(getRecord).toHaveBeenCalledTimes(2);
  expect(resolveShare).toHaveBeenCalledTimes(1);
  for (const changed of [
    run,
    `${run}/job/3#step:2`,
    `${run}/attempts/2`,
    `${run}8`,
  ]) {
    actionsLink = changed;
    const restricted = await deliver();
    expect(restricted.title).toBe('调查范围受限');
    expect(restricted.text).not.toContain('运行中');
  }
  actionsLink = `${run}/job/3#step:1:10`;
  setPermission(false);
  expect((await deliver()).title).toBe('调查范围受限');
  expect(await investigate()).toMatchObject({
    card: { title: '调查范围受限' },
  });
  expect(review).toHaveBeenCalledTimes(1);
});

test('只发送带标点的记录链接也直接汇总终态，不提交模型或仓库调查', async () => {
  const { config, investigate, run, setText, setState } = feedbackRunFixture();
  config.base.getRecord = async () => ({ actionsLink: run });
  setText(`（${baseUrl}）。`);
  setState('completed');
  const result = await investigate();
  if (!('card' in result)) throw new Error('缺少程序摘要');
  expect(result.card.text).toContain('评审结果：已完成');
  expect(result.card.text).not.toContain('未确认它与任务记录的关联');
});

test('未关联时仍核对读取权限和字段变化，独立运行不得被宣称为记录的关联', async () => {
  const { db, config, source, investigate, review, run, setText } =
    feedbackRunFixture();
  setText(baseUrl);
  config.base.getRecord = async () => ({ actionsLink: null });
  const located = await investigate();
  if (!('card' in located) || !located.base)
    throw new Error('应保留记录复核依据');
  expect(located.card.text).toContain('任务记录已定位');
  expect(located.run).toBeUndefined();
  expect(review).not.toHaveBeenCalled();
  const deliver = () =>
    storedFeedbackCard(db, config, source, JSON.stringify(located));
  expect(await deliver()).toEqual(located.card);
  setText(`${baseUrl} ${run}`);
  const independent = await investigate();
  if (!('card' in independent) || !independent.run || !independent.base)
    throw new Error('缺少独立运行核对依据');
  expect(independent.card.text).toContain('未确认它与任务记录的关联');
  expect(review).toHaveBeenCalledTimes(1);
  config.base.getRecord = async () => ({ actionsLink: run });
  expect((await deliver()).title).toBe('调查范围受限');
  config.base.getRecord = async () => null;
  const unavailable = await deliver();
  expect(unavailable.text).not.toContain('已定位');
  expect(await investigate()).toEqual({ card: unavailable });
  config.base.getRecord = async () => {
    throw new Error('合成外部错误');
  };
  expect(await investigate()).toEqual({ card: unavailable });
  expect(await deliver()).toEqual(unavailable);
  expect(review).toHaveBeenCalledTimes(1);
});

test('多条、错绑和无效记录均停止处理，不通过同消息的合法运行绕过', async () => {
  const { config, investigate, review, run, setText } = feedbackRunFixture();
  const getRecord = mock(async () => ({ actionsLink: `${run}9` }));
  config.base = {
    getRecord,
    resolveShare: async () => ({ ...baseTarget, recordId: 'rec654321' }),
  };
  for (const text of [
    baseUrl.split('&record=')[0],
    `${baseUrl} ${baseUrl}2`,
    `${baseUrl} ${shareUrl}`,
  ]) {
    setText(`${text} ${run}`);
    expect(await investigate()).toMatchObject({
      card: { title: '需要补充信息' },
    });
  }
  expect(getRecord).not.toHaveBeenCalled();
  setText(`${baseUrl} ${run}`);
  expect(await investigate()).toMatchObject({
    card: { title: '需要补充信息' },
  });
  config.base.getRecord = async () => 'invalid';
  expect(await investigate()).toMatchObject({
    card: { title: '需要补充信息' },
  });
  config.base.resolveShare = async () => null;
  setText(`${shareUrl} ${run}`);
  expect(await investigate()).toMatchObject({
    card: { title: '调查范围受限' },
  });
  expect(review).not.toHaveBeenCalled();
  expect(config.reader.prepare).not.toHaveBeenCalled();
});

test('已更新且内容一致的反馈可定位原运行，内容改变或旧消息标记更新时不查运行', async () => {
  const { db, config, source, run, review, jobs } = feedbackRunFixture();
  const cipher = createLarkTokenCipher(Buffer.alloc(32, 17).toString('base64'));
  const original = `${run}/job/3?pr=7 检查一下`;
  const message = {
    message_id: anchor.messageId,
    chat_id: anchor.chatId,
    create_time: String(source.receivedAt.getTime()),
  };
  const parsed = parseLarkSdkMessage(
    {
      app_id: anchor.appId,
      tenant_key: anchor.tenantKey,
      sender: {
        sender_type: 'user',
        sender_id: { open_id: source.senderOpenId },
      },
      message: {
        ...message,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: original }),
      },
    },
    {
      ...feedbackScope,
      botOpenId: 'bot',
      feedbackCandidateGroups: new Set([anchor.chatId]),
    },
  );
  if (!parsed?.feedbackContentDigest)
    throw new Error('Missing feedback digest');
  const current = {
    ...source,
    feedbackContentDigestEncrypted: cipher.encrypt(
      parsed.feedbackContentDigest,
      feedbackDigestContext(source.workspaceId, source.actorId, anchor),
    ),
  };
  let updated = true;
  let text = original;
  config.cipher = cipher;
  config.reader.getFeedback = async (expected) =>
    parseLarkFeedbackMessage(
      [
        {
          ...message,
          updated,
          deleted: false,
          msg_type: 'text',
          sender: {
            id: source.senderOpenId,
            id_type: 'open_id',
            sender_type: 'user',
            tenant_key: anchor.tenantKey,
          },
          body: { content: JSON.stringify({ text }) },
        },
      ],
      expected,
    );
  const stopped = { card: { title: '调查未能完成', status: 'error' } };
  expect(await investigateFeedback(db, config, source)).toMatchObject(stopped);
  updated = false;
  text = run;
  expect(await investigateFeedback(db, config, current)).toMatchObject(stopped);
  expect(review).not.toHaveBeenCalled();
  expect(jobs).not.toHaveBeenCalled();
  text = original;
  updated = true;
  expect(await investigateFeedback(db, config, current)).toMatchObject({
    card: { title: '运行状态' },
  });
  expect(review).toHaveBeenCalledTimes(1);
  expect(jobs).toHaveBeenCalledTimes(1);
  updated = false;
  expect(await investigateFeedback(db, config, source)).toMatchObject({
    card: { title: '运行状态' },
  });
});

test('错绑、损坏或解密后格式错误的摘要不能按历史消息处理', async () => {
  const { db, config, source, review } = feedbackRunFixture();
  const cipher = createLarkTokenCipher(Buffer.alloc(32, 19).toString('base64'));
  const context = feedbackDigestContext(
    source.workspaceId,
    source.actorId,
    anchor,
  );
  const other = feedbackDigestContext(source.workspaceId, 'other', anchor);
  config.cipher = cipher;
  const read = mock(async () => null);
  config.reader.getFeedback = read;
  for (const feedbackContentDigestEncrypted of [
    'broken',
    cipher.encrypt('a'.repeat(64), other),
    cipher.encrypt('invalid', context),
  ]) {
    expect(
      await investigateFeedback(db, config, {
        ...source,
        feedbackContentDigestEncrypted,
      }),
    ).toEqual({ card: feedbackFailure });
  }
  expect(read).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
});

test('开发调查只展示检查统计和失败分类，分析未完成时不把工作流成功当作完整结果', async () => {
  const { config, investigate, setExecution, review, jobs } =
    feedbackRunFixture();
  const binding = {
    id: 'internal-execution',
    externalRunId: 7123456n,
    externalRunAttempt: 2,
  };
  config.runs.forExecution = () => async () => 'completed';
  setExecution({
    ...binding,
    capabilityId: 'repository.change-pr.v1',
    status: 'FAILED',
    failureCategory: 'VALIDATION_FAILED',
    testSummary: { total: 4, passed: 2, failed: 1, skipped: 1 },
    codeTaskChecks: [
      {
        source: 'agent',
        name: 'typecheck',
        command: 'private command',
        status: 'failed',
        exitCode: 1,
      },
    ],
  });
  const developed = await investigate();
  if (!('card' in developed)) throw new Error('Expected code facts');
  expect(developed.card.text).toContain('验证失败');
  expect(developed.card.text).toContain(
    '测试共 4 项，通过 2 项，失败 1 项，跳过 1 项',
  );
  expect(developed.card.text).toContain('失败检查：类型检查');
  expect(developed.card.text).not.toContain('private command');
  setExecution({
    ...binding,
    capabilityId: 'repository.analyze.v1',
    status: 'COMPLETED',
    attempt: { job: { repositoryAnalysis: { resultStatus: 'incomplete' } } },
  });
  const analyzed = await investigate();
  if (!('card' in analyzed)) throw new Error('Expected analysis facts');
  expect(analyzed.card.status).toBe('warning');
  expect(analyzed.card.text).toContain('分析结果不完整');
  expect(review).not.toHaveBeenCalled();
  expect(jobs).not.toHaveBeenCalled();
});

test('纯链接按本人原轮次查独立评审，交付前换绑或撤权不展示运行，普通回执兼容', async () => {
  const {
    db,
    config,
    source,
    investigate,
    review,
    jobs,
    identity,
    run,
    setText,
    setPermission,
    setState,
  } = feedbackRunFixture();
  const active = await investigate();
  if (!('card' in active)) throw new Error('Expected a status card');
  expect(active.card.text).toContain('运行中');
  expect(active.card.text).not.toContain('发布失败');
  expect(jobs).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledWith({
    repository: configuration.repository,
    repositoryId: configuration.repositoryId,
    executionId: 'internal-execution',
    externalRunId: 7123456n,
    externalRunAttempt: 2,
  });
  setState('completed');
  const completed = await investigate();
  if (!('card' in completed) || !completed.run)
    throw new Error('Missing verified result');
  expect(completed.card.text).toContain('评审结果：已完成');
  expect(completed.card.text).toContain('发布失败');
  expect(jobs).not.toHaveBeenCalled();
  setState('failed');
  setText(`${run}/job/3#step:1:10`);
  const failed = await investigate();
  if (!('card' in failed) || !failed.run)
    throw new Error('Missing verified result');
  expect(failed.card.text).toContain('第 1 步');
  expect(jobs).toHaveBeenCalledWith({
    repository: configuration.repository,
    runId: 7123456,
    runAttempt: 2,
  });
  expect(JSON.stringify(failed.card)).not.toMatch(
    /7123456|internal|repository|Private details|https/,
  );
  const stored = JSON.stringify(failed);
  await expect(storedFeedbackCard(db, config, source, stored)).resolves.toEqual(
    failed.card,
  );
  identity.version++;
  const restricted = await storedFeedbackCard(db, config, source, stored);
  expect(restricted.title).toBe('调查范围受限');
  expect(restricted.text).not.toContain('PR');
  setPermission(false);
  await expect(storedFeedbackCard(db, config, source, stored)).resolves.toEqual(
    restricted,
  );
  await expect(
    storedFeedbackCard(db, config, source, JSON.stringify(feedbackFailure)),
  ).resolves.toEqual(feedbackFailure);
  await expect(investigate()).resolves.toEqual({ card: restricted });
  setPermission(true);
  for (const wrong of [`${run}/attempts/3`, run.replace('owner/', 'other/')]) {
    setText(wrong);
    await expect(investigate()).resolves.toEqual({ card: restricted });
  }
  expect(review).toHaveBeenCalledTimes(3);
  expect(config.runs.forExecution).not.toHaveBeenCalled();
});

test('源码结论交付前再次核对原绑定，身份失效时不解密报告', async () => {
  const report = {
    ...feedbackScope,
    repository: configuration.repository,
    repositoryId: configuration.repositoryId,
    actorId: 'member',
    senderOpenId: 'sender',
    jobId: 'job',
    conversationKey: 'thread',
    feedbackAuthorizationId: 'grant',
    reportEncrypted: 'synthetic',
    resultStatus: 'completed',
    fixedCommit: 'a'.repeat(40),
  };
  for (const revoked of [true, false]) {
    let active = true;
    const prisma = feedbackStore({
      $queryRaw: async () =>
        active
          ? [
              {
                chatId: anchor.chatId,
                githubUserId: '17',
                githubLogin: 'member',
                bindingId: 'binding',
                bindingVersion: 1,
              },
            ]
          : [],
      repositoryAnalysis: { findFirst: async () => report },
    });
    const decrypt = mock(() =>
      JSON.stringify({
        version: 'repository-analysis-result.v1',
        status: report.resultStatus,
        repository: report.repository,
        fixedCommit: report.fixedCommit,
        completedAt: '2026-11-07T00:00:00.000Z',
        safeSummary: '列表仅在重新打开后刷新。',
        evidence: [
          { path: 'src/list.ts', startLine: 1, endLine: 2, reason: '合成依据' },
        ],
        inspectedScope: ['src/list.ts'],
        uncoveredReasons: [],
        usedBudget: {
          inputTokens: 1,
          outputTokens: 1,
          files: 1,
          sourceBytes: 1,
          toolCalls: 1,
        },
      }),
    );
    const cipher = { decrypt, encrypt: mock() };
    const { card, includesReport } = await feedbackReportCard(
      prisma,
      {
        ...configuration,
        ...feedbackScope,
        cipher,
        enabled: false,
        policy: attachmentPolicySchema.parse({ storageRoot: 'unused' }),
        reader: { getFeedback: mock(), prepare: mock(), modelInput: mock() },
        runs: { forExecution: mock(), review: mock(), jobs: mock() },
        base: { resolveShare: mock(), getRecord: mock() },
        repositoryAnalysis: {
          ...configuration,
          ...feedbackScope,
          cipher,
          enabled: true,
          readBase: mock(),
          readLatestPullRequest: mock(),
        },
        permissions: {
          async read() {
            active = !revoked;
            return 'maintain';
          },
        },
      },
      'message-1',
      'invocation-1',
    );
    expect(decrypt).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(includesReport).toBe(!revoked);
    expect(card.title).toBe(revoked ? '调查范围受限' : '调查完成');
    expect(card.text.includes('列表仅在重新打开后刷新')).toBe(!revoked);
    expect(card.text).not.toContain('src/list.ts');
  }
});

test('classifies chat failures without preserving their raw details', () => {
  expect(larkChatFailureCategory(new Error('Lark workspace mismatch'))).toBe(
    'workspace_mismatch',
  );
  expect(
    larkChatFailureCategory(new Error('Lark OAuth token request failed')),
  ).toBe('oauth');
  expect(larkChatFailureCategory(new Error('Lark data request failed'))).toBe(
    'lark_data',
  );
  expect(
    larkChatFailureCategory(new Error('Codex Responses URL is invalid')),
  ).toBe('model_configuration');
  expect(larkChatFailureCategory(new Error('unclassified failure'))).toBe(
    'unexpected',
  );
});

test('补充仅保留表情，未纳入与未知结果才向原补充消息分别提示，撤权后停止交付', async () => {
  const client = feedbackClient();
  const rows = ['CONSUMED', 'NOT_INCLUDED', 'UNKNOWN'].map((state) => ({
    kind: 'SUPPLEMENT',
    invocationId: state,
    processingState: 'RECORDED',
    supplementState: state,
    chatType: 'GROUP',
    chatId: anchor.chatId,
    senderOpenId: 'sender',
    invocation: { actorId: 'member', workspaceId: configuration.workspaceId },
  }));
  const skip = mock(async () => ({ count: 1 }));
  const store = feedbackStore({
    workspaceMember: { findFirst: async () => ({ id: 'member' }) },
    larkMessage: {
      updateMany: skip,
      findFirst: async ({ where }: { where: { invocationId: string } }) =>
        rows.find(({ invocationId }) => invocationId === where.invocationId),
      findMany: async ({
        where,
      }: {
        where: {
          kind: { in: string[] };
          acknowledgement?: string;
          OR?: { supplementState?: { in: string[] } }[];
        };
      }) => {
        if (!where.kind.in.includes('SUPPLEMENT')) return [];
        if (where.acknowledgement === 'PENDING') return rows;
        const states = where.OR?.find(
          ({ supplementState }) => supplementState,
        )?.supplementState;
        return rows.filter(({ supplementState }) =>
          states?.in.includes(supplementState),
        );
      },
    },
  });
  const claim = mock<LarkChatRuntimeDependencies['claimLarkDelivery']>(
    async (_db, { invocationId }) => ({ ...anchor, messageId: invocationId }),
  );
  for (const allowedGroupChatIds of [[anchor.chatId], []]) {
    const runtime = startLarkChatRuntime(
      store,
      { ...configuration, allowedGroupChatIds },
      client,
      {
        ...dependencies,
        claimLarkDelivery: claim,
        finishLarkDelivery: mock(),
      },
    );
    await runtime.close();
  }
  expect(client.react).toHaveBeenCalledTimes(3);
  expect(client.reply).toHaveBeenCalledTimes(2);
  expect(client.reply).toHaveBeenCalledWith(
    { ...anchor, messageId: 'NOT_INCLUDED' },
    '这条补充未能纳入本次回答，请重新发送。',
    'lark-final:NOT_INCLUDED',
  );
  expect(client.reply).toHaveBeenCalledWith(
    { ...anchor, messageId: 'UNKNOWN' },
    '无法确认这条补充是否已纳入本次回答，请核对最终回复。',
    'lark-final:UNKNOWN',
  );
  expect(skip).toHaveBeenCalledTimes(5);
});

test('仅在首版实际交付后发送指定额度提示，受限卡片和未知结果不能声称已交付', async () => {
  for (const [finalReply, finalReplyMessageId] of [
    ['PENDING', null],
    ['UNKNOWN', null],
    ['SENT', null],
    ['SENT', 'report'],
  ] as const) {
    const client = feedbackClient();
    const row = {
      kind: 'SUPPLEMENT',
      invocationId: 'addition',
      supplementState: 'NOT_INCLUDED',
      supplementExclusionReason: 'ANALYSIS_MODEL_BUDGET',
      processingState: 'RECORDED',
      supplementTarget: {
        processingState: 'COMPLETED',
        contextSource: 'UNCLASSIFIED',
        finalReply,
        finalReplyMessageId,
      },
      chatType: 'GROUP',
      chatId: anchor.chatId,
      senderOpenId: 'sender',
      invocation: { actorId: 'member', workspaceId: configuration.workspaceId },
    };
    const store = feedbackStore({
      workspaceMember: { findFirst: async () => ({ id: 'member' }) },
      larkMessage: {
        findFirst: async () => row,
        findMany: async ({
          where,
        }: {
          where: { kind: { in: string[] }; finalReply?: string };
        }) =>
          where.finalReply === 'PENDING' && where.kind.in.includes('SUPPLEMENT')
            ? [row]
            : [],
      },
    });
    const runtime = startLarkChatRuntime(
      store,
      { ...configuration, allowedGroupChatIds: [anchor.chatId] },
      client,
      {
        ...dependencies,
        claimLarkDelivery: async () => anchor,
        finishLarkDelivery: mock(),
      },
    );
    await runtime.close();
    if (finalReply === 'PENDING') expect(client.reply).not.toHaveBeenCalled();
    else
      expect(client.reply).toHaveBeenCalledWith(
        anchor,
        finalReplyMessageId
          ? '本次分析剩余模型额度不足，已交付第一版，这条补充未纳入'
          : '这条补充未能纳入本次回答，请重新发送。',
        'lark-final:addition',
      );
  }
});

test('delivers a persisted acknowledgement from the Worker', async () => {
  const client = {
    react: mock(async () => undefined),
    reply: mock(),
    start: mock(),
    close: mock(),
  };
  const prisma = {
    larkMessage: {
      findMany: mock(async (query: { where?: { acknowledgement?: string } }) =>
        query.where?.acknowledgement === 'PENDING'
          ? [
              {
                invocationId: 'invocation-1',
                invocation: { workspaceId: 'workspace-1' },
              },
            ]
          : [],
      ),
      findFirst: mock(async () => ({
        senderOpenId: 'ou_user',
        invocation: { actorId: 'member-1' },
      })),
    },
    workspaceMember: { findFirst: mock(async () => ({ id: 'member-1' })) },
  } as never;
  const runtime = startLarkChatRuntime(
    prisma,
    configuration,
    client as never,
    dependencies,
  );

  await runtime.close();

  expect(claimLarkDelivery).toHaveBeenCalledWith(prisma, {
    workspaceId: 'workspace-1',
    invocationId: 'invocation-1',
    kind: 'acknowledgement',
  });
  expect(client.react).toHaveBeenCalledWith(anchor);
  expect(finishLarkDelivery).toHaveBeenCalledWith(prisma, {
    workspaceId: 'workspace-1',
    invocationId: 'invocation-1',
    kind: 'acknowledgement',
    sent: true,
  });
});

test('delivery remains available without a model configuration and never claims model work', async () => {
  const claim = mock(async () => null);
  const generate = mock();
  const client = { close: mock() };
  const prisma = { larkMessage: { findMany: mock(async () => []) } } as never;
  const runtime = startLarkChatRuntime(
    prisma,
    {
      appId: configuration.appId,
      appSecret: configuration.appSecret,
      tenantKey: configuration.tenantKey,
      workspaceId: configuration.workspaceId,
      cipher: configuration.cipher,
      repository: configuration.repository,
    },
    client as never,
    {
      ...dependencies,
      claimNextLarkMessage: claim,
      runLarkChatAgent: generate,
    },
  );
  await runtime.close();
  expect(claim).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledTimes(1);
});

test('uses one contextual reaction for pilot messages and records an uncertain send', async () => {
  const write = mock(async () => {
    throw new Error('Feishu transport interrupted');
  });
  const claim = mock(async () => anchor);
  const finish = mock(async () => {});
  const claimMessage = mock(async () => null);
  const prisma = {
    larkMessage: {
      findMany: mock(async (query: { where: { acknowledgement?: string } }) =>
        query.where.acknowledgement === 'PENDING'
          ? [
              {
                invocationId: 'invocation-1',
                invocation: { workspaceId: 'workspace-1' },
              },
            ]
          : [],
      ),
      findFirst: mock(async () => ({
        senderOpenId: 'ou_user',
        chatType: 'GROUP',
        chatId: anchor.chatId,
        kind: 'CONVERSATION',
        invocation: { actorId: 'member-1' },
      })),
    },
    workspaceMember: { findFirst: mock(async () => ({ id: 'member-1' })) },
    invocation: {
      findFirst: mock(async () => ({ instruction: '太感谢了！' })),
    },
  } as never;
  const runtime = startLarkChatRuntime(
    prisma,
    {
      ...configuration,
      reactionPilotChatId: anchor.chatId,
      allowedGroupChatIds: [anchor.chatId],
    },
    { react: write, close: mock() } as never,
    {
      ...dependencies,
      claimLarkDelivery: claim,
      claimNextLarkMessage: claimMessage,
      finishLarkDelivery: finish,
    },
  );
  await expect(runtime.close()).rejects.toThrow('Feishu transport interrupted');
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(anchor, 'THANKS');
  expect(finish).toHaveBeenCalledWith(
    prisma,
    expect.objectContaining({ kind: 'acknowledgement', sent: false }),
  );
  expect(claimMessage).toHaveBeenCalledWith(
    prisma,
    expect.objectContaining({ workspaceId: 'workspace-1' }),
  );
});

const reactionCases: [string, ReturnType<typeof selectLarkReaction>][] = [
  ['你好！', 'WAVE'],
  ['请帮我建个表，谢谢！', 'OnIt'],
  ['这个表怎么打开？', 'THINKING'],
  ['收到', 'OK'],
  ['谢谢'.repeat(1_024), 'OK'],
];

test.each(
  reactionCases,
)('chooses a local reaction for text %s', (text, emoji) => {
  expect(selectLarkReaction(text)).toBe(emoji);
});

test('F05 no receipt pump or model is started without the configured Codex receipt role', async () => {
  let cardReads = 0;
  let modelCalls = 0;
  const prisma = {
    larkMessage: {
      async findMany(query: {
        where?: { codexCardDelivery?: string; kind?: { in?: string[] } };
      }) {
        if (
          query.where?.codexCardDelivery ||
          query.where?.kind?.in?.includes('CODEX_FEISHU_QA')
        )
          cardReads++;
        return [];
      },
    },
  };
  const runtime = startLarkChatRuntime(
    prisma as never,
    {
      appId: configuration.appId,
      appSecret: configuration.appSecret,
      workspaceId: configuration.workspaceId,
      tenantKey: configuration.tenantKey,
      repository: configuration.repository,
      cipher: configuration.cipher,
    },
    { close() {} } as never,
    {
      ...dependencies,
      runLarkChatAgent: async () => {
        modelCalls++;
        throw new Error('Unexpected model');
      },
    },
  );
  await runtime.close();
  expect(cardReads).toBe(0);
  expect(modelCalls).toBe(0);
});

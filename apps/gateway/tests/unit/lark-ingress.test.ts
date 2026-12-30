import { expect, mock, test } from 'bun:test';
import {
  createLarkTokenCipher,
  LarkMessageAdmissionRejected,
  PrismaClient,
} from '@deepauto/db';
import { parseLarkSdkMessage as parseFeishuEvent } from '@deepauto/lark';
import {
  type AdmittedFeishuCodex,
  admitFeishuCodex,
} from '../../src/admit-feishu-codex';
import {
  createLarkIngress,
  type LarkIngressDependencies,
} from '../../src/lark-ingress';
import { officePolicyHash } from '../../src/lark-office-operations';

const authorizeInboundInvocation = mock(async () => ({
  source: 'feishu' as const,
  workspaceId: 'workspace-1',
  actorId: 'member-1',
  memberRole: 'MEMBER',
  conversationKey: 'feishu:tenant_test:chat-1:direct',
  anchor: 'message' as const,
  instruction: '请帮我总结。',
  sourceEventId: 'cli_test_app:tenant_test:om_message',
  receivedAt: '2026-11-07T00:00:00.000Z',
}));
const createOrGetLarkMessage = mock<
  LarkIngressDependencies['createOrGetLarkMessage']
>(async () => ({
  invocationId: 'invocation-1',
  larkMessageId: 'message-1',
  kind: 'CHAT',
  created: true,
}));
const parseLarkSdkMessage = mock(() => ({
  invocation: {
    source: 'feishu',
    workspaceId: 'workspace-1',
    actorId: 'ou_user',
    providerActorId: 'ou_user',
    conversationKey: 'feishu:tenant_test:chat-1:direct',
    anchor: 'message',
    instruction: '请帮我总结。',
    sourceEventId: 'cli_test_app:tenant_test:om_message',
    idempotencyKey: 'feishu:message:cli_test_app:tenant_test:om_message',
    receivedAt: '2026-11-07T00:00:00.000Z',
  },
  anchor: {
    appId: 'cli_test_app',
    tenantKey: 'tenant_test',
    chatId: 'chat-1',
    messageId: 'om_message',
  },
  chatType: 'p2p' as const,
  messageType: 'text' as const,
  mentionedBot: false,
  senderOpenId: 'ou_user',
}));

const dependencies: LarkIngressDependencies = {
  nativeEnabled: async () => false,
  getLarkFeedbackChatId: async () => null,
  recordLarkFeedback: async () => {
    throw new Error('Unexpected feedback route');
  },
  authorizeInboundInvocation: authorizeInboundInvocation as never,
  createOrGetLarkMessage,
  resolveLarkActiveTask: async () => ({ kind: 'NEW', reason: 'NO_REPLY' }),
  getActiveGitHubIdentityBinding: mock() as never,
  createGitHubAuthorizationSnapshot: mock() as never,
  createOrGetGitHubAutomationRequest: mock() as never,
  createGitHubOAuthBindingUrl: mock() as never,
  parseGitHubAutomationTarget: mock() as never,
  parseLarkSdkMessage: parseLarkSdkMessage as never,
};

test('persists an authorized message without waiting for a Feishu reaction', async () => {
  const client = {
    react: mock(),
    reply: mock(),
    start: mock(),
    close: mock(),
  };
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: [],
      client: client as never,
    },
    dependencies,
  );

  await ingress.handle({});

  expect(authorizeInboundInvocation).toHaveBeenCalledTimes(1);
  expect(createOrGetLarkMessage).toHaveBeenCalledTimes(1);
  expect(client.react).not.toHaveBeenCalled();
});

test('routes ordinary mentions and task controls separately from GitHub automation', async () => {
  const repository = 'liaowenjie15/DeepAuto-Agent';
  const prUrl = `https://github.com/${repository}/pull/7`;
  const client = { replyStatusCard: mock(async () => 'status-card-reply') };
  const createMessage = mock<LarkIngressDependencies['createOrGetLarkMessage']>(
    async (_db, input) => ({
      invocationId: input.authorized.sourceEventId,
      larkMessageId: input.anchor.messageId,
      kind: input.authorized.instruction.startsWith('/')
        ? 'TASK_CONTROL'
        : 'CONVERSATION',
      created: true,
    }),
  );
  const parseTarget = mock();
  const lookupBinding = mock();
  let nativeEnabled = false;
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      taskControlEnabled: true,
      conversationEnabled: true,
      nativeExecution: true,
      client: client as never,
      githubAutomation: {
        repository,
        repositoryId: '1423344804',
        permissionReader: { read: mock() } as never,
        oauthProvider: {} as never,
      },
    },
    {
      ...dependencies,
      nativeEnabled: async () => nativeEnabled,
      authorizeInboundInvocation: async (_prisma, invocation) => ({
        ...invocation,
        actorId: 'member-1',
        memberRole: 'MEMBER',
      }),
      createOrGetLarkMessage: createMessage,
      getActiveGitHubIdentityBinding: lookupBinding as never,
      parseGitHubAutomationTarget: parseTarget as never,
      parseLarkSdkMessage: parseFeishuEvent,
    },
  );
  const ordinaryInstructions = [
    '创建一个飞书多维表格',
    `创建一个飞书多维表格，参考 ${prUrl}`,
    `请创建一个文档，参考 ${prUrl}`,
    `更新这张项目多维表格，参考 ${prUrl}`,
    `请修改周末会议邀请，参考这个 PR ${prUrl}`,
    `请修改周末会议邀请 参考这个 PR ${prUrl}`,
    '你在执行吗',
    `请总结这个 PR ${prUrl}`,
    `这个 PR 修复了吗 ${prUrl}`,
    `修改这个 PR 的原因是什么 ${prUrl}`,
    `审查这个 PR 的目的是什么 ${prUrl}`,
    `修改这个 PR 会有什么影响 ${prUrl}`,
    `审查这个 PR 的历史记录，不要发布评论 ${prUrl}`,
    `审查这个 PR ${prUrl}?tab=files，不要发布评论`,
    prUrl,
    '/status',
    '/tasks',
    '/cancel',
  ];
  for (const [index, instruction] of ordinaryInstructions.entries()) {
    await ingress.handle(feishuGroupMention(`om-${index}`, instruction));

    expect(createMessage).toHaveBeenNthCalledWith(
      index + 1,
      expect.anything(),
      expect.objectContaining({
        authorized: expect.objectContaining({ instruction }),
        chatType: 'group',
        githubAutomationGroup: true,
      }),
    );
  }
  expect(parseTarget).not.toHaveBeenCalled();
  expect(lookupBinding).not.toHaveBeenCalled();
  expect(client.replyStatusCard).not.toHaveBeenCalled();

  await ingress.handle(
    feishuGroupMention('om-plan', `/execute P_${'a'.repeat(32)}`),
  );
  expect(createMessage).toHaveBeenCalledTimes(ordinaryInstructions.length);
  expect(client.replyStatusCard).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ title: '请指定 GitHub 执行目标' }),
    expect.any(String),
  );

  nativeEnabled = true;
  for (const [id, text] of [
    ['reference', `请总结上周的项目资料，参考 ${prUrl}`],
    ['code', `修复测试 ${prUrl}`],
  ] as const) {
    const direct = feishuGroupMention(id, text);
    await ingress.handle({
      ...direct,
      message: {
        ...direct.message,
        chat_type: 'p2p',
        content: JSON.stringify({ text }),
        mentions: [],
      },
    });
  }
  expect(createMessage.mock.calls.at(-2)?.[1].responder?.native).toBe(true);
  expect(createMessage.mock.calls.at(-1)?.[1].githubAutomation).toBe('reserve');
  expect(parseTarget).not.toHaveBeenCalled();
  expect(lookupBinding).not.toHaveBeenCalled();
});

function feishuGroupMention(messageId: string, instruction: string) {
  return {
    app_id: 'cli_test_app',
    tenant_key: 'tenant_test',
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: messageId,
      chat_id: 'chat-allowed',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: `@_user_1 ${instruction}` }),
      create_time: '1790000000000',
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
    },
  };
}

function offlineClient() {
  return new PrismaClient({
    adapter: {
      provider: 'postgres',
      adapterName: 'offline',
      async connect() {
        throw new Error('No database access');
      },
    },
  });
}

test('只观察首次入库的普通消息，保留回复关系且不向用户发送追加回执', async () => {
  const observe = mock<LarkIngressDependencies['resolveLarkActiveTask']>(
    async () => ({
      kind: 'APPEND',
      reason: 'REPLY',
      targetInvocationId: 'prior',
      targetMessageId: 'prior-message',
      round: null,
    }),
  );
  const client = {
    react: mock(),
    reply: mock(),
    replyCard: mock(),
    replyStatusCard: mock(),
    updateStatusCard: mock(),
    start: mock(),
    close: mock(),
  };
  const seen = new Set<string>();
  const persist = mock<LarkIngressDependencies['createOrGetLarkMessage']>(
    async (_db, { anchor, chatType }) => {
      const id = anchor.messageId;
      const created = !seen.has(id);
      seen.add(id);
      return {
        created,
        invocationId: `request-${id}`,
        larkMessageId: `stored-${id}`,
        kind:
          id === 'control'
            ? 'TASK_CONTROL'
            : id === 'analysis'
              ? 'REPOSITORY_ANALYSIS'
              : id === 'attachment'
                ? 'ATTACHMENT'
                : chatType === 'p2p'
                  ? 'CHAT'
                  : 'CONVERSATION',
      };
    },
  );
  const ingress = createLarkIngress(
    offlineClient(),
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      attachmentsEnabled: true,
      codexPilot: {
        memberId: 'member-1',
        groupChatId: 'chat-allowed',
        texts: ['合成原问题'],
      },
      client,
    },
    {
      ...dependencies,
      parseLarkSdkMessage: parseFeishuEvent,
      authorizeInboundInvocation: async (_db, invocation) => ({
        ...invocation,
        actorId: 'member-2',
        memberRole: 'MEMBER',
      }),
      createOrGetLarkMessage: persist,
      resolveLarkActiveTask: observe,
    },
  );
  const event = feishuGroupMention('followup', '合成补充');
  const reply = {
    ...event.message,
    root_id: 'thread',
    parent_id: 'card',
    message_type: 'post',
    content: JSON.stringify({
      zh_cn: { content: [[{ tag: 'text', text: '合成补充' }]] },
    }),
  };
  await ingress.handle({ ...event, message: { ...reply, mentions: [] } });
  expect(persist).not.toHaveBeenCalled();
  await ingress.handle({ ...event, message: reply });
  await ingress.handle({ ...event, message: reply });
  expect(persist.mock.calls[0]?.[1].chatReply).toMatchObject({
    allowedGroupChatIds: ['chat-allowed'],
    codexPilot: { memberId: 'member-1', groupChatId: 'chat-allowed' },
    rootMessageId: 'thread',
    parentMessageId: 'card',
  });
  for (const [id, instruction] of [
    ['control', '/cancel'],
    ['analysis', '/analyze 合成问题'],
    ['attachment', '/attachment'],
  ] as const) {
    const dedicated = feishuGroupMention(id, instruction);
    await ingress.handle({
      ...dedicated,
      message: { ...dedicated.message, root_id: 'thread' },
    });
  }
  expect(observe).toHaveBeenCalledTimes(1);
  const observed = observe.mock.calls[0]?.[1];
  expect(observed).toMatchObject({
    invocationId: 'request-followup',
    larkMessageId: 'stored-followup',
    actorId: 'member-2',
    senderOpenId: 'ou_user',
    conversationKey: 'feishu:cli_test_app:tenant_test:chat-allowed:thread',
    parentMessageId: 'card',
    rootMessageId: 'thread',
  });
  expect(JSON.stringify(observed)).not.toContain('合成补充');
  observe.mockRejectedValueOnce(new Error('synthetic observation failure'));
  await ingress.handle({
    ...event,
    message: {
      ...event.message,
      message_id: 'direct',
      chat_type: 'p2p',
      mentions: [],
      parent_id: 'original',
    },
  });
  expect(observe).toHaveBeenCalledTimes(2);
  expect(observe.mock.calls[1]?.[1].parentMessageId).toBe('original');
  expect(persist).toHaveBeenCalledTimes(6);
  expect(persist.mock.calls.at(-1)?.[1].chatReply?.parentMessageId).toBe(
    'original',
  );
  persist.mockResolvedValueOnce({
    kind: 'SUPPLEMENT',
    created: true,
    invocationId: 'supplement',
    larkMessageId: 'supplement-message',
  });
  await ingress.handle({
    ...event,
    message: { ...reply, message_id: 'supplement' },
  });
  expect(observe).toHaveBeenCalledTimes(2);
  expect(client.react).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
  expect(client.replyStatusCard).not.toHaveBeenCalled();
});

test('只有目标反馈群的未提及根消息向受理事务传递首次摘要与加密器', async () => {
  const prisma = offlineClient();
  const cipher = createLarkTokenCipher(Buffer.alloc(32, 13).toString('base64'));
  const record = mock<LarkIngressDependencies['recordLarkFeedback']>(
    async () => undefined,
  );
  const ordinary = mock<LarkIngressDependencies['createOrGetLarkMessage']>();
  const ingress = (attachmentCipher?: typeof cipher) =>
    createLarkIngress(
      prisma,
      {
        appId: 'cli_test_app',
        tenantKey: 'tenant_test',
        workspaceId: 'workspace-1',
        botOpenId: 'ou_bot',
        allowedGroupChatIds: ['chat-allowed', 'chat-other'],
        attachmentCipher,
        client: {
          react: mock(),
          reply: mock(),
          replyCard: mock(),
          replyStatusCard: mock(),
          updateStatusCard: mock(),
          start: mock(),
          close: mock(),
        },
      },
      {
        ...dependencies,
        parseLarkSdkMessage: parseFeishuEvent,
        authorizeInboundInvocation: async (_db, invocation) => ({
          ...invocation,
          actorId: 'member-1',
          memberRole: 'MEMBER',
        }),
        getLarkFeedbackChatId: async () => 'chat-allowed',
        recordLarkFeedback: record,
        createOrGetLarkMessage: ordinary,
      },
    );
  const event = feishuGroupMention('feedback', '列表未刷新');
  const message = {
    ...event.message,
    mentions: [],
    content: JSON.stringify({ text: '列表未刷新' }),
  };
  await ingress().handle({ ...event, message });
  const configured = ingress(cipher);
  await configured.handle({
    ...event,
    message: { ...message, chat_id: 'chat-other' },
  });
  expect(record).not.toHaveBeenCalled();
  await configured.handle({ ...event, message });
  expect(record).toHaveBeenCalledTimes(1);
  expect(record.mock.calls[0]?.[1].feedbackContentDigest).toMatch(
    /^[a-f0-9]{64}$/,
  );
  expect(record.mock.calls[0]?.[1].cipher).toBe(cipher);
  expect(ordinary).not.toHaveBeenCalled();
});

test('admits distinct exact Codex texts across a group thread and private chat', async () => {
  const texts = ['合成问题甲，附带逗号', '合成问题乙', '合成问题丙'] as const;
  const memberId = 'member-1';
  const persist = mock<LarkIngressDependencies['createOrGetLarkMessage']>(
    async (_prisma, input) => ({
      invocationId: input.authorized.sourceEventId,
      larkMessageId: input.anchor.messageId,
      kind: 'CHAT',
      created: true,
    }),
  );
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: {} as never,
      codexPilot: { memberId, groupChatId: 'chat-allowed', texts },
    },
    {
      ...dependencies,
      authorizeInboundInvocation: async (_prisma, invocation) => ({
        ...invocation,
        actorId: memberId,
        memberRole: 'MEMBER',
      }),
      createOrGetLarkMessage: persist,
      parseLarkSdkMessage: parseFeishuEvent,
    },
  );
  const first = feishuGroupMention('om-first', texts[0]);
  const followUp = feishuGroupMention('om-followup', texts[1]);
  const direct = feishuGroupMention('om-direct', texts[2]);

  await ingress.handle(first);
  await ingress.handle({
    ...followUp,
    message: { ...followUp.message, root_id: first.message.message_id },
  });
  await ingress.handle({
    ...direct,
    message: {
      ...direct.message,
      chat_id: 'chat-direct',
      chat_type: 'p2p',
      content: JSON.stringify({ text: texts[2] }),
      mentions: [],
    },
  });
  await ingress.handle(feishuGroupMention('om-extra-space', `${texts[0]} `));

  expect(persist).toHaveBeenCalledTimes(4);
  const thread = 'feishu:cli_test_app:tenant_test:chat-allowed:om-first';
  for (const [index, messageId, conversationKey] of [
    [1, 'om-first', thread],
    [2, 'om-followup', thread],
    [3, 'om-direct', 'feishu:cli_test_app:tenant_test:chat-direct:direct'],
  ] as const) {
    expect(persist).toHaveBeenNthCalledWith(
      index,
      expect.anything(),
      expect.objectContaining({
        authorized: expect.objectContaining({ conversationKey }),
        responder: expect.objectContaining({
          idempotencyKey: `feishu:message:cli_test_app:tenant_test:${messageId}`,
          memberId,
          groupChatId: 'chat-allowed',
        }),
      }),
    );
  }
  expect(persist.mock.calls[3]?.[1].responder).toBeUndefined();
  expect(persist.mock.calls.every(([, input]) => !input.codexFeishu)).toBe(
    true,
  );
});

test('a persisted Codex route stops a redelivery from reaching legacy GitHub automation', async () => {
  const instruction = 'https://github.com/liaowenjie15/DeepAuto-Agent 修复测试';
  const memberId = 'member-1';
  const persist = mock(async () => ({
    invocationId: 'invocation-pilot',
    larkMessageId: 'message-pilot',
    kind: 'CODEX_FEISHU_QA',
    jobId: 'job-pilot',
  }));
  const lookupBinding = mock();
  const statusCard = mock();
  const configuration = {
    appId: 'cli_test_app',
    tenantKey: 'tenant_test',
    workspaceId: 'workspace-1',
    botOpenId: 'ou_bot',
    allowedGroupChatIds: ['chat-allowed'],
    client: { replyStatusCard: statusCard } as never,
    githubAutomation: {
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      permissionReader: { read: mock() } as never,
      oauthProvider: {} as never,
    },
  };
  const pilotDependencies: LarkIngressDependencies = {
    ...dependencies,
    authorizeInboundInvocation: async (_prisma, invocation) => ({
      ...invocation,
      actorId: memberId,
      memberRole: 'MEMBER',
    }),
    createOrGetLarkMessage: persist as never,
    getActiveGitHubIdentityBinding: lookupBinding as never,
    parseLarkSdkMessage: parseFeishuEvent,
  };
  const withPilot = createLarkIngress(
    {} as never,
    {
      ...configuration,
      codexPilot: {
        memberId,
        groupChatId: 'chat-allowed',
        texts: [instruction],
      },
    },
    pilotDependencies,
  );
  const withoutPilot = createLarkIngress(
    {} as never,
    configuration,
    pilotDependencies,
  );
  const event = feishuGroupMention('om-pilot', instruction);
  await withPilot.handle(event);
  await withoutPilot.handle(event);

  expect(persist).toHaveBeenNthCalledWith(
    1,
    expect.anything(),
    expect.objectContaining({
      githubAutomation: 'reserve',
    }),
  );
  expect(persist).toHaveBeenNthCalledWith(
    2,
    expect.anything(),
    expect.objectContaining({
      githubAutomation: 'reserve',
    }),
  );
  expect(lookupBinding).not.toHaveBeenCalled();
  expect(statusCard).not.toHaveBeenCalled();
});

test('requires a current user-specific GitHub OAuth binding before queueing an authorized group request', async () => {
  const client = {
    react: mock(),
    reply: mock(),
    replyStatusCard: mock(async () => 'status-card-reply'),
    replyCard: mock(async () => 'card-reply'),
    start: mock(),
    close: mock(),
  };
  const authorize = mock(async () => ({
    source: 'feishu' as const,
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    memberRole: 'MEMBER',
    conversationKey: 'feishu:tenant_test:chat-1:root',
    anchor: 'message' as const,
    instruction:
      'https://github.com/liaowenjie15/DeepAuto-Agent/pull/7 修复测试',
    sourceEventId: 'event-automation-1',
    receivedAt: '2026-12-10T00:00:00.000Z',
  }));
  const request = mock();
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: client as never,
      githubAutomation: {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        permissionReader: { read: mock() } as never,
        oauthProvider: {} as never,
      },
    },
    {
      ...dependencies,
      authorizeInboundInvocation: authorize as never,
      createOrGetLarkMessage: mock(async () => ({
        kind: 'GITHUB_AUTOMATION',
      })) as never,
      getActiveGitHubIdentityBinding: mock(async () => null) as never,
      createGitHubAuthorizationSnapshot: mock() as never,
      createOrGetGitHubAutomationRequest: request as never,
      createGitHubOAuthBindingUrl: mock(
        async () => 'https://github.com/login/oauth/authorize?state=opaque',
      ) as never,
      parseGitHubAutomationTarget: (
        await import('../../src/github-automation-target')
      ).parseGitHubAutomationTarget as never,
      parseLarkSdkMessage: parseFeishuEvent,
    },
  );

  await ingress.handle(
    feishuGroupMention(
      'om-automation-1',
      'https://github.com/liaowenjie15/DeepAuto-Agent/pull/7 修复测试',
    ),
  );

  expect(client.replyCard).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
});

test('stores a single bounded automation request after binding and current write permission pass', async () => {
  const client = {
    react: mock(),
    reply: mock(async () => 'reply'),
    replyStatusCard: mock(async () => 'status-card-reply'),
    replyCard: mock(),
    start: mock(),
    close: mock(),
  };
  const createMessage = mock(async () => ({
    invocationId: 'invocation-automation-2',
    larkMessageId: 'lark-message-automation-2',
    kind: 'GITHUB_AUTOMATION',
    created: true,
  }));
  const createRequest = mock(async () => ({ id: 'request-1', created: true }));
  const parse = mock(() => ({
    invocation: {
      source: 'feishu',
      workspaceId: 'workspace-1',
      actorId: 'ou_user',
      providerActorId: 'ou_user',
      conversationKey: 'feishu:tenant_test:chat-allowed:root',
      anchor: 'message',
      instruction:
        'https://github.com/liaowenjie15/DeepAuto-Agent 新增发布说明',
      sourceEventId: 'event-automation-2',
      idempotencyKey: 'feishu:message:automation-2',
      receivedAt: '2026-12-10T00:00:00.000Z',
    },
    anchor: {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      chatId: 'chat-allowed',
      messageId: 'om-automation-2',
    },
    chatType: 'group' as const,
    messageType: 'text' as const,
    mentionedBot: true,
    senderOpenId: 'ou_user',
  }));
  const authorize = mock(async () => ({
    source: 'feishu' as const,
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    memberRole: 'MEMBER',
    conversationKey: 'feishu:tenant_test:chat-allowed:root',
    anchor: 'message' as const,
    instruction: 'https://github.com/liaowenjie15/DeepAuto-Agent 新增发布说明',
    sourceEventId: 'event-automation-2',
    receivedAt: '2026-12-10T00:00:00.000Z',
  }));
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: client as never,
      githubAutomation: {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        permissionReader: { read: mock() } as never,
        oauthProvider: {} as never,
      },
    },
    {
      ...dependencies,
      authorizeInboundInvocation: authorize as never,
      createOrGetLarkMessage: createMessage as never,
      getActiveGitHubIdentityBinding: mock(async () => ({
        id: 'binding-1',
      })) as never,
      createGitHubAuthorizationSnapshot: mock(async () => ({
        id: 'snapshot-1',
      })) as never,
      createOrGetGitHubAutomationRequest: createRequest as never,
      createGitHubOAuthBindingUrl: mock() as never,
      parseGitHubAutomationTarget: (
        await import('../../src/github-automation-target')
      ).parseGitHubAutomationTarget as never,
      parseLarkSdkMessage: parse as never,
    },
  );

  await ingress.handle({});

  expect(createMessage).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ githubAutomation: 'authorized' }),
  );
  expect(createRequest).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      larkMessageId: 'lark-message-automation-2',
      authorizationSnapshotId: 'snapshot-1',
      target: { kind: 'NEW_PULL_REQUEST' },
    }),
  );
  expect(client.replyStatusCard).toHaveBeenCalledWith(
    expect.anything(),
    { title: '请求已排队', text: '请求已受理并排队。', status: 'success' },
    expect.any(String),
  );
});

test('reserves the legacy route for a P2P GitHub target without queueing a task', async () => {
  const client = {
    react: mock(),
    reply: mock(),
    replyStatusCard: mock(async () => 'status-card-reply'),
    replyCard: mock(),
    start: mock(),
    close: mock(),
  };
  const createMessage = mock(async () => ({ kind: 'GITHUB_AUTOMATION' }));
  const request = mock();
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: client as never,
      githubAutomation: {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        permissionReader: { read: mock() } as never,
        oauthProvider: {} as never,
      },
    },
    {
      ...dependencies,
      authorizeInboundInvocation: mock(async () => ({
        source: 'feishu' as const,
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        memberRole: 'MEMBER',
        conversationKey: 'feishu:tenant_test:chat-direct:root',
        anchor: 'message' as const,
        instruction:
          'https://github.com/liaowenjie15/DeepAuto-Agent/pull/7 修复测试',
        sourceEventId: 'event-direct-github',
        receivedAt: '2026-12-10T00:00:00.000Z',
      })) as never,
      createOrGetLarkMessage: createMessage as never,
      getActiveGitHubIdentityBinding: mock() as never,
      createGitHubAuthorizationSnapshot: mock() as never,
      createOrGetGitHubAutomationRequest: request as never,
      createGitHubOAuthBindingUrl: mock() as never,
      parseGitHubAutomationTarget: (
        await import('../../src/github-automation-target')
      ).parseGitHubAutomationTarget as never,
      parseLarkSdkMessage: mock(() => ({
        invocation: {} as never,
        anchor: {
          appId: 'cli_test_app',
          tenantKey: 'tenant_test',
          chatId: 'chat-direct',
          messageId: 'om-direct-github',
        },
        chatType: 'p2p' as const,
        messageType: 'text' as const,
        mentionedBot: false,
        senderOpenId: 'ou_user',
      })) as never,
    },
  );

  await ingress.handle({});

  expect(createMessage).toHaveBeenCalledTimes(1);
  expect(createMessage).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ githubAutomation: 'reserve' }),
  );
  expect(request).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
});

test('does not admit a GitHub task outside the group allowlist', async () => {
  const client = {
    react: mock(),
    reply: mock(),
    replyStatusCard: mock(async () => 'status-card-reply'),
    replyCard: mock(),
    start: mock(),
    close: mock(),
  };
  const authorize = mock();
  const createMessage = mock();
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: client as never,
      githubAutomation: {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        permissionReader: { read: mock() } as never,
        oauthProvider: {} as never,
      },
    },
    {
      ...dependencies,
      authorizeInboundInvocation: authorize as never,
      createOrGetLarkMessage: createMessage as never,
      getActiveGitHubIdentityBinding: mock() as never,
      createGitHubAuthorizationSnapshot: mock() as never,
      createOrGetGitHubAutomationRequest: mock() as never,
      createGitHubOAuthBindingUrl: mock() as never,
      parseGitHubAutomationTarget: (
        await import('../../src/github-automation-target')
      ).parseGitHubAutomationTarget as never,
      parseLarkSdkMessage: mock(() => ({
        invocation: {} as never,
        anchor: {
          appId: 'cli_test_app',
          tenantKey: 'tenant_test',
          chatId: 'chat-other',
          messageId: 'om-other-github',
        },
        chatType: 'group' as const,
        messageType: 'text' as const,
        mentionedBot: true,
        senderOpenId: 'ou_user',
      })) as never,
    },
  );

  await ingress.handle({});

  expect(authorize).not.toHaveBeenCalled();
  expect(createMessage).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
});

test('returns stable rejection receipts for malformed first-phase group targets', async () => {
  const cases = [
    [
      '请修一下这个 PR',
      '请提供唯一的 GitHub PR URL，或唯一的仓库 URL 加上新 PR 任务说明。',
    ],
    [
      'https://github.com/liaowenjie15/DeepAuto-Agent/pull/1 https://github.com/liaowenjie15/DeepAuto-Agent/pull/2 修复',
      '请求中包含多个 GitHub URL，请只保留一个目标后重新提交。',
    ],
    [
      'https://github.com/other/repository 修复',
      '该目标仓库不在当前自动化范围内。',
    ],
    [
      'https://github.com/liaowenjie15/DeepAuto-Agent/issues/7 修复',
      'GitHub URL 无法定位到 PR 或仓库，请检查后重新提交。',
    ],
  ] as const;

  for (const [index, [instruction, receipt]] of cases.entries()) {
    const client = {
      react: mock(),
      reply: mock(async () => 'reply'),
      replyStatusCard: mock(async () => 'status-card-reply'),
      replyCard: mock(),
      start: mock(),
      close: mock(),
    };
    const createMessage = mock(async () => ({ kind: 'GITHUB_AUTOMATION' }));
    const request = mock();
    const eventId = `event-rejected-${index}`;
    const ingress = createLarkIngress(
      {} as never,
      {
        appId: 'cli_test_app',
        tenantKey: 'tenant_test',
        workspaceId: 'workspace-1',
        botOpenId: 'ou_bot',
        allowedGroupChatIds: ['chat-allowed'],
        client: client as never,
        githubAutomation: {
          repository: 'liaowenjie15/DeepAuto-Agent',
          repositoryId: '1423344804',
          permissionReader: { read: mock() } as never,
          oauthProvider: {} as never,
        },
      },
      {
        ...dependencies,
        authorizeInboundInvocation: mock(async () => ({
          source: 'feishu' as const,
          workspaceId: 'workspace-1',
          actorId: 'member-1',
          memberRole: 'MEMBER',
          conversationKey: 'feishu:tenant_test:chat-allowed:root',
          anchor: 'message' as const,
          instruction,
          sourceEventId: eventId,
          receivedAt: '2026-12-10T00:00:00.000Z',
        })) as never,
        createOrGetLarkMessage: createMessage as never,
        getActiveGitHubIdentityBinding: mock() as never,
        createGitHubAuthorizationSnapshot: mock() as never,
        createOrGetGitHubAutomationRequest: request as never,
        createGitHubOAuthBindingUrl: mock() as never,
        parseGitHubAutomationTarget: (
          await import('../../src/github-automation-target')
        ).parseGitHubAutomationTarget as never,
        parseLarkSdkMessage: mock(() => ({
          invocation: {} as never,
          anchor: {
            appId: 'cli_test_app',
            tenantKey: 'tenant_test',
            chatId: 'chat-allowed',
            messageId: `om-${eventId}`,
          },
          chatType: 'group' as const,
          messageType: 'text' as const,
          mentionedBot: true,
          senderOpenId: 'ou_user',
        })) as never,
      },
    );

    await ingress.handle({});

    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(createMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ githubAutomation: 'reserve' }),
    );
    expect(request).not.toHaveBeenCalled();
    expect(client.replyStatusCard).toHaveBeenCalledWith(
      expect.anything(),
      { title: '请求未受理', text: receipt, status: 'warning' },
      `github-automation:${eventId}:rejected`,
    );
  }
});

test('reserves the legacy route without queueing when the GitHub snapshot is denied', async () => {
  const client = {
    react: mock(),
    reply: mock(async () => 'reply'),
    replyStatusCard: mock(async () => 'status-card-reply'),
    replyCard: mock(),
    start: mock(),
    close: mock(),
  };
  const createMessage = mock(async () => ({ kind: 'GITHUB_AUTOMATION' }));
  const request = mock();
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: client as never,
      githubAutomation: {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        permissionReader: { read: mock() } as never,
        oauthProvider: {} as never,
      },
    },
    {
      ...dependencies,
      authorizeInboundInvocation: mock(async () => ({
        source: 'feishu' as const,
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        memberRole: 'MEMBER',
        conversationKey: 'feishu:tenant_test:chat-allowed:root',
        anchor: 'message' as const,
        instruction: 'https://github.com/liaowenjie15/DeepAuto-Agent 修复测试',
        sourceEventId: 'event-denied',
        receivedAt: '2026-12-10T00:00:00.000Z',
      })) as never,
      createOrGetLarkMessage: createMessage as never,
      getActiveGitHubIdentityBinding: mock(async () => ({
        id: 'binding-1',
      })) as never,
      createGitHubAuthorizationSnapshot: mock(async () => null) as never,
      createOrGetGitHubAutomationRequest: request as never,
      createGitHubOAuthBindingUrl: mock() as never,
      parseGitHubAutomationTarget: (
        await import('../../src/github-automation-target')
      ).parseGitHubAutomationTarget as never,
      parseLarkSdkMessage: mock(() => ({
        invocation: {} as never,
        anchor: {
          appId: 'cli_test_app',
          tenantKey: 'tenant_test',
          chatId: 'chat-allowed',
          messageId: 'om-denied',
        },
        chatType: 'group' as const,
        messageType: 'text' as const,
        mentionedBot: true,
        senderOpenId: 'ou_user',
      })) as never,
    },
  );

  await ingress.handle({});

  expect(createMessage).toHaveBeenCalledTimes(1);
  expect(createMessage).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ githubAutomation: 'reserve' }),
  );
  expect(request).not.toHaveBeenCalled();
  expect(client.replyStatusCard).toHaveBeenCalledWith(
    expect.anything(),
    {
      title: '权限校验未通过',
      text: '当前 GitHub 权限不足或身份校验失败，未创建任务。',
      status: 'error',
    },
    'github-automation:event-denied:denied',
  );
});

test('uses the idempotent acceptance receipt when a repeated message reuses its request', async () => {
  const client = {
    react: mock(),
    reply: mock(async () => 'reply'),
    replyStatusCard: mock(async () => 'status-card-reply'),
    replyCard: mock(),
    start: mock(),
    close: mock(),
  };
  let snapshot = 0;
  const createRequest = mock(async () => ({
    id: 'request-1',
    created: snapshot++ === 0,
  }));
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: client as never,
      githubAutomation: {
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        permissionReader: { read: mock() } as never,
        oauthProvider: {} as never,
      },
    },
    {
      ...dependencies,
      authorizeInboundInvocation: mock(async () => ({
        source: 'feishu' as const,
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        memberRole: 'MEMBER',
        conversationKey: 'feishu:tenant_test:chat-allowed:root',
        anchor: 'message' as const,
        instruction: 'https://github.com/liaowenjie15/DeepAuto-Agent 修复测试',
        sourceEventId: 'event-repeat',
        receivedAt: '2026-12-10T00:00:00.000Z',
      })) as never,
      createOrGetLarkMessage: mock(async () => ({
        invocationId: 'invocation-repeat',
        larkMessageId: 'message-repeat',
        kind: 'GITHUB_AUTOMATION',
      })) as never,
      getActiveGitHubIdentityBinding: mock(async () => ({
        id: 'binding-1',
      })) as never,
      createGitHubAuthorizationSnapshot: mock(async () => ({
        id: `snapshot-${snapshot + 1}`,
      })) as never,
      createOrGetGitHubAutomationRequest: createRequest as never,
      createGitHubOAuthBindingUrl: mock() as never,
      parseGitHubAutomationTarget: (
        await import('../../src/github-automation-target')
      ).parseGitHubAutomationTarget as never,
      parseLarkSdkMessage: mock(() => ({
        invocation: {} as never,
        anchor: {
          appId: 'cli_test_app',
          tenantKey: 'tenant_test',
          chatId: 'chat-allowed',
          messageId: 'om-repeat',
        },
        chatType: 'group' as const,
        messageType: 'text' as const,
        mentionedBot: true,
        senderOpenId: 'ou_user',
      })) as never,
    },
  );

  await ingress.handle({});
  await ingress.handle({});

  expect(createRequest).toHaveBeenCalledTimes(2);
  expect(client.replyStatusCard).toHaveBeenNthCalledWith(
    1,
    expect.anything(),
    { title: '请求已排队', text: '请求已受理并排队。', status: 'success' },
    'github-automation:event-repeat:accepted',
  );
  expect(client.replyStatusCard).toHaveBeenNthCalledWith(
    2,
    expect.anything(),
    { title: '请求已排队', text: '该请求已受理并排队。', status: 'success' },
    'github-automation:event-repeat:accepted',
  );
});

test('F01 配置问句时只标记试点群内明确提及且逐字命中的成员消息', async () => {
  const records: boolean[] = [];
  const text = 'Synthetic question';
  let actorId = 'pilot';
  const build = (enabled: boolean, restrict = true) =>
    createLarkIngress(
      {} as never,
      {
        appId: 'cli_test_app',
        tenantKey: 'tenant_test',
        workspaceId: 'workspace-1',
        botOpenId: 'ou_bot',
        allowedGroupChatIds: ['chat-allowed'],
        client: {} as never,
        codexPilot: enabled
          ? {
              memberId: 'pilot',
              groupChatId: 'chat-allowed',
              texts: restrict ? [text] : undefined,
            }
          : undefined,
      },
      {
        ...dependencies,
        parseLarkSdkMessage: parseFeishuEvent,
        authorizeInboundInvocation: async (_prisma, invocation) => ({
          ...invocation,
          actorId,
          memberRole: 'MEMBER',
        }),
        async createOrGetLarkMessage(_prisma, input) {
          records.push(Boolean(input.responder));
          return {
            invocationId: 'fixture',
            larkMessageId: input.anchor.messageId,
            kind: 'CHAT',
            created: true,
          };
        },
      },
    );
  await build(false).handle(feishuGroupMention('normal', text));
  const enabled = build(true);
  const plain = feishuGroupMention('plain', text);
  await enabled.handle({
    ...plain,
    message: {
      ...plain.message,
      mentions: [],
      content: JSON.stringify({ text }),
    },
  });
  expect(records).toEqual([false]);
  await enabled.handle(feishuGroupMention('admitted', text));
  await enabled.handle(feishuGroupMention('other-text', 'Other question'));
  actorId = 'other';
  await enabled.handle(feishuGroupMention('other-member', text));
  expect(records).toEqual([false, true, false, false]);
  actorId = 'pilot';
  const natural = build(true, false);
  await natural.handle(
    feishuGroupMention('open', '这个项目的队列重试为什么需要幂等？'),
  );
  expect(records.pop()).toBe(true);
  for (const instruction of [
    '请读取文档并分析接口',
    '请帮我创建一个飞书多维表格',
    '请读取 https://example.test/docx/synthetic',
    '/cancel',
    '分析仓库 看看当前代码',
    '查一下我昨天的聊天记录',
    '请联系 synthetic@example.test',
    '如何排查这个问题？'.repeat(130),
  ]) {
    await natural.handle(feishuGroupMention('reserved', instruction));
    expect(records.pop()).toBe(false);
  }
});

test('P2-B03/B05 private exact text and reserved commands keep their original routes', async () => {
  const exact = '合成问题';
  const longest = '问'.repeat(1_000);
  const reserved = [
    '/status',
    '/analyze 解释调用链',
    '/attachment',
    '/office-authorize',
    '办公保留文本',
  ];
  const admitted: string[] = [];
  const nonCodex: string[] = [];
  let active = true;
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: {} as never,
      codexPilot: {
        memberId: 'pilot',
        groupChatId: 'chat-allowed',
        texts: [exact, longest, ...reserved],
      },
      officeReservedTexts: ['办公保留文本'],
    },
    {
      ...dependencies,
      parseLarkSdkMessage: parseFeishuEvent,
      authorizeInboundInvocation: async (_prisma, invocation) =>
        active
          ? { ...invocation, actorId: 'pilot', memberRole: 'MEMBER' }
          : null,
      async createOrGetLarkMessage(_prisma, input) {
        const id = input.anchor.messageId;
        if (input.responder) admitted.push(id);
        else nonCodex.push(id);
        return {
          invocationId: id,
          larkMessageId: id,
          kind: 'CHAT',
          created: true,
        };
      },
    },
  );
  for (const [id, text] of [
    ['exact', exact],
    ['leading', ` ${exact}`],
    ['trailing', `${exact} `],
    ['different', '合成问答'],
    ['maximum', longest],
    ['longer', `${longest}问`],
  ] as const) {
    const direct = feishuGroupMention(id, text);
    await ingress.handle({
      ...direct,
      message: {
        ...direct.message,
        chat_id: 'chat-direct',
        chat_type: 'p2p',
        content: JSON.stringify({ text }),
        mentions: [],
      },
    });
  }
  for (const [index, text] of reserved.entries())
    await ingress.handle(feishuGroupMention(`reserved-${index}`, text));
  const outside = feishuGroupMention('outside', exact);
  await ingress.handle({
    ...outside,
    message: { ...outside.message, chat_id: 'other-group' },
  });
  active = false;
  await ingress.handle(feishuGroupMention('inactive', exact));
  expect(admitted).toEqual(['exact', 'maximum']);
  expect(nonCodex).toEqual([
    'leading',
    'trailing',
    'different',
    'longer',
    'reserved-0',
    'reserved-1',
  ]);
});

test('P2-B04/B06: a server-selected admission cannot silently change kind or repair an old route', async () => {
  const context = {
    authorized: {
      source: 'feishu',
      workspaceId: 'workspace',
      actorId: 'member',
      memberRole: 'MEMBER',
      conversationKey: 'conversation',
      anchor: 'message',
      instruction: '合成请求',
      sourceEventId: 'event',
      receivedAt: '2026-12-01T00:00:00.000Z',
    },
    anchor: {
      appId: 'app',
      tenantKey: 'tenant',
      chatId: 'chat',
      messageId: 'message',
    },
    senderOpenId: 'sender',
    chatType: 'p2p',
    idempotencyKey: 'fixture',
  } as const;
  const persist = mock<LarkIngressDependencies['createOrGetLarkMessage']>(
    async () => ({
      invocationId: 'original',
      larkMessageId: 'message',
      kind: 'CHAT',
      created: false,
    }),
  );
  const request = {
    operation: 'read',
    text: context.authorized.instruction,
    identity: 'user',
    url: 'https://sample.feishu.cn/docx/synthetic1',
  } as const;
  const officePilot = {
    memberId: 'member',
    groupChatId: 'oc_fixture',
    requests: [request],
  };
  const hash = officePolicyHash(officePilot, request);
  for (const invalid of [
    { kind: 'office', officePilot },
    { kind: 'office', officePolicyHash: hash },
    { kind: 'office', officePilot, officePolicyHash: '' },
    { kind: 'office', officePilot, officePolicyHash: 'invalid' },
    {
      kind: 'office',
      officePilot,
      officePolicyHash: officePolicyHash(officePilot, {
        ...request,
        url: 'https://sample.feishu.cn/docx/synthetic2',
      }),
    },
    { kind: 'qa' },
    { kind: 'qa', officePolicyHash: hash },
    { kind: 'qa', officePilot },
    { kind: 'other' },
  ]) {
    await expect(
      admitFeishuCodex(
        {} as never,
        { ...context, ...invalid } as AdmittedFeishuCodex,
        persist,
      ),
    ).rejects.toThrow('INVALID_FEISHU_CODEX_ADMISSION');
  }
  expect(persist).not.toHaveBeenCalled();
  expect(
    await admitFeishuCodex(
      offlineClient(),
      {
        ...context,
        kind: 'office',
        officePilot,
        officePolicyHash: hash,
      },
      persist,
    ),
  ).toEqual({ created: false, kind: 'CHAT', jobId: undefined });
  expect(persist.mock.calls[0]?.[1].codexFeishu).toEqual({
    idempotencyKey: 'fixture',
    officePolicyHash: hash,
  });
  expect(persist).toHaveBeenCalledTimes(1);
});

test('P2-B07: losing leadership or failing to persist an eligible message never falls through to legacy chat', async () => {
  const persist = mock<LarkIngressDependencies['createOrGetLarkMessage']>(
    async () => {
      throw new Error('synthetic DB failure');
    },
  );
  let leader = true;
  let loseLease = true;
  const ingress = createLarkIngress(
    {} as never,
    {
      appId: 'cli_test_app',
      tenantKey: 'tenant_test',
      workspaceId: 'workspace-1',
      botOpenId: 'ou_bot',
      allowedGroupChatIds: ['chat-allowed'],
      client: {} as never,
      codexPilot: {
        memberId: 'member',
        groupChatId: 'chat-allowed',
        texts: ['合成问题'],
      },
    },
    {
      ...dependencies,
      parseLarkSdkMessage: parseFeishuEvent,
      authorizeInboundInvocation: async (_prisma, invocation) => {
        if (loseLease) leader = false;
        return { ...invocation, actorId: 'member', memberRole: 'MEMBER' };
      },
      createOrGetLarkMessage: persist,
    },
    () => leader,
  );
  const event = feishuGroupMention('om-lease', '合成问题');
  await ingress.handle(event);
  expect(persist).not.toHaveBeenCalled();
  leader = true;
  loseLease = false;
  await expect(ingress.handle(event)).rejects.toThrow(
    'FEISHU_CODEX_ADMISSION_FAILED',
  );
  expect(persist).toHaveBeenCalledTimes(1);
  expect(persist.mock.calls[0]?.[1].responder).toBeDefined();

  persist.mockRejectedValueOnce(new LarkMessageAdmissionRejected());
  await ingress.handle(event);
  expect(persist).toHaveBeenCalledTimes(2);
  expect(persist.mock.calls[1]?.[1].responder).toBeDefined();
});

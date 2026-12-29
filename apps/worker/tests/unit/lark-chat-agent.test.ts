import { beforeEach, expect, mock, test } from 'bun:test';
import { MockLanguageModelV4 } from 'ai/test';
import type {
  LarkChatConfiguration,
  LarkChatInput,
} from '../../src/lark-chat-agent';

let accessToken: string | undefined;
let capturedInstructions = '';
let capturedPrompt = '';
let capturedToolNames: string[] = [];
let failAfterTool = false;
let interrupted = false;
let agentGenerateCount = 0;
let dataResult: unknown = { content: '私人文档正文' };
let auditFailureAction: string | undefined;
let wikiResolution: unknown = {
  node: { obj_type: 'docx', obj_token: 'doc123456' },
};

const dataExecute = mock(
  async (operation: { action: string; [key: string]: unknown }) =>
    operation.action === 'wiki.resolve'
      ? wikiResolution
      : operation.action === 'base.resolve'
        ? { items: [{ block_id: operation.tableId, type: 'table' }] }
        : operation.action === 'base.list'
          ? { items: [{ fields: { Name: '测试记录' } }] }
          : dataResult,
);
const getLarkUserAccessToken = mock(async () => accessToken);
const createLarkOAuthState = mock(async () => 'oauth-state');
const auditCreate = mock(async (input: { data: { action: string } }) => {
  if (input.data.action === auditFailureAction) {
    throw new Error('audit unavailable');
  }
});

const {
  authorizeLarkGroupBaseWrite,
  claimLarkToolWrite,
  finishLarkToolWrite,
  getLarkBaseFieldWriteCheckpoint,
  isLarkChatSupplementText,
  larkBaseCreateAction,
  larkBaseFieldCreateAction,
  larkDocumentPermissionScope,
} = await import('@deepauto/db');

const openSupplements = mock<
  typeof import('@deepauto/db').openLarkChatSupplements
>(async () => {});
const advanceSupplements = mock<
  typeof import('@deepauto/db').advanceLarkChatSupplements
>(async () => []);

mock.module('@deepauto/db', () => ({
  advanceLarkChatSupplements: advanceSupplements,
  authorizeLarkGroupBaseWrite,
  claimLarkToolWrite,
  consumeLarkWriteConfirmation: mock(),
  createLarkOAuthState,
  createLarkPullRequestJob: mock(),
  finishLarkToolWrite,
  getLarkBaseFieldWriteCheckpoint,
  getLarkUserAccessToken,
  getRetainedLarkOAuthScopes: mock(async () => []),
  isLarkChatSupplementText,
  larkBaseCreateAction,
  larkBaseFieldCreateAction,
  larkDocumentPermissionScope,
  openLarkChatSupplements: openSupplements,
  requestLarkWriteConfirmation: mock(),
}));

const { parseLarkSdkMessage } = await import('@deepauto/lark');

mock.module('@deepauto/lark', () => ({
  LarkDataHttpError: class extends Error {},
  LarkDataRejectedError: class extends Error {},
  createLarkDataClient: mock(() => ({ execute: dataExecute })),
  createLarkOAuthProvider: mock(() => ({
    authorizationUrl: () => 'https://open.feishu.cn/auth',
    refresh: mock(),
  })),
  larkDataScope: {
    'base.resolve': 'bitable:app:readonly',
    'base.list': 'bitable:app:readonly',
    'doc.read': 'docx:document:readonly',
    'wiki.resolve': 'wiki:wiki:readonly',
  },
  larkDataTarget: (operation: {
    documentId?: string;
    nodeToken?: string;
    appToken?: string;
    tableId?: string;
  }) =>
    operation.documentId ??
    operation.nodeToken ??
    `${operation.appToken ?? ''}/${operation.tableId ?? ''}`,
  parseLarkSdkMessage,
  requestForLarkDataOperation: mock(),
  resolvedBaseTableId: (result: unknown, requestedTableId: string) => {
    if (
      result &&
      typeof result === 'object' &&
      'items' in result &&
      Array.isArray(result.items) &&
      result.items.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          'block_id' in item &&
          'type' in item &&
          item.block_id === requestedTableId &&
          item.type === 'table',
      )
    ) {
      return requestedTableId;
    }
    return undefined;
  },
  resolvedWikiDocxDocumentId: (result: unknown) => {
    if (
      result &&
      typeof result === 'object' &&
      'node' in result &&
      result.node &&
      typeof result.node === 'object' &&
      'obj_type' in result.node &&
      'obj_token' in result.node &&
      result.node.obj_type === 'docx' &&
      typeof result.node.obj_token === 'string'
    ) {
      return result.node.obj_token;
    }
    return undefined;
  },
}));

// 保留 SDK 的真实步骤循环，只替换模型适配器，以覆盖单步文字回答后的追加。
const model = new MockLanguageModelV4({
  doGenerate: async ({ prompt, tools }) => {
    agentGenerateCount += 1;
    capturedInstructions = JSON.stringify(
      prompt.filter(({ role }) => role === 'system'),
    );
    capturedPrompt = JSON.stringify(
      prompt.filter(({ role }) => role === 'user'),
    );
    capturedToolNames = tools?.map(({ name }) => name) ?? [];
    if (failAfterTool) throw new Error('model final response failed');
    return {
      content: [
        {
          type: 'text',
          text: agentGenerateCount === 1 ? '模型摘要' : '合并回答',
        },
      ],
      finishReason: {
        unified: interrupted ? 'interrupted' : 'stop',
        raw: undefined,
      },
      usage: {
        inputTokens: {
          total: 10,
          noCache: 10,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: { total: 5, text: 5, reasoning: undefined },
      },
      warnings: [],
    };
  },
});

mock.module('@ai-sdk/openai', () => ({
  createOpenAI: mock(() => () => model),
}));

const { runLarkChatAgent } = await import('../../src/lark-chat-agent');

const configuration: LarkChatConfiguration = {
  appId: 'cli_test_app',
  appSecret: 'test-secret',
  tenantKey: 'tenant_test',
  workspaceId: 'workspace-1',
  repositoryId: 'repository-1',
  redirectUri: 'https://example.test/callback',
  cipher: {} as LarkChatConfiguration['cipher'],
  responsesUrl: 'https://model.example.test/v1/responses',
  apiKey: 'test-api-key',
  model: 'test-model',
  botResourceTokens: [],
};

const input: LarkChatInput = {
  invocationId: 'invocation-1',
  workspaceId: 'workspace-1',
  actorId: 'member-1',
  senderOpenId: 'ou_user',
  conversationKey: 'feishu:tenant_test:chat-1:direct',
  chatType: 'p2p',
  instruction: '请阅读 doc123456 并总结。',
  legacyPullRequestAllowed: true,
};

const prisma = {
  $queryRaw: mock(async () => []),
  workspaceMember: { findFirst: mock(async () => ({ id: 'member-1' })) },
  larkUserConnection: { findUnique: mock(async () => null) },
  auditEvent: { create: auditCreate },
} as never;

beforeEach(() => {
  accessToken = 'user-access-token';
  capturedInstructions = '';
  capturedPrompt = '';
  capturedToolNames = [];
  failAfterTool = false;
  interrupted = false;
  agentGenerateCount = 0;
  model.doGenerateCalls.length = 0;
  openSupplements.mockClear();
  advanceSupplements.mockReset();
  advanceSupplements.mockResolvedValue([]);
  dataResult = { content: '私人文档正文' };
  auditFailureAction = undefined;
  wikiResolution = { node: { obj_type: 'docx', obj_token: 'doc123456' } };
  dataExecute.mockClear();
  getLarkUserAccessToken.mockClear();
  createLarkOAuthState.mockClear();
  auditCreate.mockClear();
});

test('群聊和私聊按入站顺序合并多条补充，只有下一步回答完成才确认，整个过程不提供工具', async () => {
  for (const chatType of ['group', 'p2p'] as const) {
    const start = model.doGenerateCalls.length;
    advanceSupplements.mockResolvedValueOnce([
      { id: 'first', instruction: '本金一千元' },
      { id: 'second', instruction: '请用表格展示' },
    ]);
    const result = await runLarkChatAgent(
      prisma,
      {
        ...configuration,
        allowedGroupChatIds: ['chat-1'],
      },
      { ...input, chatType, chatId: 'chat-1', instruction: '解释一下复利' },
    );
    expect(result.text).toBe('合并回答');
    expect(model.doGenerateCalls).toHaveLength(start + 2);
    expect(openSupplements.mock.calls.at(-1)?.[1]).toMatchObject({
      chatType,
      invocationId: input.invocationId,
      actorId: input.actorId,
    });
    expect(
      advanceSupplements.mock.calls.slice(-2).map((call) => call[2].consumed),
    ).toEqual([[], ['first', 'second']]);
    expect(JSON.stringify(model.doGenerateCalls[start]?.prompt)).not.toContain(
      '本金一千元',
    );
    expect(capturedPrompt).toContain('解释一下复利');
    expect(capturedPrompt).toContain('本金一千元');
    expect(capturedPrompt).toContain('请用表格展示');
    expect(capturedPrompt.indexOf('本金一千元')).toBeLessThan(
      capturedPrompt.indexOf('请用表格展示'),
    );
    for (const call of model.doGenerateCalls.slice(start))
      expect(call.tools ?? []).toHaveLength(0);
  }
});

test('持续追加沿用五步预算，最后一步只确认消费，不再取件', async () => {
  let next = 0;
  advanceSupplements.mockImplementation(async (_db, _scope, step) =>
    step.canContinue
      ? [{ id: String(++next), instruction: '补充合成示例' }]
      : [],
  );
  await runLarkChatAgent(prisma, configuration, {
    ...input,
    chatId: 'chat-1',
    instruction: '解释一下复利',
  });
  expect(agentGenerateCount).toBe(5);
  expect(next).toBe(4);
  expect(advanceSupplements.mock.calls.at(-1)?.[2]).toEqual({
    consumed: ['4'],
    canContinue: false,
  });
});

test('模型已收到补充但请求失败时不确认消费，数据库回调错误也不能被 SDK 当成成功', async () => {
  const question = { ...input, chatId: 'chat-1', instruction: '解释一下复利' };
  advanceSupplements.mockImplementationOnce(async () => {
    failAfterTool = true;
    return [{ id: 'pending', instruction: '请举例' }];
  });
  await expect(
    runLarkChatAgent(prisma, configuration, question),
  ).rejects.toThrow('model final response failed');
  expect(
    advanceSupplements.mock.calls.some((call) => call[2].consumed?.length),
  ).toBe(false);
  expect(advanceSupplements.mock.calls.at(-1)?.[2]).toEqual({
    notDelivered: [],
    canContinue: false,
  });
  failAfterTool = false;
  advanceSupplements.mockRejectedValueOnce(
    new Error('supplement audit failed'),
  );
  await expect(
    runLarkChatAgent(prisma, configuration, question),
  ).rejects.toThrow('supplement audit failed');
});

test('模型补答中断时不能把草稿当成最终答案或确认消费', async () => {
  advanceSupplements.mockImplementationOnce(async () => {
    interrupted = true;
    return [{ id: 'partial', instruction: '请举例' }];
  });
  await expect(
    runLarkChatAgent(prisma, configuration, {
      ...input,
      chatId: 'chat-1',
      instruction: '解释一下复利',
    }),
  ).rejects.toThrow('LARK_CHAT_ANSWER_INCOMPLETE');
  expect(advanceSupplements.mock.calls.at(-1)?.[2]).toEqual({
    consumed: [],
    canContinue: false,
  });
});

test('私人文档结果与显式代码操作不会开放补充窗口', async () => {
  await runLarkChatAgent(prisma, configuration, { ...input, chatId: 'chat-1' });
  await runLarkChatAgent(prisma, configuration, {
    ...input,
    chatId: 'chat-1',
    instruction: '帮我创建 PR',
  });
  expect(openSupplements).not.toHaveBeenCalled();
  expect(capturedToolNames).toContain('openPullRequest');
});

test('leaves group PR admission to the Gateway when GitHub automation is enabled', async () => {
  const groupInput: LarkChatInput = {
    ...input,
    chatType: 'group',
    instruction: '这里讨论一下代码怎么改。',
  };
  await runLarkChatAgent(prisma, configuration, groupInput);
  expect(capturedToolNames).toContain('openPullRequest');

  await runLarkChatAgent(prisma, configuration, {
    ...groupInput,
    legacyPullRequestAllowed: false,
  });
  expect(capturedToolNames).not.toContain('openPullRequest');
});

test('supplies an authorized private read result to the configured model', async () => {
  const result = await runLarkChatAgent(prisma, configuration, input);

  expect(capturedPrompt).toContain('[已授权资源的只读结果');
  expect(capturedPrompt).toContain('私人文档正文');
  expect(capturedInstructions).toContain('configured upstream model');
  expect(capturedInstructions).toContain('Do not reproduce');
  expect(capturedToolNames).not.toContain('readDocument');
  expect(capturedToolNames).not.toContain('listBaseRecords');
  expect(result).toEqual({ text: '模型摘要', waitingPr: false });
  expect(dataExecute).toHaveBeenCalledTimes(1);
});

test('a v1 conversation message cannot fall back to ordinary model execution when disabled', async () => {
  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction: '实现代码功能，按之前方案做',
    conversationProtocol: true,
  });
  expect(result.text).toContain('功能当前已关闭');
  expect(agentGenerateCount).toBe(0);
  expect(dataExecute).not.toHaveBeenCalled();
});

test.each([
  '不要读取这份文档 https://example.feishu.cn/docx/doc123456',
  '请不要自动读取这份文档 https://example.feishu.cn/docx/doc123456',
  'Do not read this document https://example.feishu.cn/docx/doc123456',
  'Please do not automatically read this document https://example.feishu.cn/docx/doc123456',
])('does not fetch a resource when the request negates reading: %s', async (instruction) => {
  await runLarkChatAgent(prisma, configuration, { ...input, instruction });
  expect(dataExecute).not.toHaveBeenCalled();
  expect(capturedPrompt).not.toContain('私人文档正文');
});

test('does not fetch private content without an authorized user token', async () => {
  accessToken = undefined;

  const result = await runLarkChatAgent(prisma, configuration, input);

  expect(dataExecute).not.toHaveBeenCalled();
  expect(agentGenerateCount).toBe(0);
  expect(createLarkOAuthState).toHaveBeenCalledTimes(1);
  expect(result.text).toContain('请先完成飞书授权');
});

test('does not call the model when a read request omits a document identifier', async () => {
  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction: '请读取并总结这个文档。',
  });

  expect(result.text).toContain('documentId=');
  expect(agentGenerateCount).toBe(0);
  expect(dataExecute).not.toHaveBeenCalled();
});

test('does not re-read an authorized document when the model response fails', async () => {
  accessToken = 'user-access-token';
  failAfterTool = true;

  await expect(runLarkChatAgent(prisma, configuration, input)).rejects.toThrow(
    'model final response failed',
  );
  expect(dataExecute).toHaveBeenCalledTimes(1);
  expect(capturedPrompt).toContain('私人文档正文');
});

test('supplies the explicitly named Base table records to the model', async () => {
  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction:
      '请只读取并概括 https://example.feishu.cn/base/base12345?table=tbl123456 中的数据。',
  });

  expect(result).toEqual({
    text: '模型摘要',
    waitingPr: false,
    ephemeralReply: true,
  });
  expect(dataExecute.mock.calls[0]?.[0]).toEqual({
    action: 'base.resolve',
    appToken: 'base12345',
    tableId: 'tbl123456',
  });
  expect(dataExecute).toHaveBeenCalledWith(
    { action: 'base.list', appToken: 'base12345', tableId: 'tbl123456' },
    { userAccessToken: 'user-access-token' },
  );
  expect(capturedPrompt).toContain('测试记录');
});

test('directs an authorized group Base request to private chat without calling data or model tools', async () => {
  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    chatType: 'group',
    instruction:
      '@_user_1 帮我分析这个多维表格 https://example.feishu.cn/base/base12345?table=tbl123456',
  });
  expect(result.text).toContain('请在私聊');
  expect(result.text).not.toContain('base12345');
  expect(dataExecute).not.toHaveBeenCalled();
  expect(agentGenerateCount).toBe(0);
});

test.each([
  [
    '给这张表新增一个叫「验收备注」的文本字段 https://example.feishu.cn/base/pilotBase123?table=tblPilot123&view=vew123',
    '工作区操作员和管理员',
  ],
  [
    '给「动态回执验收」新增一个叫「验收备注」的文本字段',
    '工作区操作员和管理员',
  ],
  ['给「动态回执验收」只给一个新增字段的方案', '完整指令'],
  ['不要给这张表新增一个叫「验收备注」的文本字段', '完整指令'],
  ['新增一个叫「验收备注」的文本字段', '所属 Base'],
])('keeps pilot field replies in the current thread: %s', async (instruction, reply) => {
  const result = await runLarkChatAgent(
    prisma,
    {
      ...configuration,
      allowedGroupChatIds: ['chat-1'],
      baseCliPilot: { profile: 'bot', chatId: 'chat-1' },
    },
    { ...input, instruction, chatType: 'group', chatId: 'chat-1' },
  );
  expect(result.text).toContain(reply);
  expect(result.waitingPr).toBe(false);
  expect(getLarkUserAccessToken).not.toHaveBeenCalled();
  expect(agentGenerateCount).toBe(0);
});

test.each([
  '请新建一个名为「项目周报」的多维表格',
  '帮我做个项目跟踪多维表格',
])('routes Base creation in the configured group through the pilot role check: %s', async (instruction) => {
  const pilotConfiguration: LarkChatConfiguration = {
    ...configuration,
    allowedGroupChatIds: ['chat-1', 'chat-2'],
    baseCliPilot: { profile: 'deepauto-test', chatId: 'chat-1' },
  };
  const request: LarkChatInput = {
    ...input,
    chatType: 'group',
    chatId: 'chat-1',
    instruction,
  };
  const pilot = await runLarkChatAgent(prisma, pilotConfiguration, request);
  expect(pilot.text).toContain('已授权的工作区操作员和管理员');
  const otherGroup = await runLarkChatAgent(prisma, pilotConfiguration, {
    ...request,
    chatId: 'chat-2',
  });
  expect(otherGroup.text).toContain('请在私聊');
  const disabled = await runLarkChatAgent(prisma, configuration, request);
  expect(disabled.text).toContain('请在私聊');
  expect(agentGenerateCount).toBe(0);
  expect(dataExecute).not.toHaveBeenCalled();
});

test('creates an OAuth authorization link only in an authorized private chat', async () => {
  const pilot: LarkChatConfiguration = {
    ...configuration,
    allowedGroupChatIds: ['chat-1'],
    baseCliPilot: {
      profile: 'bot',
      chatId: 'chat-1',
      fieldTable: {
        appToken: 'pilotBase123',
        tableId: 'tblPilot123',
        url: 'https://example.feishu.cn/base/pilotBase123?table=tblPilot123',
      },
    },
  };
  const authorize = {
    ...input,
    instruction: '授权新增字段',
    chatId: 'chat-1',
    conversationProtocol: true,
  };
  await runLarkChatAgent(prisma, pilot, { ...authorize, chatType: 'group' });
  expect(createLarkOAuthState).not.toHaveBeenCalled();

  const findMember = mock(async () => ({ id: 'member-1' }));
  const privatePrisma = {
    larkMessage: { findFirst: mock(async () => ({ id: 'message-1' })) },
    workspaceMember: { findFirst: findMember },
  } as never;
  const reply = await runLarkChatAgent(privatePrisma, pilot, authorize);
  expect(reply.text).toContain('https://open.feishu.cn/auth');
  expect(reply.ephemeralReply).toBe(true);
  expect(findMember).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ role: { in: ['OPERATOR', 'ADMIN'] } }),
    }),
  );
  expect(createLarkOAuthState).toHaveBeenCalledWith(privatePrisma, {
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    appId: configuration.appId,
    expectedOpenId: input.senderOpenId,
    tenantKey: configuration.tenantKey,
    scopes: [larkDocumentPermissionScope, 'offline_access'],
  });
});

test.each([
  '先给我一个多维表格的方案',
  '先给我一个多维表格的建表方案，说明新建后需要哪些字段',
  '先给我一个多维表格的建表方案，说明应添加哪些字段',
])('answers a plan-only Base request in the pilot group: %s', async (instruction) => {
  const pilotConfiguration: LarkChatConfiguration = {
    ...configuration,
    allowedGroupChatIds: ['chat-1'],
    baseCliPilot: { profile: 'deepauto-test', chatId: 'chat-1' },
  };
  const result = await runLarkChatAgent(prisma, pilotConfiguration, {
    ...input,
    chatType: 'group',
    chatId: 'chat-1',
    instruction,
  });
  expect(result).toEqual({
    text:
      '可以先用一张数据表，确定每一行要记录什么。以项目跟踪为例，每行记录一个项目，' +
      '设置「项目名称」「负责人」「状态」「截止日期」四个字段。先填几条样例，再按状态分组，确认是否满足跟踪需求。',
    waitingPr: false,
  });
  expect(agentGenerateCount).toBe(0);
  expect(dataExecute).not.toHaveBeenCalled();
});

test('does not read a Base table when the current URL cannot resolve it', async () => {
  dataExecute.mockImplementationOnce(async () => ({ items: [] }));

  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction:
      '请只读取并概括 https://example.feishu.cn/base/base12345?table=tbl123456 中的数据。',
  });

  expect(result.text).toContain('无法安全确认');
  expect(dataExecute).toHaveBeenCalledTimes(1);
  expect(agentGenerateCount).toBe(0);
});

test('does not read a Base table without its explicit table identifier', async () => {
  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction: '请读取 https://example.feishu.cn/base/base12345 的数据。',
  });

  expect(result.text).toContain('table=');
  expect(dataExecute).not.toHaveBeenCalled();
  expect(agentGenerateCount).toBe(0);
});

test('audits a failed Base HTTP request with only its status code', async () => {
  const error = Object.assign(new Error('Lark data request failed'), {
    name: 'LarkDataHttp',
    status: 403,
  });
  dataExecute.mockRejectedValueOnce(error);

  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction:
      '请只读取并概括 https://example.feishu.cn/base/base12345?table=tbl123456 中的数据。',
  });

  expect(result.text).toContain('could not be read');
  expect(agentGenerateCount).toBe(0);
  expect(auditCreate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        action: 'lark.tool_read_failed',
        metadata: expect.objectContaining({ category: 'provider_http_403' }),
      }),
    }),
  );
  expect(JSON.stringify(auditCreate.mock.calls)).not.toContain(
    'Lark data request failed',
  );
});

test('does not read multiple resources from one message', async () => {
  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction:
      '请读取 https://example.feishu.cn/docx/doc123456 和 https://example.feishu.cn/docx/doc654321。',
  });

  expect(result.text).toContain('一次只能读取');
  expect(dataExecute).not.toHaveBeenCalled();
  expect(agentGenerateCount).toBe(0);
});

test('does not use an approved bot resource when user OAuth is unavailable', async () => {
  accessToken = undefined;

  const result = await runLarkChatAgent(
    prisma,
    { ...configuration, botResourceTokens: ['doc123456'] },
    input,
  );

  expect(dataExecute).not.toHaveBeenCalled();
  expect(agentGenerateCount).toBe(0);
  expect(result.text).toContain('请先完成飞书授权');
});

test('does not truncate an oversized result into the model prompt', async () => {
  dataResult = { content: 'x'.repeat(100 * 1024) };

  const result = await runLarkChatAgent(prisma, configuration, input);

  expect(result.text).toContain('too large');
  expect(agentGenerateCount).toBe(0);
  expect(capturedPrompt).toBe('');
});

test('does not use a read result when its success audit cannot be stored', async () => {
  auditFailureAction = 'lark.tool_read_succeeded';

  const result = await runLarkChatAgent(prisma, configuration, input);

  expect(result.text).toContain('could not be audited safely');
  expect(agentGenerateCount).toBe(0);
  expect(capturedPrompt).toBe('');
  expect(JSON.stringify(auditCreate.mock.calls)).not.toContain('私人文档正文');
});

test('resolves an authorized Wiki node before reading its Docx content', async () => {
  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction: '请阅读 https://example.feishu.cn/wiki/wiki12345 并总结。',
  });

  expect(result).toEqual({ text: '模型摘要', waitingPr: false });
  expect(dataExecute).toHaveBeenCalledTimes(2);
  expect(dataExecute.mock.calls[0]?.[0]).toEqual({
    action: 'wiki.resolve',
    nodeToken: 'wiki12345',
  });
  expect(dataExecute.mock.calls[1]?.[0]).toEqual({
    action: 'doc.read',
    documentId: 'doc123456',
  });
  expect(capturedPrompt).toContain('[已授权资源的只读结果');
});

test('creates one combined authorization request before resolving a Wiki node', async () => {
  accessToken = undefined;

  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction: '请阅读 https://example.feishu.cn/wiki/wiki12345 并总结。',
  });

  expect(dataExecute).not.toHaveBeenCalled();
  expect(agentGenerateCount).toBe(0);
  expect(createLarkOAuthState).toHaveBeenCalledWith(
    prisma,
    expect.objectContaining({
      appId: configuration.appId,
      expectedOpenId: input.senderOpenId,
      scopes: [
        'wiki:wiki:readonly',
        'docx:document:readonly',
        'offline_access',
      ],
    }),
  );
  expect(result.text).toContain('请先完成飞书授权');
});

test('does not read Docx content or call the model for a non-Docx Wiki node', async () => {
  wikiResolution = { node: { obj_type: 'sheet', obj_token: 'sheet12345' } };

  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction: '请阅读 https://example.feishu.cn/wiki/wiki12345 并总结。',
  });

  expect(dataExecute).toHaveBeenCalledTimes(1);
  expect(agentGenerateCount).toBe(0);
  expect(result.text).toContain('不是可读取的 Docx 文档');
});

test('fails closed when a Wiki resolver response is invalid', async () => {
  wikiResolution = { node: { obj_type: 'docx' } };

  const result = await runLarkChatAgent(prisma, configuration, {
    ...input,
    instruction: '请阅读 https://example.feishu.cn/wiki/wiki12345 并总结。',
  });

  expect(dataExecute).toHaveBeenCalledTimes(1);
  expect(agentGenerateCount).toBe(0);
  expect(result.text).toContain('不是可读取的 Docx 文档');
});

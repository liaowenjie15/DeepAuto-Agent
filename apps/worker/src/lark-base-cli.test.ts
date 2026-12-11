import { expect, mock, test } from 'bun:test';
import { handleLarkBaseCli, type LarkBaseCliPilot } from './lark-base-cli';
import type { LarkChatConfiguration, LarkChatInput } from './lark-chat-agent';

const pilot = {
  profile: 'deepauto-test',
  chatId: 'chat-test',
  folderToken: 'fixture-folder',
};
const configuration: LarkChatConfiguration = {
  appId: 'cli_test_app',
  appSecret: 'fixture',
  tenantKey: 'tenant-test',
  workspaceId: 'workspace-test',
  repositoryId: 'repository-test',
  allowedGroupChatIds: [pilot.chatId],
  redirectUri: 'https://example.test/callback',
  cipher: { encrypt: (value) => value, decrypt: (value) => value },
  responsesUrl: 'https://example.test/v1/responses',
  apiKey: 'fixture',
  model: 'fixture',
  botResourceTokens: [],
};
const input: LarkChatInput = {
  invocationId: 'invocation-test',
  workspaceId: configuration.workspaceId,
  actorId: 'member-test',
  senderOpenId: 'ou_test',
  conversationKey: 'thread-test',
  chatType: 'group',
  chatId: pilot.chatId,
  instruction: '请新建一个名为「项目周报」的飞书多维表格',
  legacyPullRequestAllowed: false,
};

const link = 'https://example.feishu.cn/base/base123456';
const profile = {
  appId: configuration.appId,
  brand: 'feishu',
  profileSource: 'flag',
  users: '(no logged-in users)',
};

type Receipt = { code: number | null; stdout: string; stderr: string };
function created(url: string | null = link): Receipt {
  return {
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      ok: true,
      identity: 'bot',
      data: {
        created: true,
        base: { base_token: 'base123456', ...(url && { url }) },
        permission_grant: { status: 'skipped' },
      },
    }),
  };
}

function baseMetadata(docToken = 'base123456'): Receipt {
  return {
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      ok: true,
      identity: 'bot',
      data: {
        metas: [{ doc_token: docToken, doc_type: 'bitable', url: link }],
      },
    }),
  };
}

function fixture() {
  let role = 'OPERATOR';
  const keys = new Set<string>();
  const readScope = async (query: { values: unknown[]; text: string }) => {
    expect(query.values).toEqual([
      input.invocationId,
      configuration.workspaceId,
      input.actorId,
      input.conversationKey,
      configuration.appId,
      configuration.tenantKey,
      pilot.chatId,
      input.senderOpenId,
    ]);
    expect(query.text).toContain('"processingState" = \'CLAIMED\'');
    expect(query.text).toContain("\"role\" IN ('OPERATOR', 'ADMIN')");
    return ['OPERATOR', 'ADMIN'].includes(role) ? [{ id: 'message-test' }] : [];
  };
  const create = mock(async ({ data }: { data: { operationKey: string } }) => {
    if (keys.has(data.operationKey))
      throw Object.assign(new Error('duplicate operation'), { code: 'P2002' });
    keys.add(data.operationKey);
    return { id: 'operation-test' };
  });
  const update = mock(async (_input: unknown) => ({}));
  const audit = mock(async (_input: unknown) => ({}));
  const transaction = {
    $queryRaw: async (query: Parameters<typeof readScope>[0]) => {
      expect(query.text).toContain('FOR SHARE OF message, member');
      return readScope(query);
    },
    larkToolOperation: {
      create,
      findFirst: async () => ({
        id: 'operation-test',
        action: 'base.app.create',
        invocationId: input.invocationId,
      }),
      update,
    },
    auditEvent: { create: audit },
  };
  const prisma = {
    ...transaction,
    $queryRaw: readScope,
    $transaction: (fn: (tx: typeof transaction) => unknown) => fn(transaction),
  } as never;
  const extractIntent = mock(
    async (): Promise<{
      intent: 'create' | 'consult' | 'clarify';
      name: string | null;
    }> => ({ intent: 'create', name: '项目周报' }),
  );
  const inspect = mock(
    async (): Promise<Receipt> => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify(profile),
    }),
  );
  const write = mock(async (_args: string[]): Promise<Receipt> => created());
  const lookup = mock(
    async (_args: string[]): Promise<Receipt> => ({
      code: null,
      stdout: '',
      stderr: '',
    }),
  );
  const run = (request = input, options: LarkBaseCliPilot = pilot) =>
    handleLarkBaseCli(prisma, configuration, request, options, {
      extractIntent,
      runCli: (args) => {
        if (args[1] === 'config') return inspect();
        if (args[1] === 'drive') return lookup(args);
        return write(args);
      },
    });
  return {
    run,
    extractIntent,
    inspect,
    write,
    lookup,
    create,
    update,
    audit,
    setRole(value: string) {
      role = value;
    },
  };
}

test('creates once with bot identity and the default table, then reports pending access', async () => {
  const { run, write, lookup, audit, update } = fixture();
  write.mockImplementationOnce(async () => {
    expect(audit).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'lark.tool_write_claimed' }),
    });
    return created();
  });
  expect(await run()).toBe(
    '已创建飞书多维表格「项目周报」，访问权限待确认。\n' + link,
  );
  expect(write).toHaveBeenCalledWith([
    '--profile=deepauto-test',
    'base',
    '+base-create',
    '--as',
    'bot',
    '--name=项目周报',
    '--folder-token=fixture-folder',
  ]);
  expect(write).toHaveBeenCalledTimes(1);
  expect(lookup).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledWith({
    where: { id: 'operation-test' },
    data: expect.objectContaining({ state: 'SUCCEEDED' }),
  });
});

test('returns the Base link as confirmed when the pilot folder permissions are verified', async () => {
  const { run } = fixture();
  const result = await run(input, { ...pilot, folderEditorsVerified: true });
  expect(result).toBe('已创建飞书多维表格「项目周报」。\n' + link);
});

test('does not return a URL that fails to match the created Base', async () => {
  const { run, write, lookup } = fixture();
  write.mockImplementationOnce(async () =>
    created('https://example.feishu.cn/base/unrelated123'),
  );
  lookup.mockResolvedValueOnce(baseMetadata('unrelated123'));
  const result = await run(input, { ...pilot, folderEditorsVerified: true });
  expect(result).toContain('访问权限待确认');
  expect(result).not.toContain('https://');
});

test('queries the new Base metadata once when a successful receipt only contains app_token', async () => {
  const { run, write, lookup, update } = fixture();
  write.mockResolvedValueOnce({
    code: 0,
    stderr: '',
    stdout: JSON.stringify({
      ok: true,
      identity: 'bot',
      data: {
        created: true,
        base: { app_token: 'base123456', name: '项目周报' },
      },
    }),
  });
  lookup.mockResolvedValueOnce(baseMetadata());
  expect(await run()).toBe(
    '已创建飞书多维表格「项目周报」，访问权限待确认。\n' + link,
  );
  expect(lookup).toHaveBeenCalledWith([
    '--profile=deepauto-test',
    'drive',
    'metas',
    'batch_query',
    '--as',
    'bot',
    '--data={"request_docs":[{"doc_token":"base123456","doc_type":"bitable"}],"with_url":true}',
  ]);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith({
    where: { id: 'operation-test' },
    data: expect.objectContaining({ state: 'SUCCEEDED' }),
  });
});

test('keeps the successful creation receipt if link recovery fails', async () => {
  const { run, write, lookup, update } = fixture();
  write.mockResolvedValueOnce(created(null));
  expect(await run()).toBe(
    '已创建飞书多维表格「项目周报」，访问权限待确认。\n暂未取到可核对的 Base 链接。',
  );
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith({
    where: { id: 'operation-test' },
    data: expect.objectContaining({ state: 'SUCCEEDED' }),
  });
});

test('identifies the app permission blocking link recovery without repeating creation', async () => {
  const { run, write, lookup } = fixture();
  write.mockResolvedValueOnce(created(null));
  lookup.mockResolvedValueOnce({
    code: 3,
    stdout: '',
    stderr: JSON.stringify({
      ok: false,
      identity: 'bot',
      error: { type: 'authorization', subtype: 'missing_scope' },
    }),
  });
  const result = await run();
  expect(result).toContain('已创建飞书多维表格');
  expect(result).toContain('drive:drive.metadata:readonly');
  expect(write).toHaveBeenCalledTimes(1);
});

test.each([
  '多维表格怎么新建',
  '多维表格怎么建？',
])('answers Base creation consultations with steps: %s', async (instruction) => {
  const { run, extractIntent, inspect, write } = fixture();
  const result = await run({ ...input, instruction });
  expect(result).toContain('在飞书云空间点击「新建」→「多维表格」');
  expect(result).toContain('一张默认数据表');
  expect(extractIntent).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('answers a plan-first request without creating the Base mentioned later', async () => {
  const { run, extractIntent, inspect, write } = fixture();
  const result = await run({
    ...input,
    instruction: '请先给方案，之后再创建「项目周报」多维表格',
  });
  expect(result).toContain('每行记录一个项目');
  expect(result).toContain('「项目名称」「负责人」「状态」「截止日期」');
  expect(extractIntent).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('blocks a creation example before a model can classify it as a write', async () => {
  const { run, extractIntent, inspect, write } = fixture();
  const text = await run({
    ...input,
    instruction: '新建一个名为「项目周报」的多维表格只是举例',
  });
  expect(text).toContain('在飞书云空间点击「新建」→「多维表格」');
  expect(extractIntent).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('creates a named Base from a colloquial request', async () => {
  const { run, extractIntent, write } = fixture();
  extractIntent.mockResolvedValueOnce({ intent: 'create', name: '项目跟踪' });
  expect(
    await run({ ...input, instruction: '帮我做个项目跟踪多维表格' }),
  ).toContain('已创建飞书多维表格「项目跟踪」');
  expect(write).toHaveBeenCalledWith(
    expect.arrayContaining(['--name=项目跟踪']),
  );
});

test.each([
  '请别创建「项目周报」多维表格',
  '请在项目周报多维表格创建一条记录',
  '请新建一个飞书多维表格',
])('requires explicit creation of a new Base with a name: %s', async (instruction) => {
  const { run, inspect, write, create } = fixture();
  await run({ ...input, instruction });
  expect(inspect).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('requires model output to classify the current request as creation', async () => {
  const { run, extractIntent, write, create } = fixture();
  extractIntent.mockResolvedValueOnce({ intent: 'clarify', name: '项目周报' });
  expect(await run()).toContain('请明确提供');
  expect(create).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('answers a model-classified consultation without reaching the CLI', async () => {
  const { run, extractIntent, inspect, write } = fixture();
  extractIntent.mockResolvedValueOnce({ intent: 'consult', name: null });
  expect(await run()).toContain('在飞书云空间点击「新建」→「多维表格」');
  expect(inspect).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('rejects an unauthorized member before model or CLI work', async () => {
  const { run, setRole, extractIntent, inspect, write } = fixture();
  setRole('MEMBER');
  expect(await run()).toContain('工作区操作员和管理员');
  expect(extractIntent).not.toHaveBeenCalled();
  expect(inspect).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('rechecks the role when claiming the write', async () => {
  const { run, setRole, inspect, write, create } = fixture();
  inspect.mockImplementationOnce(async () => {
    setRole('MEMBER');
    return { stdout: JSON.stringify(profile), stderr: '', code: 0 };
  });
  expect(await run()).toContain('授权已变化');
  expect(create).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test.each([
  { ...profile, appId: 'cli_other_app' },
  { ...profile, users: 'fixture user' },
])('rejects a profile bound to another app or a logged-in user', async (settings) => {
  const { run, inspect, write, create } = fixture();
  inspect.mockResolvedValueOnce({
    stdout: JSON.stringify(settings),
    stderr: '',
    code: 0,
  });
  expect(await run()).toContain('试点 CLI profile 不可用');
  expect(create).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test('records unknown outcomes and never writes twice for one invocation', async () => {
  const { run, write, update } = fixture();
  write.mockResolvedValueOnce({ code: null, stdout: '', stderr: '' });
  expect(await run()).toContain('创建结果待核对');
  expect(await run()).toContain('可能已处理');
  expect(update).toHaveBeenCalledWith({
    where: { id: 'operation-test' },
    data: expect.objectContaining({ state: 'UNKNOWN' }),
  });
  expect(write).toHaveBeenCalledTimes(1);
});

test('requires a structured success receipt with a Base identifier', async () => {
  const { run, update, write, lookup } = fixture();
  write.mockResolvedValueOnce({
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      identity: 'bot',
      data: { created: true, base: { url: link } },
    }),
    stderr: '',
  });
  expect(await run()).toContain('创建结果待核对');
  expect(lookup).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledWith({
    where: { id: 'operation-test' },
    data: expect.objectContaining({ state: 'UNKNOWN' }),
  });
});

test('reports the confirmed CLI scope error without echoing the raw error', async () => {
  const { run, write } = fixture();
  write.mockResolvedValueOnce({
    code: 3,
    stdout: '',
    stderr: JSON.stringify({
      ok: false,
      identity: 'bot',
      error: {
        type: 'authorization',
        subtype: 'missing_scope',
        code: 99991679,
        missing_scopes: ['base:app:create'],
        message: 'raw provider failure',
      },
    }),
  });
  const result = await run();
  expect(result).toContain('base:app:create');
  expect(result).not.toContain('raw provider failure');
  expect(write).toHaveBeenCalledTimes(1);
});

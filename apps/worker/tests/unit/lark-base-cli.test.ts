import { expect, mock, test } from 'bun:test';
import { parseLarkSdkMessage } from '@deepauto/lark';
import {
  handleLarkBaseCli,
  type LarkBaseCliPilot,
} from '../../src/lark-base-cli';
import { handleLarkBaseFieldCli } from '../../src/lark-base-field-cli';
import { parseLarkBaseFieldRequest } from '../../src/lark-base-request';
import type {
  LarkChatConfiguration,
  LarkChatInput,
} from '../../src/lark-chat-agent';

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

const fieldTable = {
  appToken: 'base123456',
  tableId: 'tbl123456',
  url: link + '?table=tbl123456',
};
const fieldPilot = { ...pilot, fieldTable, fieldEditorsVerified: true };
const addField = '新增一个叫『验收备注』的文本字段';
const linkedField =
  '给这张表' + addField + ' ' + fieldTable.url + '&view=vewIgnored';
const namedField = '给『动态回执验收』' + addField;
const tables = {
  tables: [{ id: fieldTable.tableId, name: '任务清单' }],
  total: 1,
};

function botReceipt(data: unknown): Receipt {
  return {
    code: 0,
    stderr: '',
    stdout: JSON.stringify({ ok: true, identity: 'bot', data }),
  };
}

function fieldFixture() {
  const state = {
    baseName: '动态回执验收',
    advanced: false,
    authorized: true,
    editable: true,
    folder: {
      files: [
        { type: 'bitable', name: '动态回执验收', token: fieldTable.appToken },
      ],
      has_more: false,
    } as {
      files: Array<{ type: string; name: string; token: string }>;
      has_more: boolean;
      next_page_token?: string;
    },
    tables,
    fields: { fields: [] as Array<{ id: string; name: string }>, total: 0 },
    receipt: botReceipt({
      created: true,
      field: { id: 'fld123456', name: '验收备注', type: 'text' },
    }),
  };
  const fieldPages = new Map<number, typeof state.fields>();
  const create = mock(async (_input: unknown) => ({ id: 'field-operation' }));
  const update = mock(async (_input: unknown) => ({}));
  type Operation = {
    id: string;
    action: string;
    invocationId: string;
    state: 'UNKNOWN' | 'CLAIMED' | 'SUCCEEDED' | 'REJECTED';
  };
  const read = mock(async (query: unknown): Promise<Operation | null> => {
    if (
      query &&
      typeof query === 'object' &&
      'select' in query &&
      query.select &&
      typeof query.select === 'object' &&
      'invocationId' in query.select
    )
      return {
        id: 'field-operation',
        state: 'CLAIMED',
        action: 'base.field.create',
        invocationId: input.invocationId,
      };
    return null;
  });
  const tx = {
    $queryRaw: async () => [{ id: 'message-test' }],
    larkToolOperation: { create, update, findFirst: read },
    auditEvent: { create: async () => ({}) },
  };
  const prisma = {
    ...tx,
    $queryRaw: async () => (state.authorized ? [{ id: 'message-test' }] : []),
    $transaction: async (run: (transaction: typeof tx) => unknown) => run(tx),
  } as never;
  const permission = mock(async (_appToken: string) =>
    state.editable
      ? { allowed: true as const }
      : { reply: '没有编辑目标 Base 的权限' },
  );
  const execute = mock(async (args: string[]): Promise<Receipt> => {
    if (args[1] === 'config')
      return { code: 0, stderr: '', stdout: JSON.stringify(profile) };
    if (args[1] === 'drive') return botReceipt(state.folder);
    if (args[1] === 'api')
      return botReceipt({
        app: {
          app_token: fieldTable.appToken,
          name: state.baseName,
          is_advanced: state.advanced,
        },
      });
    if (args[2] === '+table-list') return botReceipt(state.tables);
    if (args[2] === '+field-list') {
      const offset = Number(
        args.find((arg) => arg.startsWith('--offset='))?.slice(9),
      );
      return botReceipt(fieldPages.get(offset) ?? state.fields);
    }
    if (args[2] === '+field-create') return state.receipt;
    throw new Error('Unexpected CLI command');
  });

  const run = (instruction: string, options: LarkBaseCliPilot = fieldPilot) => {
    const request = parseLarkBaseFieldRequest(instruction)?.request;
    if (!request) throw new Error('Field fixture did not parse');
    return handleLarkBaseFieldCli(
      prisma,
      configuration,
      { ...input, instruction },
      options,
      request,
      permission,
      execute,
    );
  };
  const writeCalls = () =>
    execute.mock.calls.filter(([args]) => args[2] === '+field-create');
  return {
    state,
    fieldPages,
    create,
    update,
    read,
    permission,
    execute,
    run,
    writeCalls,
  };
}

test.each([
  linkedField,
  '给 任务清单 ' + fieldTable.url + ' ' + addField,
  addField + ' 任务清单 ' + fieldTable.url,
  namedField,
  '给动态回执验收这个飞书多维表格' + addField,
  '给动态回执验收这个飞书多维表格 ' + fieldTable.url + ' ' + addField,
  '给『动态回执验收』里的『任务清单』' + addField,
])('resolves one permitted table and creates one text field: %s', async (instruction) => {
  const fixture = fieldFixture();
  const result = await fixture.run(instruction);
  expect(result).toContain('新增文本字段「验收备注」');
  expect(result).toContain(fieldTable.url);
  expect(fixture.permission).toHaveBeenCalledWith(fieldTable.appToken);
  expect(fixture.writeCalls()).toEqual([
    [
      [
        '--profile=' + pilot.profile,
        'base',
        '+field-create',
        '--base-token=' + fieldTable.appToken,
        '--table-id=' + fieldTable.tableId,
        '--json={"name":"验收备注","type":"text"}',
        '--as',
        'bot',
        '--format=json',
      ],
    ],
  ]);
  expect(fixture.create).toHaveBeenCalledTimes(1);
});

test.each([
  ['inline', true, '这张表', '动态回执验收', true, ''],
  ['trailing', true, '这张表', '动态回执验收', true, ''],
  ['inline', false, '这张表', '动态回执验收', true, ''],
  ['trailing', false, '这张表', '动态回执验收', true, ''],
  ['trailing', true, '动态回执验收这个飞书多维表格', '动态回执验收', true, ''],
  ['trailing', true, '其他验收这个飞书多维表格', '动态回执验收', false, ''],
  ['trailing', true, '任务清单这个飞书多维表格', '动态回执验收', false, ''],
  ['inline', true, '动态回执验收这个飞书多维表格', '动态回执验收', true, ''],
  ['inline', true, '动态回执验收这个飞书多维表格', '任务清单', true, ''],
  ['inline', true, '其他验收这个飞书多维表格', '动态回执验收', false, ''],
  ['inline', true, '任务清单这个飞书多维表格', '动态回执验收', false, ''],
  ['inline', true, '动态回执验收这个飞书多维表格', '其他数据表', false, ''],
  ['inline', true, '动态回执验收这个飞书多维表格', '动态回执验收', true, '，'],
  ['inline', true, '动态回执验收这个飞书多维表格', '动态回执验收', true, ','],
  ['inline', true, '其他验收这个飞书多维表格', '动态回执验收', false, '，'],
] as const)('checks a normalized post with an %s title, href=%s, target %s, link title %s and expected match %s', async (placement, withHref, target, linkTitle, matches, separator) => {
  const botOpenId = 'ou_pilot_bot';
  const title = {
    text: linkTitle,
    ...(withHref
      ? { tag: 'a', href: fieldTable.url + '&view=vewIgnored' }
      : { tag: 'text' }),
  };
  const text = (value: string) => ({ tag: 'text', text: value });
  const parts =
    placement === 'inline'
      ? [text('给' + target), title, text(separator + addField)]
      : [text('给' + target + addField), title];
  const post = parseLarkSdkMessage(
    {
      app_id: configuration.appId,
      tenant_key: configuration.tenantKey,
      sender: {
        sender_type: 'user',
        sender_id: { open_id: input.senderOpenId },
      },
      message: {
        message_id: 'om_field_request',
        chat_id: pilot.chatId,
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({ zh_cn: { content: [parts] } }),
        create_time: '1790000000000',
        mentions: [{ id: { open_id: botOpenId } }],
      },
    },
    { ...configuration, botOpenId },
  );
  if (!post) throw new Error('Field post fixture did not normalize');

  const fixture = fieldFixture();
  const result = await fixture.run(post.invocation.instruction);
  expect(result).toContain(
    matches ? '新增文本字段「验收备注」' : '消息里的名称和链接未指向同一张表',
  );
  expect(fixture.writeCalls()).toHaveLength(matches ? 1 : 0);
  if (matches) expect(result).toContain(fieldTable.url);
  expect(fixture.permission).toHaveBeenCalledTimes(matches ? 2 : 0);
  expect(fixture.execute.mock.calls.some(([args]) => args[1] === 'drive')).toBe(
    !withHref,
  );
});

test('preserves a linked Base whose literal name ends in the spoken suffix', async () => {
  const fixture = fieldFixture();
  fixture.state.baseName = '动态回执验收这个飞书多维表格';
  const instruction =
    '给' + fixture.state.baseName + addField + ' ' + fieldTable.url;
  expect(await fixture.run(instruction)).toContain('新增文本字段「验收备注」');
  expect(fixture.writeCalls()).toHaveLength(1);
});

test('preserves an exact linked Base name even when it contains the inline title pattern', async () => {
  const fixture = fieldFixture();
  fixture.state.baseName = '动态回执验收这个飞书多维表格 归档';
  const instruction =
    '给' + fixture.state.baseName + ' ' + fieldTable.url + ' ' + addField;
  expect(await fixture.run(instruction)).toContain('新增文本字段「验收备注」');
  expect(fixture.writeCalls()).toHaveLength(1);
});

test.each([
  '给『其他 Base』这个飞书多维表格' + addField + ' 动态回执验收 ',
  '给『任务清单』这个飞书多维表格' + addField + ' ',
  '给『动态回执验收』里的『其他任务表』' + addField + ' ',
])('refuses a link that conflicts with an explicit Base or table name: %s', async (instruction) => {
  const fixture = fieldFixture();
  expect(await fixture.run(instruction + fieldTable.url)).toContain(
    '消息里的名称和链接未指向同一张表',
  );
  expect(fixture.permission).not.toHaveBeenCalled();
  expect(fixture.create).not.toHaveBeenCalled();
  expect(fixture.writeCalls()).toHaveLength(0);
});

test.each([
  '动态回执验收这个飞书多维表格',
  '这张表 动态回执验收',
])('requires clarification when both the literal and spoken Base names match: %s', async (name) => {
  const fixture = fieldFixture();
  fixture.state.folder.files.push({
    type: 'bitable',
    name,
    token: 'anotherBase123',
  });
  expect(await fixture.run('给' + name + addField)).toContain(
    '多个匹配的 Base',
  );
  expect(fixture.permission).not.toHaveBeenCalled();
  expect(fixture.writeCalls()).toHaveLength(0);
});

test('does not remove a colloquial-looking suffix from an explicit table name', async () => {
  const fixture = fieldFixture();
  const result = await fixture.run(
    '给『动态回执验收』里的任务清单这个飞书多维表格' + addField,
  );
  expect(result).toContain('无法定位唯一数据表');
  expect(fixture.writeCalls()).toHaveLength(0);
});

test('denies a field request before CLI use if the group role or target does not match', async () => {
  const fixture = fieldFixture();
  fixture.state.authorized = false;
  expect(await fixture.run(linkedField)).toContain('工作区操作员和管理员');
  fixture.state.authorized = true;
  expect(
    await fixture.run(linkedField.replace(fieldTable.tableId, 'tblOutside')),
  ).toContain('不在本期');
  expect(fixture.execute).not.toHaveBeenCalled();
  expect(fixture.permission).not.toHaveBeenCalled();
});

test('requires unique Base and table names and a complete folder listing', async () => {
  const fixture = fieldFixture();
  fixture.state.folder = { ...fixture.state.folder, has_more: true };
  expect(await fixture.run(namedField)).toContain('未能完整分页');
  fixture.state.folder = {
    has_more: false,
    files: [
      ...fixture.state.folder.files,
      { name: '动态回执验收', token: 'anotherBase123', type: 'bitable' },
    ],
  };
  expect(await fixture.run(namedField)).toContain('多个同名 Base');
  fixture.state.folder.files.pop();
  fixture.state.tables = {
    tables: [...tables.tables, { id: 'tblAnother', name: '另一张表' }],
    total: 2,
  };
  expect(await fixture.run(namedField)).toContain('唯一数据表');
  expect(fixture.permission).not.toHaveBeenCalled();
  expect(fixture.create).not.toHaveBeenCalled();
});

test('checks the caller and ordinary editors before reading fields or claiming a write', async () => {
  const fixture = fieldFixture();
  fixture.state.editable = false;
  expect(await fixture.run(linkedField)).toContain('没有编辑目标 Base');
  fixture.state.editable = true;
  fixture.state.advanced = true;
  expect(await fixture.run(linkedField)).toContain('普通编辑者');
  fixture.state.advanced = false;
  expect(
    await fixture.run(linkedField, {
      ...fieldPilot,
      fieldEditorsVerified: false,
    }),
  ).toContain('普通编辑者');
  expect(
    fixture.execute.mock.calls.some(([args]) => args[2] === '+field-list'),
  ).toBe(false);
  expect(fixture.create).not.toHaveBeenCalled();
});

test('rechecks caller and ordinary editor permissions after listing fields', async () => {
  const revoked = fieldFixture();
  revoked.state.editable = false;
  revoked.permission.mockResolvedValueOnce({ allowed: true });
  expect(await revoked.run(linkedField)).toContain('没有编辑目标 Base');
  expect(revoked.create).not.toHaveBeenCalled();
  expect(revoked.writeCalls()).toHaveLength(0);

  const advanced = fieldFixture();
  advanced.permission.mockImplementationOnce(async () => {
    advanced.state.advanced = true;
    return { allowed: true };
  });
  expect(await advanced.run(linkedField)).toContain('普通编辑者');
  expect(advanced.create).not.toHaveBeenCalled();
  expect(advanced.writeCalls()).toHaveLength(0);
});

test('keeps an existing same-name field even when the requested type is unclear', async () => {
  const fixture = fieldFixture();
  const instruction = '给动态回执验收新增一个名称字段';
  expect(await fixture.run(instruction)).toContain('是文本字段吗');
  fixture.state.fields = {
    fields: [{ id: 'fldExisting', name: '名称' }],
    total: 1,
  };
  expect(await fixture.run(instruction)).toContain('已经有同名字段「名称」');
  expect(fixture.create).not.toHaveBeenCalled();
});

test('records an indeterminate field write and blocks another message for that field', async () => {
  const fixture = fieldFixture();
  fixture.state.receipt = { code: null, stdout: '', stderr: '' };
  expect(await fixture.run(linkedField)).toContain('结果待核对');
  expect(fixture.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ state: 'UNKNOWN' }),
    }),
  );
  fixture.read.mockResolvedValue({
    id: 'field-operation',
    state: 'UNKNOWN',
    action: 'base.field.create',
    invocationId: input.invocationId,
  });
  expect(await fixture.run(linkedField)).toContain('同名字段已有写入');
  expect(fixture.writeCalls()).toHaveLength(1);
});

test('checks past a full field page when CLI reports the page length as total', async () => {
  const fixture = fieldFixture();
  fixture.state.fields = {
    fields: Array.from({ length: 100 }, (_, index) => ({
      id: 'fldFixture' + index,
      name: '字段' + index,
    })),
    total: 100,
  };
  fixture.fieldPages.set(100, {
    fields: [{ id: 'fldExisting', name: '验收备注' }],
    total: 1,
  });
  expect(await fixture.run(linkedField)).toContain('清单不完整');
  expect(fixture.create).not.toHaveBeenCalled();
  expect(fixture.writeCalls()).toHaveLength(0);
});

test('records a confirmed application scope denial without marking the write unknown', async () => {
  const fixture = fieldFixture();
  fixture.state.receipt = {
    code: 1,
    stdout: '',
    stderr: JSON.stringify({
      ok: false,
      identity: 'bot',
      error: {
        type: 'authorization',
        subtype: 'missing_scope',
        missing_scopes: ['base:field:create'],
      },
    }),
  };
  expect(await fixture.run(linkedField)).toContain('base:field:create');
  expect(fixture.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ state: 'REJECTED' }),
    }),
  );
});

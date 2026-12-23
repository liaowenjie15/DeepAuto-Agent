import { expect, test } from 'bun:test';
import {
  codexFeishuOfficeCapabilityId,
  type LarkOfficeRequest,
  larkOfficePilotSchema,
  larkOfficeRawDocumentPath,
} from '@deepauto/contracts';
import {
  createLarkTokenCipher,
  larkOfficeDocCreateAction,
  type PrismaClient,
} from '@deepauto/db';
import type { LarkOfficeCli } from '@deepauto/lark';
import { officePolicyHash } from '../../src/lark-office-operations';
import { createLarkOfficeService } from '../../src/lark-office-routes';

const scope = {
  workspaceId: 'office-workspace',
  appId: 'cli_Example',
  tenantKey: 'office-tenant',
  office: { memberId: 'office-member', groupChatId: 'oc_OfficePilot' },
};
const binding = {
  executionId: 'office-execution',
  attemptId: 'office-attempt',
  run: { externalRunId: 1n, externalRunAttempt: 1, feishu: scope },
};
const documentUrl = 'https://sandbox.feishu.cn/docx/DemoShared01';
const body = '办公验收数据。北辰试点的测试库存为 31 件。';
const senderOpenId = 'ou_OfficeOperator';
const createRequest = {
  operation: 'create',
  text: '请创建办公验收文档。',
  title: '办公验收',
  folderToken: 'DemoFolder01',
  format: 'markdown',
  content: '## 验收记录\n\n- 这是一条人工测试记录。',
} as const satisfies LarkOfficeRequest;

function officeFixture(input: LarkOfficeRequest, documentContent = body) {
  const pilot = larkOfficePilotSchema.parse({
    ...scope.office,
    requests: [input],
  });
  const [request] = pilot.requests;
  if (!request) throw new Error('Missing office request fixture');
  const cipher = createLarkTokenCipher(Buffer.alloc(32, 42).toString('base64'));
  const invocationId = 'office-request';
  const invocation = {
    id: invocationId,
    workspaceId: scope.workspaceId,
    actorId: scope.office.memberId,
    instruction: request.text,
    conversationKey: 'office-conversation',
    larkMessage: {
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      chatId: scope.office.groupChatId,
      chatType:
        request.operation === 'read' && request.identity === 'user'
          ? 'P2P'
          : 'GROUP',
      messageId: 'office-message',
      senderOpenId,
      contextSource: officePolicyHash(pilot, request),
    },
  };
  const operation = {
    id: 'office-operation',
    invocationId,
    action: larkOfficeDocCreateAction,
  };
  const snapshots: string[] = [];
  const recordedAnswers: unknown[] = [];
  const replies: Array<{ messageId: string; text: string }> = [];
  const updated = async () => ({ count: 1 });
  const prismaShape = {
    execution: {
      findFirst: async () => ({
        id: binding.executionId,
        attemptId: binding.attemptId,
        attempt: { job: { invocation } },
        callbackClaim: { id: 'office-callback-claim' },
        cancellationRequest: null,
        capabilityId: codexFeishuOfficeCapabilityId,
      }),
      update: async ({ data }: { data: { answerText?: string } }) => {
        recordedAnswers.push(data.answerText);
      },
    },
    executionCallbackClaim: { updateMany: updated },
    executionCancellationRequest: {
      findUnique: async () => null,
      updateMany: updated,
    },
    executionEvent: { createMany: updated },
    job: { updateMany: updated },
    jobAttempt: {
      findUniqueOrThrow: async () => ({ jobId: 'office-job', number: 1 }),
      updateMany: updated,
    },
    larkMessage: { updateMany: updated },
    outboxEvent: { create: async () => ({}) },
    workspaceMember: { findFirst: async () => ({ role: 'OPERATOR' }) },
    workspaceRepository: {
      findFirst: async () => ({ id: 'office-repository' }),
    },
    auditEvent: { create: async () => ({ id: 'office-audit' }) },
    larkUserConnection: {
      findUnique: async () => ({
        openId: senderOpenId,
        member: { active: true, larkOpenId: senderOpenId },
        scopes: [
          'docs:permission.member:auth',
          'docx:document:create',
          'docx:document:readonly',
          'drive:drive.metadata:readonly',
        ],
        accessExpiresAt: new Date(Date.now() + 300_000),
        accessTokenEncrypted: cipher.encrypt(
          'office-fixture-access',
          JSON.stringify([
            scope.workspaceId,
            scope.office.memberId,
            scope.appId,
            scope.tenantKey,
          ]),
        ),
      }),
    },
    larkToolOperation: {
      findFirst: async () => (snapshots.length ? operation : null),
      create: async ({ data }: { data: { snapshotEncrypted: string } }) => {
        snapshots.push(data.snapshotEncrypted);
        return operation;
      },
      update: async () => ({}),
    },
    larkWriteConfirmation: {
      create: async () => ({ id: 'office-confirmation' }),
    },
    $queryRaw: async () => [{ id: 'office-job' }],
    $transaction: async (fn: (prisma: unknown) => Promise<unknown>) =>
      fn(prismaShape),
  };
  const calls: Array<{ args: readonly string[]; identity: unknown }> = [];
  const execute: LarkOfficeCli['execute'] = async (args, identity) => {
    calls.push({ args, identity });
    if (args[1] === 'metas') {
      return {
        status: 'ok',
        data: {
          metas: [
            {
              doc_token: createRequest.folderToken,
              doc_type: 'folder',
              owner_id: senderOpenId,
            },
          ],
        },
      };
    }
    if (args[1] === 'permission.members')
      return { status: 'ok', data: { auth_result: true } };
    if (args[1] === '+create')
      return {
        status: 'ok',
        data: { document: { document_id: 'DemoShared01', url: documentUrl } },
      };
    if (args[1] === 'GET')
      return { status: 'ok', data: { content: documentContent } };
    throw new Error('Unexpected operation');
  };
  const upstream: Record<string, unknown>[] = [];
  const service = createLarkOfficeService(
    prismaShape as unknown as PrismaClient,
    {
      pilot,
      cipher,
      botOpenId: 'ou_OfficeBot',
      cli: { verified: async () => true, execute },
      client: {
        reply: async (anchor, text) => {
          replies.push({ messageId: anchor.messageId, text });
          return 'office-reply';
        },
      },
      oauth: {
        getIdentity: async () => ({
          openId: senderOpenId,
          tenantKey: scope.tenantKey,
        }),
        authorizationUrl: () => {
          throw new Error('Unexpected authorization');
        },
        exchangeCode: async () => {
          throw new Error('Unexpected token exchange');
        },
        refresh: async () => {
          throw new Error('Unexpected token refresh');
        },
      },
    },
    scope,
    {
      model: 'office-mock',
      upstreamApiKey: 'office-mock-key',
      upstreamResponsesUrl: 'https://model.example.test/responses',
      fetch: async (_url, init) => {
        upstream.push(JSON.parse(String(init?.body)));
        return Response.json({
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: '测试库存为 31 件。' }],
            },
          ],
        });
      },
    },
  );
  return {
    service,
    calls,
    upstream,
    snapshots,
    cipher,
    invocationId,
    replies,
    recordedAnswers,
  };
}

test('create validates and records the literal title, format and content before invoking CLI', async () => {
  const { service, calls, snapshots, cipher, invocationId } =
    officeFixture(createRequest);
  const args = [
    'docs',
    '+create',
    '--parent-token=DemoFolder01',
    '--title=办公验收',
    '--doc-format=markdown',
  ];
  expect(
    (await service.tool(binding, [...args, '--content=未经批准的正文']))?.ok,
  ).toBe(false);
  expect(calls).toHaveLength(0);
  expect(snapshots).toHaveLength(0);

  const authorized = [...args, '--content=' + createRequest.content];
  expect((await service.tool(binding, authorized))?.ok).toBe(true);
  expect(await service.tool(binding, authorized)).toBeNull();
  expect(calls.filter(({ args }) => args[1] === '+create')).toEqual([
    { args: authorized, identity: 'bot' },
  ]);
  expect(snapshots).toHaveLength(1);
  const snapshot = JSON.parse(
    cipher.decrypt(
      snapshots[0]!,
      `lark-operation:${scope.workspaceId}:${invocationId}`,
    ),
  );
  expect(snapshot.payload).toEqual({
    title: createRequest.title,
    format: createRequest.format,
    content: createRequest.content,
    recipient: senderOpenId,
  });
});

test('three rejected commands do not invoke the CLI or claim a write', async () => {
  const { service, calls, snapshots } = officeFixture(createRequest);
  for (let index = 0; index < 3; index++) {
    expect((await service.tool(binding, ['docs', '+create']))?.ok).toBe(false);
  }
  expect(
    await service.tool(binding, [
      'docs',
      '+create',
      '--parent-token',
      createRequest.folderToken,
      '--title',
      createRequest.title,
      '--doc-format',
      createRequest.format,
      '--content',
      createRequest.content,
    ]),
  ).toBeNull();
  expect(calls).toHaveLength(0);
  expect(snapshots).toHaveLength(0);
});

const officeToolNames = ['read_skill', 'cli_help', 'lark_cli'];
const officeNamespaceTools = {
  type: 'namespace',
  name: 'mcp__office',
  tools: officeToolNames.map((name) => ({ type: 'function', name })),
};

function codexSharedDocxContinuation(command: string[], document: string) {
  return {
    input: [
      {
        type: 'function_call',
        namespace: 'mcp__office',
        name: 'lark_cli',
        call_id: 'read-call',
        arguments: JSON.stringify({ args: command }),
      },
      {
        type: 'function_call_output',
        call_id: 'read-call',
        output: [
          { type: 'input_text', text: 'Wall time: 0.123 seconds\nOutput:' },
          { type: 'input_text', text: document },
        ],
      },
    ],
    stream: true,
    tools: [officeNamespaceTools],
  };
}

test('Codex receives only the three office MCP functions in the native namespace', async () => {
  const { service, upstream } = officeFixture(createRequest);
  const signal = new AbortController().signal;
  await service.model(
    binding,
    {
      input: [],
      tools: [
        {
          ...officeNamespaceTools,
          tools: [
            ...officeNamespaceTools.tools,
            { type: 'function', name: 'delete_document' },
          ],
        },
        { ...officeNamespaceTools, name: 'mcp__unrelated' },
        { type: 'function', name: 'mcp__office__delete_document' },
      ],
    },
    signal,
  );
  expect(upstream[0]).toMatchObject({ tools: [officeNamespaceTools] });

  for (const [namespace, name] of [
    ['mcp__unrelated', 'lark_cli'],
    ['mcp__office', 'delete_document'],
  ]) {
    expect(
      await service.model(
        binding,
        {
          input: [
            {
              type: 'function_call',
              namespace,
              name,
              call_id: 'unauthorized-call',
              arguments: '{}',
            },
          ],
          tools: [officeNamespaceTools],
        },
        signal,
      ),
    ).toBeNull();
  }
  expect(upstream).toHaveLength(1);
});

test('native Codex Docx output resumes the same run and delivers its answer', async () => {
  const { service, upstream, replies, recordedAnswers } = officeFixture({
    operation: 'read',
    identity: 'bot',
    text: '请总结 ' + documentUrl,
    url: documentUrl,
  });
  const command = ['api', 'GET', larkOfficeRawDocumentPath(documentUrl)];
  const output = await service.tool(binding, command);
  expect(output).toMatchObject({ ok: true, kind: 'shared_document' });
  expect(output?.text).toBe(body);
  expect(upstream).toHaveLength(0);

  await service.model(
    binding,
    codexSharedDocxContinuation(command, body),
    new AbortController().signal,
  );
  expect(upstream).toHaveLength(1);
  expect(upstream[0]).toMatchObject({
    store: false,
    input: expect.arrayContaining([
      {
        type: 'function_call',
        namespace: 'mcp__office',
        name: 'lark_cli',
        call_id: 'read-call',
        arguments: JSON.stringify({ args: command }),
      },
      {
        type: 'function_call_output',
        call_id: 'read-call',
        output: output?.text,
      },
    ]),
  });
  const answerText = '测试库存为 31 件。';
  expect(
    await service.callback(
      binding.executionId,
      {
        attemptId: binding.attemptId,
        result: { status: 'COMPLETED', answerText },
      },
      binding.run,
    ),
  ).toEqual({ status: 'COMPLETED' });
  expect(replies).toEqual([{ messageId: 'office-message', text: answerText }]);
  expect(recordedAnswers).toEqual(['办公操作已处理。']);
});

test('a tampered continuation is rejected even after an authentic shared read', async () => {
  const { service, upstream, replies, recordedAnswers } = officeFixture({
    operation: 'read',
    identity: 'bot',
    text: '请总结 ' + documentUrl,
    url: documentUrl,
  });
  const command = ['api', 'GET', larkOfficeRawDocumentPath(documentUrl)];
  expect((await service.tool(binding, command))?.text).toBe(body);

  const signal = new AbortController().signal;
  await service.model(
    binding,
    codexSharedDocxContinuation(command, body),
    signal,
  );
  expect(upstream).toHaveLength(1);
  expect(
    await service.model(
      binding,
      codexSharedDocxContinuation(command, body.replace('31', '32')),
      signal,
    ),
  ).toBeNull();
  expect(upstream).toHaveLength(1);
  expect(
    await service.callback(
      binding.executionId,
      {
        attemptId: binding.attemptId,
        result: { status: 'COMPLETED', answerText: '测试库存为 32 件。' },
      },
      binding.run,
    ),
  ).toEqual({ status: 'FAILED' });
  expect(replies).toHaveLength(0);
  expect(recordedAnswers).toEqual([undefined]);
});

test('a 24,548-byte shared Docx reaches the model in full and completes the original reply', async () => {
  const document = '测'.repeat(8_182) + '31';
  expect(Buffer.byteLength(document)).toBe(24_548);
  const { service, upstream, replies } = officeFixture(
    {
      operation: 'read',
      identity: 'bot',
      text: '请总结 ' + documentUrl,
      url: documentUrl,
    },
    document,
  );
  const command = ['api', 'GET', larkOfficeRawDocumentPath(documentUrl)];
  expect((await service.tool(binding, command))?.text).toBe(document);

  const signal = new AbortController().signal;
  expect(
    await service.model(
      binding,
      codexSharedDocxContinuation(command, document.slice(0, 3_996)),
      signal,
    ),
  ).toBeNull();
  expect(upstream).toHaveLength(0);
  await service.model(
    binding,
    codexSharedDocxContinuation(command, document),
    signal,
  );
  expect(upstream).toHaveLength(1);
  expect(upstream[0]).toMatchObject({
    input: expect.arrayContaining([
      { type: 'function_call_output', call_id: 'read-call', output: document },
    ]),
  });
  const answerText = '测试库存为 31 件。';
  expect(
    await service.callback(
      binding.executionId,
      {
        attemptId: binding.attemptId,
        result: { status: 'COMPLETED', answerText },
      },
      binding.run,
    ),
  ).toEqual({ status: 'COMPLETED' });
  expect(replies).toEqual([{ messageId: 'office-message', text: answerText }]);
});

test('the private OAuth document body stays inside the Gateway continuation', async () => {
  const { service, upstream, calls } = officeFixture({
    operation: 'read',
    identity: 'user',
    text: '请总结 ' + documentUrl,
    url: documentUrl,
  });
  const result = await service.tool(binding, [
    'api',
    'GET',
    larkOfficeRawDocumentPath(documentUrl),
  ]);
  expect(result).toEqual({
    ok: true,
    text: '已生成基于文档的回复，Gateway 将发回原会话。',
  });
  expect(upstream).toHaveLength(1);
  expect(upstream[0]).toMatchObject({ store: false, tools: [] });
  expect(JSON.stringify(upstream[0])).toContain(body);
  expect(calls).toEqual([
    {
      args: ['api', 'GET', larkOfficeRawDocumentPath(documentUrl)],
      identity: { userAccessToken: 'office-fixture-access' },
    },
  ]);
});

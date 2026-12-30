import { afterAll, expect, test } from 'bun:test';
import { createLarkIngress } from '../../apps/gateway/src/lark-ingress';
import { processLarkResponder } from '../../apps/worker/src/lark-responder';
import {
  claimLarkCodexCard,
  claimNextLarkMessage,
  claimNextLarkTaskControl,
  consumeLarkOAuthState,
  createLarkOAuthState,
  finishLarkCodexCard,
  listPendingLarkCodexCards,
  markStaleLarkCodexCardsUnknown,
  markStaleLarkDeliveriesUnknown,
  markStaleLarkMessagesUnknown,
  officeManagement,
  processLarkTaskControl,
  recordExternalExecutionTerminalStatus,
  requestJobCancellation,
  requeueFailedJob,
  saveLarkUserConnection,
  settleOverdueCodexQuestionExecutions,
} from '../../packages/db/src';
import { syntheticRepository } from '../fixtures/execution-matrix';
import { reactStep, withResponderModel } from '../fixtures/feishu-responder';
import {
  agent,
  db,
  type ExecutionFixture,
  executionFixture,
  field,
  native,
  qa,
  redis,
} from '../fixtures/unified-execution';
import { runnerGateway } from '../fixtures/unified-gateway';

afterAll(async () => {
  await redis.quit();
  await db.$disconnect();
});

function isolated(name: string, body: (f: ExecutionFixture) => Promise<void>) {
  test(name, async () => {
    const f = await executionFixture();
    try {
      await body(f);
    } finally {
      await f.cleanup();
    }
  }, 30000);
}
async function enable(f: ExecutionFixture, extraScope = false) {
  const { scope, actorId, senderOpenId, cipher, prisma } = f;
  await prisma.larkOfficePolicy.upsert({
    where: { workspaceId_appId_tenantKey: scope },
    create: { ...scope, enabled: true, nativeEnabled: true },
    update: { enabled: true, nativeEnabled: true },
  });
  const scopes = ['offline_access', 'drive:drive:readonly'];
  const state = await consumeLarkOAuthState(
    prisma,
    await createLarkOAuthState(prisma, {
      ...scope,
      actorId,
      expectedOpenId: senderOpenId,
      officeRead: true,
      scopes,
    }),
    scope,
  );
  if (!state) throw new Error('Missing synthetic grant');
  expect(
    await saveLarkUserConnection(prisma, {
      state,
      appId: scope.appId,
      tenantKey: scope.tenantKey,
      openId: senderOpenId,
      cipher,
      tokens: {
        accessToken: crypto.randomUUID(),
        refreshToken: crypto.randomUUID(),
        accessExpiresAt: new Date(Date.now() + 600000),
        refreshExpiresAt: new Date(Date.now() + 3600000),
        scopes: extraScope ? [...scopes, 'docx:document:create'] : scopes,
      },
    }),
  ).toBe(true);
}
async function running(f: ExecutionFixture, existing?: string) {
  const jobId = existing ?? (await f.submit(native));
  const { executionId, attemptId } = await f.dispatch(jobId);
  if (!executionId || !attemptId) throw new Error('Missing native dispatch');
  const gateway = runnerGateway(f, executionId);
  expect((await gateway.bootstrap(agent)).status).toBe(404);
  // 首卡在 Runner 领取前发出，便于单独竞争后续的进度更新权。
  await f.poll();
  expect((await gateway.bootstrap()).status).toBe(200);
  expect((await gateway.bootstrap()).status).toBe(404);
  expect((await gateway.request('codex/session')).status).toBe(404);
  const claim = (action: string) =>
    gateway.request('native/claim', { attemptId, action });
  const receipt = {
    version: native.callback,
    attemptId,
    result: {
      status: 'COMPLETED',
      messageId: 'om_SyntheticReceipt',
      card: 'UPDATED',
    },
  };
  const state = () =>
    f.prisma.larkMessage.findFirstOrThrow({
      where: { invocation: { job: { id: jobId } } },
      select: {
        messageId: true,
        finalReply: true,
        finalText: true,
        finalReplyMessageId: true,
        codexCardStage: true,
      },
    });
  return { claim, receipt, gateway, jobId, executionId, attemptId, state };
}
async function control(f: ExecutionFixture, root: string, command = '/kill') {
  await f.receive(
    `om_${crypto.randomUUID()}`,
    command,
    true,
    f.prisma,
    root,
    true,
  );
  const id = await claimNextLarkTaskControl(f.prisma, {
    ...f.scope,
    lane: command === '/status' ? 'query' : 'cancel',
  });
  if (!id) throw new Error('Missing control');
  await processLarkTaskControl(
    f.prisma,
    {
      ...f.scope,
      ...syntheticRepository(native),
      allowedGroupChatIds: [f.chatId],
      cipher: f.cipher,
    },
    id,
  );
  return (
    await f.prisma.larkMessage.findUniqueOrThrow({
      where: { id },
      select: { taskControl: { select: { outcome: true } } },
    })
  ).taskControl?.outcome;
}
isolated(
  'P3 仅管理员本人私聊可切换，未提及机器人的群消息不进入分诊',
  async (f) => {
    const ingress = createLarkIngress(f.prisma, {
      ...f.scope,
      client: f.client,
      allowedGroupChatIds: [f.chatId],
      botOpenId: 'ou_SyntheticBot',
      nativeExecution: true,
    });
    const receive = (text: string, chatType = 'p2p') =>
      ingress.handle({
        app_id: f.scope.appId,
        tenant_key: f.scope.tenantKey,
        sender: { sender_type: 'user', sender_id: { open_id: f.senderOpenId } },
        message: {
          message_id: `om_${crypto.randomUUID()}`,
          chat_id: f.chatId,
          chat_type: chatType,
          message_type: 'text',
          content: JSON.stringify({ text }),
          create_time: String(Date.now()),
        },
      });
    async function toggle(enabled: boolean) {
      await receive(enabled ? '开启飞书云端执行' : '关闭飞书云端执行');
      const message = await claimNextLarkMessage(f.prisma, {
        ...f.scope,
        officeManagement: true,
      });
      if (!message || message.responder)
        throw new Error('Missing private command');
      return officeManagement(
        f.prisma,
        {
          ...f.scope,
          actorId: f.actorId,
          expectedOpenId: f.senderOpenId,
          invocationId: message.invocationId,
          conversationKey: message.conversationKey,
          chatId: message.anchor.chatId,
          chatType: message.chatType,
          allowedGroupChatIds: [f.chatId],
        },
        enabled ? 'enable_native' : 'disable_native',
      );
    }
    expect(await toggle(true)).toEqual({ kind: 'denied' });
    expect(await f.prisma.larkOfficePolicy.count({ where: f.scope })).toBe(0);
    await f.prisma.workspaceMember.update({
      where: { id: f.actorId },
      data: { role: 'ADMIN' },
    });
    expect(await toggle(true)).toEqual({ kind: 'native', enabled: true });
    await receive('想看看我最近的资料', 'group');
    expect(
      await f.prisma.larkNativeRun.count({
        where: {
          message: { invocation: { workspaceId: f.scope.workspaceId } },
        },
      }),
    ).toBe(0);
    expect(await toggle(false)).toEqual({ kind: 'native', enabled: false });
    expect(
      await f.prisma.larkOfficePolicy.findFirst({ where: f.scope }),
    ).toMatchObject({ nativeEnabled: false, enabled: false });
  },
);
isolated(
  'P3 原生准入在入站固定，分诊前关闭仍可收尾，不借新增授权',
  async (f) => {
    await f.prisma.larkOfficePolicy.create({
      data: { ...f.scope, nativeEnabled: true },
    });
    const id = `om_${crypto.randomUUID()}`;
    await f.receive(
      id,
      '总结一下云盘里与上周计划有关的资料',
      false,
      f.prisma,
      undefined,
      true,
    );
    await enable(f);
    await f.prisma.larkOfficePolicy.updateMany({
      where: f.scope,
      data: { nativeEnabled: false },
    });
    expect(await f.respond()).toBe('native');
    const jobId = (await f.message(id)).invocation.job?.id;
    if (!jobId) throw new Error('Missing original job');
    const { claim } = await running(f, jobId);
    expect(await (await claim('user')).json()).toEqual({ authorized: false });
    const next = `om_${crypto.randomUUID()}`;
    await f.receive(next, '如何翻页查询？', false, f.prisma, undefined, true);
    expect(
      (await claimNextLarkMessage(f.prisma, f.scope))?.responder,
    ).toBeUndefined();
    expect((await f.message(next)).invocation.job).toBeNull();
  },
);
isolated(
  'P3 飞书原话题的状态、取消与交付共同裁决，不影响其他话题',
  async (f) => {
    const { claim, state } = await running(f);
    const root = (await state()).messageId;
    expect(await control(f, root, '/status')).toBe('status');
    expect(await control(f, root)).toBe('requested');
    expect((await claim('delivery')).status).toBe(409);
    const next = await running(f);
    expect((await next.claim('delivery')).status).toBe(200);
    expect(await control(f, (await next.state()).messageId)).toBe(
      'not_cancellable',
    );
    expect((await next.gateway.request('callback', next.receipt)).status).toBe(
      202,
    );
    expect((await next.state()).finalReply).toBe('SENT');
    expect(await control(f, (await next.state()).messageId, '/status')).toBe(
      'status',
    );
  },
);
isolated('P3 原生开关优先于试点题面，缺少执行配置时不改投', async (f) => {
  await enable(f);
  const denied = `om_${crypto.randomUUID()}`;
  await f.receive(denied, field.text);
  expect(
    await f.prisma.larkMessage.count({
      where: {
        messageId: denied,
        invocation: { workspaceId: f.scope.workspaceId },
      },
    }),
  ).toBe(0);
  const id = `om_${crypto.randomUUID()}`;
  await f.receive(id, field.text, true, f.prisma, undefined, true);
  expect(await f.respond()).toBe('native');
  const message = await f.message(id);
  expect(message.kind).toBe('CODEX_FEISHU_QA');
  expect(
    await f.prisma.job.count({
      where: {
        invocationId: message.invocationId,
        capabilityId: native.id,
      },
    }),
  ).toBe(1);
});
isolated(
  'P3 分诊中断后关闭待发送状态，不能落回本机回复或再次派发',
  async (f) => {
    await enable(f);
    const id = `om_${crypto.randomUUID()}`;
    await f.receive(id, '归纳近期项目进展', true, f.prisma, undefined, true);
    const pending = await claimNextLarkMessage(f.prisma, f.scope);
    expect(pending?.responder).toBe('native');
    const scope = { ...f.scope, before: new Date(Date.now() + 1000) };
    expect(await markStaleLarkMessagesUnknown(f.prisma, scope)).toBe(1);
    expect(await markStaleLarkMessagesUnknown(f.prisma, scope)).toBe(0);
    expect((await f.message(id)).finalReply).toBe('SKIPPED');
    await f.receive(id, '归纳近期项目进展', true, f.prisma, undefined, true);
    expect(await claimNextLarkMessage(f.prisma, f.scope)).toBeNull();
    expect((await f.message(id)).invocation.job).toBeNull();
    expect(f.replies).toHaveLength(0);
  },
);
isolated('P3 原生准入缺失、过期或已绑定时禁止派发和重新入队', async (f) => {
  for (const invalid of ['missing', 'expired', 'bound']) {
    const id = crypto.randomUUID();
    const jobId = await f.submit(native, id);
    const where = { message: { invocation: { job: { id: jobId } } } };
    if (invalid === 'missing')
      await f.prisma.larkNativeRun.deleteMany({ where });
    else
      await f.prisma.larkNativeRun.updateMany({
        where,
        data:
          invalid === 'expired'
            ? { deadlineAt: new Date(Date.now() - 1) }
            : { workflowSha: 'a'.repeat(40) },
      });
    expect((await f.dispatch(jobId)).status).toBe('rejected');
    expect((await f.stored(jobId)).attempts).toHaveLength(0);
    expect((await f.message(`om_${id}`)).finalReply).toBe('SKIPPED');
    expect(await requeueFailedJob(f.prisma, jobId)).toBe(false);
  }
  expect(f.actions.runs.size).toBe(0);
});
isolated('P3 排队取消关闭发送，已领取后的未知交付不允许重新入队', async (f) => {
  const id = crypto.randomUUID();
  const jobId = await f.submit(native, id);
  expect(await control(f, `om_${id}`)).toBe('cancelled');
  expect((await f.stored(jobId)).status).toBe('CANCELLED');
  expect((await f.message(`om_${id}`)).finalReply).toBe('SKIPPED');
  const next = await running(f);
  expect((await next.claim('delivery')).status).toBe(200);
  expect(
    (
      await next.gateway.request('callback', {
        ...next.receipt,
        result: { status: 'UNKNOWN' },
      })
    ).status,
  ).toBe(202);
  expect((await next.state()).finalReply).toBe('UNKNOWN');
  expect(await requeueFailedJob(f.prisma, next.jobId)).toBe(false);
});
isolated(
  'P3 普通业务提问走统一分诊，轻模型失败时仅派发一次，重复入站不改投',
  async (f) => {
    await enable(f);
    const id = `om_${crypto.randomUUID()}`;
    const text = '把我上周新建的资料按项目归类，不提供检索词。';
    await f.receive(id, text, true, f.prisma, undefined, true);
    const message = await claimNextLarkMessage(f.prisma, f.scope);
    if (!message || message.responder !== 'native')
      throw new Error('Missing native candidate');
    expect(
      await withResponderModel(
        (model) =>
          processLarkResponder(
            f.prisma,
            { ...f.scope, allowedGroupChatIds: [f.chatId] },
            model,
            f.client,
            message,
          ),
        [[reactStep], 500],
      ),
    ).toBe('native');
    await f.receive(id, text, true, f.prisma, undefined, true);
    const before = await f.message(id);
    expect(before.kind).toBe('CODEX_FEISHU_QA');
    expect(f.receipts.reactions).toHaveLength(1);
    expect(
      await f.prisma.job.count({
        where: { invocationId: message.invocationId, capabilityId: native.id },
      }),
    ).toBe(1);
    expect(await f.respond()).toBeNull();
  },
);
isolated('P3 原话题交付权与回执严格一次，拒绝历史协议和正文回传', async (f) => {
  const { claim, gateway, receipt, state, attemptId, executionId } =
    await running(f);
  expect(
    (await gateway.request('native/claim', { attemptId, action: 'user' }, qa))
      .status,
  ).toBe(401);
  expect(
    (
      await gateway.request('native/claim', {
        attemptId,
        action: 'user',
        actorId: 'other',
      })
    ).status,
  ).toBe(400);
  expect((await gateway.request('callback', receipt)).status).toBe(409);
  expect(
    (await gateway.request('callback', { ...receipt, answerText: 'synthetic' }))
      .status,
  ).toBe(400);
  expect((await claim('bot')).status).toBe(200);
  const deliveries = await Promise.all([claim('delivery'), claim('delivery')]);
  expect(deliveries.map((r) => r.status).sort()).toEqual([200, 409]);
  const result = await deliveries.find((r) => r.ok)?.json();
  expect(result).toMatchObject({ target: { chatId: f.chatId } });
  const before = new Date(Date.now() + 11 * 60_000);
  await markStaleLarkDeliveriesUnknown(f.prisma, { ...f.scope, before });
  await markStaleLarkCodexCardsUnknown(f.prisma, f.scope, before);
  expect((await state()).finalReply).toBe('CLAIMED');
  expect((await gateway.request('callback', receipt)).status).toBe(202);
  expect((await gateway.request('callback', receipt)).status).toBe(409);
  await f.poll();
  expect(await state()).toMatchObject({
    finalReply: 'SENT',
    finalText: null,
    codexCardStage: 'COMPLETED',
  });
  expect(
    (await f.prisma.execution.findUniqueOrThrow({ where: { id: executionId } }))
      .answerText,
  ).toBeNull();
  expect(f.receipts.cards).toHaveLength(1);
  expect(f.replies).toHaveLength(0);
});
isolated(
  'P3 只结算本次发出的读取身份，不接受参数、跨任务引用或重复审计',
  async (f) => {
    await enable(f);
    const first = await running(f);
    const second = await running(f);
    const auth = await (await first.claim('user')).json();
    if (
      !auth ||
      typeof auth !== 'object' ||
      !('readId' in auth) ||
      typeof auth.readId !== 'string'
    )
      throw new Error('Missing read authorization receipt');
    const report = {
      action: 'read_finished',
      readId: auth.readId,
      command: 'drive +search',
      elapsedMs: 24,
      outcome: 'RETURNED',
    };
    const submit = (run: typeof first, extra: Record<string, unknown> = {}) =>
      run.gateway.request('native/claim', {
        ...report,
        attemptId: run.attemptId,
        ...extra,
      });
    expect(
      (await submit(first, { command: 'drive +search --query example' }))
        .status,
    ).toBe(400);
    expect((await submit(first, { identity: 'bot' })).status).toBe(400);
    expect((await submit(second)).status).toBe(409);
    expect((await submit(first)).status).toBe(200);
    expect((await submit(first)).status).toBe(409);
    const events = await f.prisma.auditEvent.findMany({
      where: { jobId: first.jobId, action: 'lark.native.read_finished' },
      select: { metadata: true },
    });
    expect(events).toEqual([
      {
        metadata: {
          privateOnly: true,
          command: report.command,
          identity: 'user',
          elapsedMs: 24,
          outcome: 'RETURNED',
        },
      },
    ]);
  },
);
isolated('P3 仅本人只读连接可用，授权变化阻止后续读取与投递', async (f) => {
  await enable(f);
  const { claim } = await running(f);
  expect(await (await claim('user')).json()).toMatchObject({
    authorized: true,
    openId: f.senderOpenId,
  });
  await f.prisma.larkUserConnection.updateMany({
    where: { ...f.scope, actorId: f.actorId },
    data: { grantSequence: { increment: 1 } },
  });
  expect((await claim('user')).status).toBe(409);
  expect((await claim('delivery')).status).toBe(409);
});
isolated('P3 包含额外写权限的连接禁止发放，缺权提示只交付本人', async (f) => {
  await enable(f, true);
  const { claim } = await running(f);
  expect(await (await claim('user')).json()).toEqual({ authorized: false });
  expect(await (await claim('delivery')).json()).toMatchObject({
    target: { userId: f.senderOpenId },
  });
});
isolated(
  'P3 使用私人来源后本人或租户不符，停止当前读取、后续模型与交付',
  async (f) => {
    for (const field of ['openId', 'tenantKey'] as const) {
      await enable(f);
      const { claim, gateway, attemptId } = await running(f);
      expect(await (await claim('user')).json()).toMatchObject({
        authorized: true,
      });
      gateway.identity[field] = 'ou_other';
      expect(await (await claim('user')).json()).toEqual({ authorized: false });
      expect((await claim('delivery')).status).toBe(409);
      expect(
        (
          await gateway.request('native/responses', {
            attemptId,
            request: {
              model: 'synthetic-model',
              stream: true,
              input: [
                {
                  type: 'message',
                  role: 'user',
                  content: [{ type: 'input_text', text: '合成' }],
                },
              ],
              tools: [
                {
                  type: 'function',
                  name: 'exec_command',
                  parameters: { type: 'object' },
                },
              ],
            },
          })
        ).status,
      ).toBe(409);
      expect(gateway.calls.model).toBe(0);
    }
  },
);
isolated(
  'P3 本人只读授权可刷新，续期时实授范围扩大则停止当前任务',
  async (f) => {
    await enable(f);
    const { gateway, claim } = await running(f);
    const where = { ...f.scope, actorId: f.actorId, officeRead: true };
    const expire = () =>
      f.prisma.larkUserConnection.updateMany({
        where,
        data: { accessExpiresAt: new Date(Date.now() - 1) },
      });
    gateway.refreshScopes.push('offline_access', 'drive:drive:readonly');
    await expire();
    expect(await (await claim('user')).json()).toMatchObject({
      authorized: true,
    });
    gateway.refreshScopes.push('docx:document:create');
    await expire();
    expect((await claim('user')).status).toBe(409);
    expect(
      await f.prisma.larkUserConnection.count({
        where: { ...where, nativeReadVerified: true },
      }),
    ).toBe(0);
    expect((await claim('delivery')).status).toBe(409);
  },
);
isolated(
  'P3 续期时必须保持首次受信提交，主体变化后不能领取或投递',
  async (f) => {
    await enable(f);
    const { gateway, claim } = await running(f);
    const original = gateway.commit.sha;
    gateway.commit.workflow_sha = 'b'.repeat(40);
    expect((await claim('context')).status).toBe(401);
    gateway.commit.sha = gateway.commit.workflow_sha;
    expect((await claim('bot')).status).toBe(409);
    expect((await claim('delivery')).status).toBe(409);
    gateway.commit.sha = original;
    gateway.commit.workflow_sha = original;
    gateway.identity.openId = 'ou_different';
    expect(await (await claim('user')).json()).toEqual({ authorized: false });
    gateway.identity.openId = f.senderOpenId;
    gateway.identity.tenantKey = 'different';
    expect(await (await claim('user')).json()).toEqual({ authorized: false });
    await f.prisma.workspaceMember.update({
      where: { id: f.actorId },
      data: { active: false },
    });
    for (const action of ['context', 'user', 'bot', 'delivery'])
      expect((await claim(action)).status).toBe(409);
  },
);
isolated(
  'P3 只有当前执行能消耗原授权预算，旧会话和非本地工具不能送到模型',
  async (f) => {
    const { gateway, attemptId, claim, executionId } = await running(f);
    const active = await f.prisma.execution.findUniqueOrThrow({
      where: { id: executionId },
      select: {
        bootstrapExpiresAt: true,
        callbackClaim: { select: { expiresAt: true } },
      },
    });
    if (!active.callbackClaim || !active.bootstrapExpiresAt)
      throw new Error('Missing deadlines');
    expect(
      active.callbackClaim.expiresAt.getTime() -
        active.bootstrapExpiresAt.getTime(),
    ).toBe(92 * 60000);
    const request = {
      model: 'synthetic-model',
      stream: true,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '合成任务' }],
        },
      ],
      tools: [
        {
          type: 'function',
          name: 'exec_command',
          parameters: { type: 'object' },
        },
      ],
    };
    for (const override of [
      { model: 'other' },
      { previous_response_id: 'old' },
      { tools: [{ type: 'web_search' }] },
    ])
      expect(
        (
          await gateway.request('native/responses', {
            attemptId,
            request: { ...request, ...override },
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await gateway.request('native/claim', {
          attemptId: 'other',
          action: 'context',
        })
      ).status,
    ).toBe(409);
    await f.prisma.larkNativeRun.updateMany({
      where: { message: { invocation: { workspaceId: f.scope.workspaceId } } },
      data: { stepsLeft: 1 },
    });
    expect((await claim('bot')).status).toBe(200);
    expect((await claim('bot')).status).toBe(409);
    expect(
      (await gateway.request('native/responses', { attemptId, request }))
        .status,
    ).toBe(409);
    expect(gateway.calls.model).toBe(0);
    expect((await claim('delivery')).status).toBe(200);
  },
);
isolated('P3 原生工具续轮区分文档引用、分页和敏感数据', async (f) => {
  const { gateway, attemptId } = await running(f);
  const send = (frame: unknown) =>
    gateway.request('native/responses', {
      attemptId,
      request: {
        model: 'synthetic-model',
        stream: true,
        input: [frame],
        tools: [
          {
            type: 'function',
            name: 'exec_command',
            parameters: { type: 'object' },
          },
        ],
      },
    });
  const output = (text: string) => ({
    type: 'function_call_output',
    call_id: 'call',
    output: text,
  });
  const doc =
    '<sheet token="Demo" sheet-id="Sheet"/><synced_reference src-token="Doc"/>';
  for (const text of [
    `${doc} token=synthetic`,
    '<img access-token="synthetic"/>',
    '<sheet token="Demo" password="synthetic"/>',
    '<sheet token="Demo"/> Bearer synthetic',
    '<img token="Demo" url="https://example.test/?signature=synthetic"/>',
  ])
    expect((await send(output(text))).status).toBe(400);
  expect(
    (
      await send({
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: doc }],
      })
    ).status,
  ).toBe(400);
  expect(gateway.calls.model).toBe(0);
  for (const frame of [
    output(doc),
    {
      ...output(doc),
      output: [{ type: 'input_text', text: JSON.stringify({ doc }) }],
    },
    {
      type: 'function_call',
      call_id: 'call',
      name: 'exec_command',
      arguments: JSON.stringify({
        cmd: 'lark-cli drive +search --page-token=demo --as user',
      }),
    },
    {
      type: 'function_call',
      call_id: 'call',
      name: 'write_stdin',
      arguments: JSON.stringify({ session_id: 1, chars: '' }),
    },
  ])
    expect((await send(frame)).status).toBe(200);
  expect(gateway.calls.model).toBe(4);
});
isolated('P3 取消和交付并发时仅允许一方取得执行权', async (f) => {
  const { claim, state } = await running(f);
  const root = (await state()).messageId;
  const [cancel, delivery] = await Promise.all([
    control(f, root),
    claim('delivery'),
  ]);
  if (!cancel) throw new Error('Missing cancellation receipt');
  expect([
    ['requested', 409],
    ['not_cancellable', 200],
  ]).toContainEqual([cancel, delivery.status]);
  expect((await claim('delivery')).status).toBe(409);
});
isolated('P3 取消先于发送阻止所有后续动作', async (f) => {
  const { claim, jobId } = await running(f);
  await requestJobCancellation(f.prisma, {
    jobId,
    requestedByActorId: f.actorId,
  });
  for (const action of ['context', 'bot', 'user', 'delivery'])
    expect((await claim(action)).status).toBe(409);
});

isolated(
  'P3 停止信号无附加能力，须凭本轮未交付停止回执一次结算并释放',
  async (f) => {
    const { claim, jobId, state, gateway, attemptId, executionId, receipt } =
      await running(f);
    const stopped = {
      ...receipt,
      result: { status: 'CANCELLED', stopped: true },
    };
    const budget = () =>
      f.prisma.larkNativeRun.findFirstOrThrow({
        where: { message: { invocation: { job: { id: jobId } } } },
        select: { stepsLeft: true, inputLeft: true, outputLeft: true },
      });
    const before = await budget();
    expect(await (await claim('control')).json()).toEqual({
      status: 'continue',
    });
    expect((await gateway.request('callback', stopped)).status).toBe(409);
    expect(
      (
        await gateway.request('native/claim', {
          action: 'control',
          attemptId,
          model: 'other',
        })
      ).status,
    ).toBe(400);
    expect(await control(f, (await state()).messageId)).toBe('requested');
    expect(await (await claim('control')).json()).toEqual({ status: 'stop' });
    expect(await budget()).toEqual(before);
    expect(
      (
        await gateway.request('callback', {
          ...receipt,
          result: { status: 'CANCELLED' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await gateway.request('callback', {
          ...stopped,
          attemptId: 'another_attempt',
        })
      ).status,
    ).toBe(409);
    for (const status of ['FAILED', 'UNKNOWN', 'TIMED_OUT'])
      expect(
        (await gateway.request('callback', { ...receipt, result: { status } }))
          .status,
      ).toBe(409);
    expect((await gateway.request('callback', receipt)).status).toBe(409);
    for (const action of ['context', 'bot', 'user', 'delivery'])
      expect((await claim(action)).status).toBe(409);
    const replies = await Promise.all([
      gateway.request('callback', stopped),
      gateway.request('callback', stopped),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([202, 409]);
    expect((await claim('control')).status).toBe(409);
    expect((await gateway.request('callback', stopped)).status).toBe(409);
    const saved = await f.stored(jobId);
    expect(saved.status).toBe('CANCELLED');
    expect(saved.attempts).toHaveLength(1);
    expect(saved.attempts[0]?.status).toBe('CANCELLED');
    expect(saved.attempts[0]?.execution?.status).toBe('CANCELLED');
    expect(saved.attempts[0]?.execution?.callbackClaim?.usedAt).toBeInstanceOf(
      Date,
    );
    expect(
      (
        await f.prisma.executionCancellationRequest.findUniqueOrThrow({
          where: { executionId },
        })
      ).status,
    ).toBe('COMPLETED');
    expect(
      await f.prisma.outboxEvent.count({
        where: { jobId, kind: 'EXECUTION_CONVERSATION_RELEASE' },
      }),
    ).toBe(1);
    await f.poll();
    await f.poll();
    expect(await state()).toMatchObject({
      finalReply: 'SKIPPED',
      codexCardStage: 'CANCELLED',
    });
    expect(f.receipts.cards).toHaveLength(1);
    expect(f.replies).toHaveLength(0);
    expect(f.actions.adapter(native.id).calls.cancelRun).toBe(0);
  },
);

isolated(
  'P3 控制与取消回执复核工作流、原轮次、成员与回调有效期，普通失败按对账结算',
  async (f) => {
    const { claim, state, gateway, jobId, executionId, receipt } =
      await running(f);
    const stopped = {
      ...receipt,
      result: { status: 'CANCELLED', stopped: true },
    };
    expect(await control(f, (await state()).messageId)).toBe('requested');
    async function denied() {
      expect((await claim('control')).status).toBe(409);
      expect((await gateway.request('callback', stopped)).status).toBe(409);
      expect((await f.stored(jobId)).status).toBe('RUNNING');
    }
    const sha = gateway.commit.sha;
    gateway.commit.workflow_sha = gateway.commit.sha = 'c'.repeat(40);
    await denied();
    gateway.commit.workflow_sha = gateway.commit.sha = sha;
    const attempt = (number: number) =>
      f.prisma.execution.update({
        where: { id: executionId },
        data: { externalRunAttempt: number },
      });
    await attempt(2);
    await denied();
    await attempt(1);
    const active = (value: boolean) =>
      f.prisma.workspaceMember.update({
        where: { id: f.actorId },
        data: { active: value },
      });
    await active(false);
    await denied();
    await active(true);
    await f.prisma.executionCallbackClaim.update({
      where: { executionId },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    await denied();
    expect(
      await recordExternalExecutionTerminalStatus(f.prisma, {
        executionId,
        status: 'FAILED',
        reason: 'Synthetic failure',
      }),
    ).toBe(true);
    await f.poll();
    expect(await state()).toMatchObject({
      finalReply: 'SKIPPED',
      codexCardStage: 'FAILED',
    });
    expect((await f.stored(jobId)).status).toBe('FAILED');
  },
);

isolated(
  'P3 领取先于首卡时直接显示运行中，过时的排队快照不能发卡',
  async (f) => {
    const jobId = await f.submit(native);
    const { executionId } = await f.dispatch(jobId);
    if (!executionId) throw new Error('缺少原执行');
    const [queued] = await listPendingLarkCodexCards(f.prisma, f.scope);
    if (!queued) throw new Error('缺少首卡');
    expect((await runnerGateway(f, executionId).bootstrap()).status).toBe(200);
    expect(await claimLarkCodexCard(f.prisma, f.scope, queued)).toBeNull();
    await f.poll();
    await f.poll();
    expect(
      await f.prisma.larkMessage.findUniqueOrThrow({
        where: { id: queued.id },
        select: { codexCardStage: true, codexCardDelivery: true },
      }),
    ).toEqual({ codexCardStage: 'RUNNING', codexCardDelivery: 'SENT' });
    expect(f.receipts.cards).toHaveLength(1);
    expect(f.receipts.updates).toHaveLength(0);
  },
);

isolated(
  'P3 原卡更新和正文领取竞争，只有明确未领取时等待，迟到进度不得覆盖完成',
  async (f) => {
    const { claim, gateway, receipt, state } = await running(f);
    expect((await state()).codexCardStage).toBe('QUEUED');
    const [candidate] = await listPendingLarkCodexCards(f.prisma, f.scope);
    if (!candidate?.codexCardMessageId) throw new Error('缺少原卡');
    const claimedAt = await claimLarkCodexCard(f.prisma, f.scope, candidate);
    if (!claimedAt) throw new Error('未领取原卡');
    expect(await (await claim('context')).json()).toMatchObject({
      cardPending: true,
    });
    const busy = await claim('delivery');
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ status: 'card_pending' });
    expect((await state()).finalReply).toBe('PENDING');
    const update = () =>
      finishLarkCodexCard(f.prisma, f.scope, {
        id: candidate.id,
        claimedAt,
        stage: 'RUNNING',
        messageId: candidate.codexCardMessageId ?? undefined,
      });
    await update();
    expect(await (await claim('delivery')).json()).toMatchObject({
      cardId: candidate.codexCardMessageId,
    });
    expect(await claimLarkCodexCard(f.prisma, f.scope, candidate)).toBeNull();
    expect((await gateway.request('callback', receipt)).status).toBe(202);
    await update();
    await f.poll();
    expect(await state()).toMatchObject({
      finalReply: 'SENT',
      codexCardStage: 'COMPLETED',
    });
    expect(f.receipts.cards).toHaveLength(1);
    expect(f.receipts.updates).toHaveLength(0);
  },
);

isolated(
  'P3 已领取的进度独占原卡，失败、超时和取消优先，发送方不占用进度回执',
  async (f) => {
    for (const status of ['FAILED', 'TIMED_OUT', 'CANCELLED'] as const) {
      const { state, gateway, receipt } = await running(f);
      const [candidate] = await listPendingLarkCodexCards(f.prisma, f.scope);
      if (!candidate?.codexCardMessageId) throw new Error('缺少进度卡');
      const claimedAt = await claimLarkCodexCard(f.prisma, f.scope, candidate);
      if (!claimedAt) throw new Error('未领取进度');
      if (status === 'CANCELLED')
        expect(await control(f, (await state()).messageId)).toBe('requested');
      const result =
        status === 'CANCELLED' ? { status, stopped: true } : { status };
      expect(
        (await gateway.request('callback', { ...receipt, result })).status,
      ).toBe(202);
      await finishLarkCodexCard(f.prisma, f.scope, {
        id: candidate.id,
        claimedAt,
        stage: 'RUNNING',
        messageId: candidate.codexCardMessageId,
      });
      await f.poll();
      expect(await state()).toMatchObject({
        finalReply: 'SKIPPED',
        codexCardStage: status,
      });
      expect(await claimLarkCodexCard(f.prisma, f.scope, candidate)).toBeNull();
    }
    expect(f.receipts.cards).toHaveLength(3);
    expect(f.receipts.updates).toHaveLength(3);
    expect(f.replies).toHaveLength(0);
  },
);

isolated('P3 取消或交付先于进度领取时，Worker 不再更新原卡', async (f) => {
  for (const cancel of [true, false]) {
    const { state, claim } = await running(f);
    const [candidate] = await listPendingLarkCodexCards(f.prisma, f.scope);
    if (!candidate) throw new Error('缺少进度');
    if (cancel)
      expect(await control(f, (await state()).messageId)).toBe('requested');
    else expect((await claim('delivery')).status).toBe(200);
    expect(await claimLarkCodexCard(f.prisma, f.scope, candidate)).toBeNull();
    expect(await listPendingLarkCodexCards(f.prisma, f.scope)).toHaveLength(0);
  }
});
isolated('P3 原卡更新送达不明时不再补卡，正文仍只交付一次', async (f) => {
  const { claim, state, gateway, receipt } = await running(f);
  const [candidate] = await listPendingLarkCodexCards(f.prisma, f.scope);
  if (!candidate?.codexCardMessageId) throw new Error('缺少原卡');
  const claimedAt = await claimLarkCodexCard(f.prisma, f.scope, candidate);
  if (!claimedAt) throw new Error('未取得进度更新权');
  await finishLarkCodexCard(f.prisma, f.scope, {
    id: candidate.id,
    claimedAt,
    stage: 'RUNNING',
  });
  await f.poll();
  expect(await (await claim('delivery')).json()).toMatchObject({
    cardId: null,
  });
  expect((await claim('delivery')).status).toBe(409);
  expect((await gateway.request('callback', receipt)).status).toBe(409);
  expect(
    (
      await gateway.request('callback', {
        ...receipt,
        result: { ...receipt.result, card: 'UNAVAILABLE' },
      })
    ).status,
  ).toBe(202);
  await f.poll();
  expect((await state()).finalReply).toBe('SENT');
  expect(f.receipts.cards).toHaveLength(1);
  expect(f.receipts.updates).toHaveLength(0);
  expect(f.replies).toHaveLength(0);
});

isolated('P3 已领取后回调丢失，过期只对账不重发', async (f) => {
  await enable(f);
  const { claim, state, executionId } = await running(f);
  expect(await (await claim('user')).json()).toMatchObject({
    authorized: true,
  });
  expect(await (await claim('delivery')).json()).toMatchObject({
    target: { userId: f.senderOpenId },
  });
  expect((await claim('delivery')).status).toBe(409);
  expect(
    await settleOverdueCodexQuestionExecutions(
      f.prisma,
      new Date(Date.now() + 103 * 60000),
    ),
  ).toContain(executionId);
  expect((await state()).finalReply).toBe('UNKNOWN');
  await f.poll();
  expect(f.replies).toHaveLength(0);
});

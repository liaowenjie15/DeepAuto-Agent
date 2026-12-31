import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  freezeInput,
  invokeLark,
  localCommand,
  readRequest,
} from '../../.github/scripts/feishu-native-cli.mjs';
import { serveNativeBridge } from '../../.github/scripts/feishu-native-runner.mjs';
import { sendNativeReply } from '../../.github/scripts/feishu-native-send.mjs';
import {
  nativeWriter,
  writeRequest,
} from '../../.github/scripts/feishu-native-write.mjs';
import { handleLarkCardAction } from '../../apps/gateway/src/lark-card-action-ingress';
import { createLarkIngress } from '../../apps/gateway/src/lark-ingress';
import {
  claimNextLarkMessage,
  claimNextLarkTaskControl,
  consumeLarkOAuthState,
  createLarkOAuthState,
  officeManagement,
  processLarkTaskControl,
  saveLarkUserConnection,
} from '../../packages/db/src';
import { syntheticRepository } from '../fixtures/execution-matrix';
import {
  db,
  executionFixture,
  native,
  nativeV2,
  redis,
} from '../fixtures/unified-execution';
import { runnerGateway } from '../fixtures/unified-gateway';

afterAll(async () => {
  await redis.quit();
  await db.$disconnect();
});
function isolated(name, body) {
  test(`P4 ${name}`, async () => {
    const f = await executionFixture();
    try {
      await body(f);
    } finally {
      await f.cleanup();
    }
  }, 30000);
}
const base = ['--base-token', 'basSynthetic', '--as', 'bot'];
const table = [
  'base',
  '+table-create',
  ...base,
  '--name',
  'Synthetic',
  '--fields',
  '[{"name":"Name","type":"text"}]',
];
const field = [
  'base',
  '+field-create',
  ...base,
  '--table-id',
  'tblSample',
  '--json',
  '{"type":"text","name":"Note"}',
];
const rows = [
  'base',
  '+record-batch-create',
  ...base,
  '--table-id',
  'tblSample',
  '--json',
  '{"create_records":[{"Name":"A"},{"Name":"B"}]}',
];
const edits = rows
  .with(1, '+record-batch-update')
  .with(
    -1,
    '{"update_records":{"recExampleA":{"Status":"A"},"recExampleB":{"Status":"B"}}}',
  );
const remove = [
  'base',
  '+field-delete',
  ...base,
  '--table-id',
  'tblSample',
  '--field-id',
  'fldSample',
  '--yes',
];
const update = [
  'base',
  '+field-update',
  ...base,
  '--table-id',
  'tblSample',
  '--field-id',
  'fldSample',
  '--json',
  '{"type":"text","name":"Title"}',
  '--yes',
];
const request = (args, occurrence) => writeRequest(args, occurrence).binding;
const grants = (f) => [
  {
    memberId: f.actorId,
    chat: f.chatId,
    resourceHash: request(table).resourceHash,
    visibility: 'shared',
    label: '合成样本',
    commands: [table, field, rows, edits, remove, update].map(
      (a) => request(a).command,
    ),
  },
];
async function configure(f, list = grants(f)) {
  const settings = {
    nativeGrants: list,
    nativeEnabled: true,
    nativeVersion: 2,
    enabled: true,
  };
  await f.prisma.larkOfficePolicy.upsert({
    where: { workspaceId_appId_tenantKey: f.scope },
    create: { ...f.scope, ...settings },
    update: settings,
  });
}
async function run(f, list = grants(f), direct = false) {
  await configure(f, list);
  let jobId;
  if (direct) {
    const id = `om_${crypto.randomUUID()}`;
    const ingress = createLarkIngress(f.prisma, {
      ...f.scope,
      client: f.client,
      botOpenId: 'ou_SyntheticBot',
      allowedGroupChatIds: [f.chatId],
      nativeExecution: true,
    });
    await ingress.handle({
      app_id: f.scope.appId,
      tenant_key: f.scope.tenantKey,
      sender: { sender_type: 'user', sender_id: { open_id: f.senderOpenId } },
      message: {
        message_id: id,
        chat_id: f.chatId,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: '请在我的合成样本中核对并追加一列' }),
        create_time: String(Date.now()),
      },
    });
    expect(await f.respond()).toBe('native');
    jobId = (await f.message(id)).invocation.job.id;
  } else jobId = await f.submit(nativeV2);
  const { executionId, attemptId } = await f.dispatch(jobId);
  if (!executionId || !attemptId) throw new Error('Missing synthetic run');
  const gateway = runnerGateway(f, executionId);
  expect((await gateway.bootstrap(native)).status).toBe(404);
  await f.poll();
  const boot = await gateway.bootstrap();
  expect(boot.status).toBe(200);
  expect((await boot.json()).nativeVersion).toBe(2);
  await f.poll();
  function call(action, body = {}, identity = nativeV2) {
    return gateway.request(
      'native/claim',
      {
        attemptId,
        action,
        ...(action === 'write_issue' && { resourceId: 'basSynthetic' }),
        ...body,
      },
      identity,
    );
  }
  async function claim(action, body = {}) {
    const response = await call(action, body);
    if (response.status !== 200)
      throw new Error(`Denied ${action} ${response.status}`);
    return response.json();
  }
  function callback(result, version = nativeV2.callback) {
    return gateway.request('callback', { attemptId, version, result });
  }
  const state = () =>
    f.prisma.larkMessage.findFirstOrThrow({
      where: { invocation: { job: { id: jobId } } },
    });
  const operations = () =>
    f.prisma.larkToolOperation.findMany({
      where: { nativeAttemptId: attemptId },
      orderBy: { nativeStep: 'asc' },
    });
  const click = async (ticket, wrong = {}) =>
    handleLarkCardAction(
      f.prisma,
      {
        ...f.scope,
        client: f.client,
        botOpenId: 'ou_SyntheticBot',
        allowedGroupChatIds: [f.chatId],
        attachmentCipher: f.cipher,
        nativeExecution: true,
      },
      {
        app_id: f.scope.appId,
        tenant_key: f.scope.tenantKey,
        event_id: crypto.randomUUID(),
        create_time: String(Date.now()),
        context: {
          open_message_id: (await state()).codexCardMessageId,
          open_chat_id: f.chatId,
        },
        operator: { open_id: f.senderOpenId },
        action: { tag: 'button', value: { action: 'native_write', ticket } },
        ...wrong,
      },
      () => true,
    );
  const cancel = async () => {
    await f.receive(
      `om_${crypto.randomUUID()}`,
      '/kill',
      true,
      f.prisma,
      (await state()).messageId,
      true,
    );
    const id = await claimNextLarkTaskControl(f.prisma, {
      ...f.scope,
      lane: 'cancel',
    });
    if (!id) throw new Error('No cancellation');
    await processLarkTaskControl(
      f.prisma,
      {
        ...f.scope,
        ...syntheticRepository(nativeV2),
        allowedGroupChatIds: [f.chatId],
        cipher: f.cipher,
      },
      id,
    );
    return (
      await f.prisma.larkMessage.findUniqueOrThrow({
        where: { id },
        select: { taskControl: true },
      })
    ).taskControl?.outcome;
  };
  return {
    jobId,
    attemptId,
    gateway,
    call,
    claim,
    callback,
    state,
    operations,
    click,
    cancel,
  };
}
const completed = {
  status: 'COMPLETED',
  messageId: 'om_Reply',
  card: 'UPDATED',
};
const cancelled = { status: 'CANCELLED', stopped: true };
const returned = { outcome: 'RETURNED', elapsedMs: 2 };
const unknown = { outcome: 'UNKNOWN', elapsedMs: 5 };

isolated(
  '不同表达与链接只分诊一次，原消息重投不重派，旧版本不能领取',
  async (f) => {
    await configure(f);
    for (const text of [
      '分析仓库 帮忙解释当前结构',
      '最近参与的 PR 有哪些',
      '麻烦修复 https://github.com/example/synthetic 的问题并提交 PR',
      '创建一个飞书多维表格',
      '请在试点表新增一个文本字段。',
    ]) {
      const id = `om_${crypto.randomUUID()}`;
      for (let i = 0; i < 2; i++)
        await f.receive(id, text, true, f.prisma, undefined, true);
      expect(await f.respond()).toBe('native');
      const saved = await f.message(id);
      expect(saved.kind).toBe('CODEX_FEISHU_QA');
      const inv = await f.prisma.invocation.findUniqueOrThrow({
        where: { id: saved.invocationId },
        include: { job: true },
      });
      expect(inv.instruction).toBe(text);
      expect(inv.job?.capabilityId).toBe(nativeV2.id);
      await f.receive(id, text, true, f.prisma, undefined, true);
      expect(await f.respond()).toBeNull();
      expect(f.receipts.reactions.filter((m) => m === id)).toHaveLength(1);
    }
    expect(
      await f.prisma.gitHubAutomationRequest.count({
        where: { workspaceId: f.scope.workspaceId },
      }),
    ).toBe(0);
  },
);

isolated('管理员单独切换版本与范围，关闭后清空旧配置', async (f) => {
  const ingress = createLarkIngress(f.prisma, {
    ...f.scope,
    client: f.client,
    botOpenId: 'ou_SyntheticBot',
    allowedGroupChatIds: [f.chatId],
    nativeExecution: true,
  });
  async function manage(text, command) {
    await ingress.handle({
      app_id: f.scope.appId,
      tenant_key: f.scope.tenantKey,
      sender: { sender_type: 'user', sender_id: { open_id: f.senderOpenId } },
      message: {
        message_id: `om_${crypto.randomUUID()}`,
        chat_id: f.chatId,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
        create_time: String(Date.now()),
      },
    });
    const m = await claimNextLarkMessage(f.prisma, {
      ...f.scope,
      officeManagement: true,
    });
    if (!m || m.responder) throw new Error('Missing management message');
    return officeManagement(
      f.prisma,
      {
        ...f.scope,
        actorId: f.actorId,
        expectedOpenId: f.senderOpenId,
        invocationId: m.invocationId,
        conversationKey: m.conversationKey,
        chatId: m.anchor.chatId,
        chatType: m.chatType,
        allowedGroupChatIds: [f.chatId],
      },
      command,
    );
  }
  expect((await manage('启用飞书云端执行新版', 'native_v2')).kind).toBe(
    'denied',
  );
  await f.prisma.workspaceMember.update({
    where: { id: f.actorId },
    data: { role: 'ADMIN' },
  });
  await manage('开启飞书云端执行', 'enable_native');
  expect(await manage('启用飞书云端执行新版', 'native_v2')).toMatchObject({
    version: 2,
    count: 0,
  });
  const set = (list) =>
    manage(`设置飞书云端写入范围 ${JSON.stringify(list)}`, 'native_grants');
  expect((await set([{ ...grants(f)[0], memberId: 'other' }])).kind).toBe(
    'invalid_native_grants',
  );
  expect(await set(grants(f))).toMatchObject({ version: 2, count: 1 });
  for (const invalid of [
    { chat: 'oc_NotAdmitted' },
    { visibility: 'private' },
    { commands: ['api post'] },
  ])
    expect((await set([{ ...grants(f)[0], ...invalid }])).kind).toBe(
      'invalid_native_grants',
    );
  const active = await f.prisma.larkOfficePolicy.findFirstOrThrow({
    where: f.scope,
  });
  expect(active.nativeGrants).toEqual(grants(f));
  expect(await manage('清空飞书云端写入范围', 'native_clear')).toMatchObject({
    version: 2,
    count: 0,
  });
  expect(await manage('恢复飞书云端执行只读版', 'native_v1')).toMatchObject({
    version: 1,
    count: 0,
  });
  expect((await set(grants(f))).kind).toBe('native_unavailable');
  expect(await manage('启用飞书云端执行新版', 'native_v2')).toMatchObject({
    version: 2,
    count: 0,
  });
  expect(
    (await f.prisma.larkOfficePolicy.findFirstOrThrow({ where: f.scope }))
      .nativeRevision,
  ).toBeGreaterThan(active.nativeRevision);
  expect(await set(grants(f))).toMatchObject({ version: 2, count: 1 });
  await manage('关闭飞书云端执行', 'disable_native');
  expect(
    await f.prisma.larkOfficePolicy.findFirst({ where: f.scope }),
  ).toMatchObject({ nativeVersion: 1, nativeEnabled: false, nativeGrants: [] });
});

isolated(
  '旧策略、新任务默认收紧，不能跨工作流、提交或回调协议领取',
  async (f) => {
    const r = await run(f, []);
    const req = request(table);
    expect((await r.call('write_prepare', req, native)).status).toBe(400);
    expect((await r.call('write_prepare', req)).status).toBe(409);
    await configure(f);
    expect((await r.call('write_prepare', req)).status).toBe(409);
    expect(
      (await r.callback({ status: 'FAILED' }, native.callback)).status,
    ).toBe(400);
    r.gateway.commit.sha = r.gateway.commit.workflow_sha = 'b'.repeat(40);
    expect((await r.call('context')).status).toBe(409);
    expect(await r.operations()).toHaveLength(0);
  },
);

isolated(
  '签发只核同一个目标，撤销 Bot 编辑权或核验中撤权都不会签发',
  async (f) => {
    const r = await run(f);
    const binding = request(field);
    const { operationId } = await r.claim('write_prepare', binding);
    const op = { ...binding, operationId };
    const edit = r.gateway.edit;
    expect(edit.checks).toBe(0);
    expect(
      (
        await r.call('write_prepare', {
          ...binding,
          resourceId: 'basSynthetic',
        })
      ).status,
    ).toBe(400);
    expect(
      (await r.call('write_issue', { ...op, resourceId: undefined })).status,
    ).toBe(400);
    expect(
      (await r.call('write_issue', { ...op, resourceId: 'basDifferent' }))
        .status,
    ).toBe(409);
    expect(edit.checks).toBe(0);
    edit.allowed = false;
    expect((await r.call('write_issue', op)).status).toBe(409);
    expect(edit.checks).toBe(1);
    edit.allowed = true;
    edit.beforeIssue = async () => {
      await f.prisma.larkOfficePolicy.updateMany({
        where: f.scope,
        data: { nativeRevision: { increment: 1 } },
      });
    };
    expect((await r.call('write_issue', op)).status).toBe(409);
    expect(edit.checks).toBe(2);
    expect((await r.operations())[0].nativeIssuedAt).toBeNull();
    expect((await r.claim('write_abandon', op)).status).toBe('rejected');
    expect((await r.call('delivery')).status).toBe(200);
    expect((await r.callback(completed)).status).toBe(202);
    const audit = await f.prisma.auditEvent.findMany({
      where: { jobId: r.jobId },
    });
    expect(
      JSON.stringify([audit, await r.operations()]).includes('basSynthetic'),
    ).toBe(false);
  },
);

isolated(
  '并发领取与重投只产生一个收据，建表后中断不重建，多步操作分别结算',
  async (f) => {
    const r = await run(f);
    const binding = request(table);
    const pair = await Promise.all([
      r.claim('write_prepare', binding),
      r.claim('write_prepare', binding),
    ]);
    expect(pair[0].operationId === pair[1].operationId).toBe(true);
    const op = { ...binding, operationId: pair[0].operationId };
    const issued = await Promise.all([
      r.claim('write_issue', op),
      r.claim('write_issue', op),
    ]);
    expect(
      issued.filter((x) => x.status === 'issued' && x.accessToken),
    ).toHaveLength(1);
    expect(
      issued.filter((x) => x.status === 'unknown' && !x.accessToken),
    ).toHaveLength(1);
    expect((await r.call('delivery')).status).toBe(409);
    for (let i = 0; i < 2; i++)
      expect(
        (await r.claim('write_finished', { ...op, ...returned })).status,
      ).toBe('accepted');
    expect((await r.call('write_finished', { ...op, ...unknown })).status).toBe(
      409,
    );
    expect((await r.claim('write_prepare', binding)).status).toBe('returned');
    for (const args of [field, rows]) {
      const next = request(args);
      const { operationId } = await r.claim('write_prepare', next);
      expect(
        (await r.claim('write_issue', { ...next, operationId })).status,
      ).toBe('issued');
      await r.claim('write_finished', { ...next, operationId, ...returned });
    }
    const ops = await r.operations();
    expect(
      ops.map((o) => [o.nativeStep, o.nativeItems.length, o.state]),
    ).toEqual([
      [1, 1, 'RETURNED'],
      [2, 1, 'RETURNED'],
      [3, 2, 'RETURNED'],
    ]);
    expect(
      ops.every(
        (o) =>
          !o.providerResultEncrypted &&
          !o.snapshotEncrypted.includes('Synthetic'),
      ),
    ).toBe(true);
    expect((await r.call('delivery')).status).toBe(200);
    expect((await r.call('delivery')).status).toBe(409);
    expect((await r.callback(completed)).status).toBe(202);
    expect((await r.callback(completed)).status).toBe(409);
    expect((await r.state()).finalReply).toBe('SENT');
    expect(
      await f.prisma.auditEvent.count({
        where: { jobId: r.jobId, action: 'lark.native.write_finished' },
      }),
    ).toBe(3);
  },
);

isolated(
  '发出记录后超时，未知结果不因改参数、换编号或重发消息而重写',
  async (f) => {
    const r = await run(f);
    const binding = request(rows);
    const prep = await r.claim('write_prepare', binding);
    const op = { ...binding, operationId: prep.operationId };
    await r.claim('write_issue', op);
    await r.claim('write_finished', { ...op, ...unknown });
    expect((await r.claim('write_prepare', binding)).status).toBe('unknown');
    for (const next of [
      request(rows, 2),
      request(table),
      { ...binding, payloadHash: '1'.repeat(64) },
    ])
      expect((await r.call('write_prepare', next)).status).toBe(409);
    expect((await r.call('context')).status).toBe(200);
    expect((await r.call('delivery')).status).toBe(200);
    expect((await r.callback({ status: 'UNKNOWN' })).status).toBe(202);
    expect((await r.state()).finalReply).toBe('UNKNOWN');
    expect((await r.operations()).map((x) => x.state)).toEqual(['UNKNOWN']);
    await f.poll();
    expect(f.replies).toHaveLength(0);
  },
);

isolated(
  '原卡仅本人可批准一次，参数改变、伪票、错卡、跨租户都不能放行',
  async (f) => {
    const r = await run(f);
    const binding = request(remove);
    const prep = await r.claim('write_prepare', binding);
    expect(prep.status).toBe('confirm');
    const op = { ...binding, operationId: prep.operationId };
    expect((await r.claim('write_issue', op)).status).toBe('waiting');
    for (const wrong of [
      { operator: { open_id: 'ou_Different' } },
      { context: { open_message_id: 'om_Wrong', open_chat_id: f.chatId } },
      { tenant_key: 'another' },
    ])
      expect((await r.click(prep.approve, wrong)).toast.type).toBe('warning');
    expect((await r.click('x'.repeat(48))).toast.type).toBe('warning');
    expect((await r.claim('write_status', op)).status).toBe('waiting');
    const decisions = await Promise.all([
      r.click(prep.approve),
      r.click(prep.approve),
    ]);
    expect(
      decisions.filter((d) => d.toast.content.startsWith('已确认')),
    ).toHaveLength(1);
    expect(
      (await r.call('write_issue', { ...op, payloadHash: '2'.repeat(64) }))
        .status,
    ).toBe(409);
    expect(
      (await r.call('write_issue', { ...op, targetHash: '3'.repeat(64) }))
        .status,
    ).toBe(409);
    expect((await r.claim('write_issue', op)).status).toBe('issued');
    expect((await r.claim('write_issue', op)).status).toBe('unknown');
    expect(await r.operations()).toHaveLength(1);
  },
);

for (const reason of ['过期', '拒绝', '撤权', '取消', '额度耗尽', '停用成员'])
  isolated(`${reason}后不再放行待确认步骤`, async (f) => {
    const r = await run(f);
    const binding = request(update);
    const prep = await r.claim('write_prepare', binding);
    expect(prep.status).toBe('confirm');
    const op = { ...binding, operationId: prep.operationId };
    if (reason === '过期')
      await f.prisma.larkWriteConfirmation.updateMany({
        where: { nativeOperationId: op.operationId },
        data: { expiresAt: new Date(0) },
      });
    if (reason === '撤权')
      await f.prisma.larkOfficePolicy.updateMany({
        where: f.scope,
        data: { nativeRevision: { increment: 1 } },
      });
    if (reason === '拒绝') await r.click(prep.decline);
    if (reason === '取消') expect(await r.cancel()).toBe('requested');
    if (reason === '额度耗尽')
      await f.prisma.larkNativeRun.updateMany({
        where: { messageId: (await r.state()).id },
        data: { stepsLeft: 0 },
      });
    if (reason === '停用成员')
      await f.prisma.workspaceMember.update({
        where: { id: f.actorId },
        data: { active: false },
      });
    const click = await r.click(prep.approve);
    expect(click.toast.content.startsWith('已确认')).toBe(false);
    const response = await r.call('write_issue', op);
    const result = await response.json();
    expect(Boolean(result.accessToken)).toBe(false);
    expect((await r.operations())[0].nativeIssuedAt).toBeNull();
    if (reason === '取消') {
      expect((await r.callback(cancelled)).status).toBe(202);
      expect((await r.operations())[0].state).toBe('REJECTED');
    }
  });

isolated(
  '先取得写入权再取消，失联留为未知，关闭后不再发出新操作',
  async (f) => {
    const r = await run(f);
    const binding = request(rows);
    const { operationId } = await r.claim('write_prepare', binding);
    await r.claim('write_issue', { ...binding, operationId });
    expect(await r.cancel()).toBe('requested');
    expect((await r.call('write_prepare', request(field))).status).toBe(409);
    expect((await r.callback(cancelled)).status).toBe(202);
    expect((await r.operations())[0].state).toBe('UNKNOWN');
    expect((await r.state()).finalReply).toBe('SKIPPED');
    let note;
    const updateCard = f.client.updateStatusCard;
    f.client.updateStatusCard = async (anchor, card) => {
      note = card.text;
      return updateCard(anchor, card);
    };
    await f.poll();
    expect(note).toContain('写入结果尚未核实');
    expect(f.receipts.cards).toHaveLength(1);
  },
);

isolated(
  '表单例外只接受与操作、目标和内容完全一致的首次授权，不能用于不同内容',
  async (f) => {
    const send = [
      'base',
      '+form-submit',
      '--as',
      'bot',
      '--share-token',
      'shrSynthetic',
      '--yes',
      '--json',
      '{"fields":{"Score":5}}',
    ];
    const binding = request(send);
    const approved = createHash('sha256')
      .update(
        JSON.stringify([
          binding.command,
          binding.targetHash,
          binding.payloadHash,
        ]),
      )
      .digest('hex');
    const r = await run(f, [
      {
        ...grants(f)[0],
        commands: [binding.command],
        resourceHash: binding.resourceHash,
        approved: [approved],
      },
    ]);
    const prep = await r.claim('write_prepare', binding);
    expect(prep.status).toBe('ready');
    const op = { ...binding, operationId: prep.operationId };
    expect(
      (await r.claim('write_issue', { ...op, resourceId: 'shrSynthetic' }))
        .status,
    ).toBe('issued');
    expect(r.gateway.edit.checks).toBe(0);
    expect(
      (await r.claim('write_finished', { ...op, ...returned })).status,
    ).toBe('accepted');
    expect(
      (
        await r.claim(
          'write_prepare',
          request(send.with(-1, '{"fields":{"Score":4}}')),
        )
      ).status,
    ).toBe('confirm');
  },
);

for (const batch of [rows, edits])
  isolated(
    `模拟 ${batch[1]} 部分写入后进程报错，停止写入，原目标回查仍按本人只读授权`,
    async (f) => {
      await enablePersonalRead(f);
      const r = await run(f);
      const dir = await mkdtemp(join('/tmp', 'bridge-'));
      const unix = join(dir, 'test.sock');
      let writes = 0;
      let reads = 0;
      const commands = [];
      const server = await serveNativeBridge(
        unix,
        { deadline: Date.now() + 60000, nativeVersion: 2 },
        async (action, data) => {
          commands.push(action);
          return r.claim(action, data);
        },
        async () => {
          throw new Error();
        },
        help,
        async (cmd) => {
          if (cmd.identity === 'bot') {
            writes++;
            return { ok: false, text: 'Synthetic interrupted batch' };
          }
          reads++;
          return { ok: true, text: 'One synthetic row' };
        },
      );
      const send = async (args) =>
        (
          await fetch('http://localhost/read', {
            unix,
            method: 'POST',
            body: JSON.stringify(args),
          })
        ).json();
      try {
        expect((await send(batch)).ok).toBe(false);
        expect((await send(batch)).ok).toBe(false);
        expect((await send(field)).ok).toBe(false);
        const lookup = [
          'base',
          batch === rows ? '+record-list' : '+record-get',
          '--base-token',
          'basSynthetic',
          '--table-id',
          'tblSample',
          '--as',
          'user',
        ];
        if (batch === edits) {
          expect((await send(lookup)).ok).toBe(false);
          lookup.push('--record-id', 'recExampleA', '--record-id=recExampleB');
          for (const id of ['recUnknown', 'recExampleA'])
            expect((await send(lookup.with(-1, `--record-id=${id}`))).ok).toBe(
              false,
            );
        }
        expect((await send(lookup.with(5, 'tblOther'))).ok).toBe(false);
        expect((await send(lookup)).ok).toBe(true);
        expect(commands).toEqual([
          'write_prepare',
          'write_issue',
          'write_finished',
          'user',
          'read_finished',
        ]);
        expect([writes, reads]).toEqual([1, 1]);
        const ops = await r.operations();
        expect(ops.map((o) => [o.state, o.nativeItems.length])).toEqual([
          ['UNKNOWN', 2],
        ]);
        const delivery = await r.claim('delivery');
        expect(delivery.target.userId === f.senderOpenId).toBe(true);
        expect(delivery.writeOutcome).toBe('UNKNOWN');
      } finally {
        server.stop(true);
        await rm(dir, { force: true, recursive: true });
      }
    },
  );

isolated(
  '精确允许的首次字段更新不再询问，第二份相同内容需独立批准',
  async (f) => {
    const list = grants(f);
    const binding = request(update);
    list[0].approved = [
      createHash('sha256')
        .update(
          JSON.stringify([
            binding.command,
            binding.targetHash,
            binding.payloadHash,
          ]),
        )
        .digest('hex'),
    ];
    const r = await run(f, list);
    const prep = await r.claim('write_prepare', binding);
    expect(prep.status).toBe('ready');
    const op = { ...binding, operationId: prep.operationId };
    expect((await r.claim('write_issue', op)).status).toBe('issued');
    await r.claim('write_finished', { ...op, ...returned });
    expect((await r.claim('write_prepare', request(update, 2))).status).toBe(
      'confirm',
    );
    expect((await r.operations()).map((o) => o.nativeStep)).toEqual([1, 2]);
  },
);

async function enablePersonalRead(f) {
  await configure(f);
  const scopes = ['offline_access', 'drive:drive:readonly'];
  const value = await createLarkOAuthState(f.prisma, {
    ...f.scope,
    actorId: f.actorId,
    expectedOpenId: f.senderOpenId,
    officeRead: true,
    scopes,
  });
  const state = await consumeLarkOAuthState(f.prisma, value, f.scope);
  await saveLarkUserConnection(f.prisma, {
    state,
    appId: f.scope.appId,
    openId: f.senderOpenId,
    tenantKey: f.scope.tenantKey,
    cipher: f.cipher,
    tokens: {
      accessToken: crypto.randomUUID(),
      refreshToken: crypto.randomUUID(),
      accessExpiresAt: new Date(Date.now() + 600000),
      refreshExpiresAt: new Date(Date.now() + 3600000),
      scopes,
    },
  });
}
isolated('读取过个人资料不能将其写入共享目标', async (f) => {
  await enablePersonalRead(f);
  const r = await run(f);
  expect((await r.claim('user')).authorized).toBe(true);
  expect((await r.call('write_prepare', request(field))).status).toBe(409);
  expect((await r.claim('delivery')).target.userId).toBe(f.senderOpenId);
});
const help = join(import.meta.dir, '../fixtures/feishu-native-write-help.sh');

test('P4 仅咨询和预览不申请身份，输入按字节冻结，拒绝越界和多身份', async () => {
  for (const args of [
    ['base', '--help'],
    ['schema', 'docs'],
    [...table, '--dry-run'],
    ['sheets', '+cells-set', '--print-schema'],
  ])
    expect(localCommand(args)).toBe(true);
  const dir = await mkdtemp(join(process.cwd(), 'synthetic-'));
  const file = join(dir, 'input.json');
  const body = field.at(-1);
  try {
    await writeFile(file, body);
    const name = file.slice(process.cwd().length + 1);
    const frozen = await freezeInput([...field.slice(0, -1), `@${name}`], dir);
    await writeFile(file, '{}');
    const pipe = await freezeInput(
      [...field.slice(0, -1), '-'],
      dir,
      Readable.from([body]),
    );
    expect(request(pipe)).toEqual(request(field));
    expect(request(field.with(-1, `[${body}]`))).toEqual(request(field));
    const append = [
      'docs',
      '+update',
      '--as',
      'bot',
      '--doc',
      'docSynthetic',
      '--command',
      'append',
      '--content',
      '<p>demo</p>',
    ];
    expect(request(append)).toEqual(request([...append, '--doc-format=xml']));
    expect(request(frozen)).toEqual(request(field));
    expect(
      request([...field.slice(0, -1), '{"name":"Note","type":"text"}']),
    ).toEqual(request(field));
    await symlink(file, `${file}.link`);
    for (const bad of [
      `@${file}`,
      `@${name}.link`,
      '@../input.json',
      `@${name}/..`,
    ])
      await expect(
        freezeInput([...field.slice(0, -1), bad], dir),
      ).rejects.toThrow();
    for (const bad of [
      Buffer.alloc(65537, 65),
      Buffer.from([255]),
      Buffer.from([0]),
    ])
      await expect(
        freezeInput(['--content', '-'], dir, Readable.from([bad])),
      ).rejects.toThrow();
    for (const args of [
      [...field, '--profile', 'other'],
      [...field, '--as=user'],
      [...field, '--endpoint', 'other'],
      [...field, '--base-token', 'another'],
      [...field, '--yes'],
      [...field, '--dry-run=false'],
      [...field.slice(0, -1), '@input.json'],
      [...field.slice(0, -1), '[{}]'],
      field.with(-1, `[[${body}]]`),
      ['api', 'POST', '/'],
      ['base', '+field-create', '--as', 'user'],
      ['base', '+table-delete', ...base],
      [
        'base',
        '+form-submit',
        '--share-token',
        'shareA',
        '--json',
        '{"fields":{"k":"v"},"attachments":{"file":["a"]}}',
        '--as',
        'bot',
      ],
    ])
      expect(() => request(args)).toThrow();
    expect(
      request([
        'docs',
        '+update',
        '--as',
        'bot',
        '--doc',
        'docSynthetic',
        '--command',
        'overwrite',
        '--content',
        'a',
      ]).risk,
    ).toBe('high-risk-write');
    expect(
      request([
        'sheets',
        '+cells-set',
        '--as',
        'bot',
        '--spreadsheet-token',
        'sheetSynthetic',
        '--sheet-id',
        'sheet',
        '--range',
        'A1',
        '--cells',
        '[[{"value":1}]]',
        '--allow-overwrite',
      ]).risk,
    ).toBe('high-risk-write');
    expect(request(remove).risk).toBe('high-risk-write');
    expect(request(rows).items[0] === request(rows).items[1]).toBe(false);
    expect(request(field).payloadHash === request(update).payloadHash).toBe(
      false,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('P4 单元格只接收官方静态值对象，锚点与真实范围一致，默认禁止覆盖', () => {
  const prefix = [
    'sheets',
    '+cells-set',
    '--as',
    'bot',
    '--spreadsheet-token',
    'sheetSynthetic',
    '--sheet-id',
    'sheet',
    '--range',
  ];
  const matrix =
    '[[{"value":1},{"value":"标题"}],[{"value":false},{"value":2}]]';
  const anchor = [...prefix, 'Z9', '--cells', matrix];
  const normal = writeRequest(anchor);
  const bounded = writeRequest([
    ...prefix,
    'Z9:AA10',
    '--cells',
    matrix,
    '--allow-overwrite=false',
  ]);
  expect(normal.binding).toEqual(bounded.binding);
  expect(normal.binding.risk).toBe('write');
  expect(normal.argv).toContain('Z9:AA10');
  expect(normal.argv).toContain('--allow-overwrite=false');
  expect(normal.binding.items).toHaveLength(2);
  const overwrite = writeRequest([...anchor, '--allow-overwrite=true']);
  expect(overwrite.binding.payloadHash).not.toBe(normal.binding.payloadHash);
  expect(overwrite.binding.risk).toBe('high-risk-write');
  for (const bad of [
    '[[1]]',
    '[[{"value":"=SUM(A1:A2)"}]]',
    '[[{"formula":"=2"}]]',
    '[[{"value":"x","note":"outside"}]]',
    '[[{"value":true}],[]]',
  ])
    expect(() => request([...prefix, 'A1', '--cells', bad])).toThrow();
  for (const badRange of ['A1:A1', 'Z9:AA11', 'A1:Z9', 'X1:Z100', 'ZZZ1'])
    expect(() => request([...prefix, badRange, '--cells', matrix])).toThrow();
});

test('P4 独立进程只得到一种身份，输出上限及诊断脱敏', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'synthetic-'));
  const cli = join(dir, 'synthetic.sh');
  try {
    await writeFile(
      cli,
      `#!/bin/sh
set -eu
case "$1" in
  both) test -z "\${LARKSUITE_CLI_USER_ACCESS_TOKEN:-}"; test -n "\${LARKSUITE_CLI_TENANT_ACCESS_TOKEN:-}"; printf 'bot';;
  user) test -n "\${LARKSUITE_CLI_USER_ACCESS_TOKEN:-}"; test -z "\${LARKSUITE_CLI_TENANT_ACCESS_TOKEN:-}"; printf 'user';;
  spill) printf '%s' "$LARKSUITE_CLI_TENANT_ACCESS_TOKEN" >&2; exit 2;;
  invalid) printf 'Invalid column type' >&2; exit 2;;
  large) head -c 131073 /dev/zero;;
esac`,
      { mode: 0o700 },
    );
    const auth = { appId: 'synthetic', accessToken: crypto.randomUUID() };
    for (const identity of ['user', 'bot'])
      expect(
        (
          await invokeLark(
            cli,
            [identity === 'user' ? 'user' : 'both'],
            identity,
            auth,
          )
        ).text,
      ).toBe(identity);
    expect((await invokeLark(cli, ['invalid'], 'bot', auth)).text).toContain(
      'Invalid column type',
    );
    const spill = await invokeLark(cli, ['spill'], 'bot', auth);
    expect(spill.ok).toBe(false);
    expect(spill.text.includes(auth.accessToken)).toBe(false);
    expect((await invokeLark(cli, ['large'], 'bot', auth)).ok).toBe(false);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

isolated(
  '受信 Runner 按本地帮助校验和纠错，实际签发后掉线只对账',
  async (f) => {
    const r = await run(f);
    let outbound = 0;
    const issued = [];
    const writer = nativeWriter(
      { nativeVersion: 2, deadline: Date.now() + 60000 },
      async (action, inputs) => {
        issued.push(action);
        return r.claim(action, inputs);
      },
      async (cmd, auth) => {
        if (cmd.identity !== 'bot' || !auth.accessToken) throw new Error();
        outbound++;
        if (cmd.args[1] === '+record-batch-create')
          throw new Error('synthetic transport');
        return { ok: true, text: 'synthetic result' };
      },
      help,
    );
    expect((await writer([...field.slice(0, -1), 'not-json'])).ok).toBe(false);
    expect(issued).toHaveLength(0);
    expect((await writer(table)).ok).toBe(true);
    const duplicate = await writer(table);
    expect(duplicate.ok).toBe(true);
    expect(duplicate.text).not.toContain('synthetic result');
    expect(outbound).toBe(1);
    expect((await writer(field)).ok).toBe(true);
    expect((await writer(rows)).ok).toBe(false);
    expect((await writer(rows, 2)).ok).toBe(false);
    expect(outbound).toBe(3);
    expect((await r.operations()).map((x) => x.state)).toEqual([
      'RETURNED',
      'RETURNED',
      'UNKNOWN',
    ]);
    expect(issued.filter((a) => a === 'write_issue')).toHaveLength(3);
  },
);

isolated(
  '高风险受信定义不能降级，真实确认之前无业务出站，只更新原卡',
  async (f) => {
    const r = await run(f);
    expect(
      (
        await r.call('write_prepare', {
          ...request(remove),
          risk: 'write',
          yes: false,
        })
      ).status,
    ).toBe(400);
    let outbound = 0;
    let approvals = 0;
    const writer = nativeWriter(
      { nativeVersion: 2, deadline: Date.now() + 60000 },
      r.claim,
      async (cmd) => {
        expect(cmd.args).toContain('--yes');
        outbound++;
        return { ok: true, text: 'synthetic result' };
      },
      help,
      async (_executable, card, request) => {
        expect(request.impact).toContain('字段 …mple');
        expect(request.impact).not.toContain('fldSample');
        expect(request.impact).not.toContain('tblSample');
        expect(outbound).toBe(0);
        expect(card.cardId).toBe((await r.state()).codexCardMessageId);
        approvals++;
        return (await r.click(card.approve)).toast.type === 'info';
      },
    );
    expect((await writer(remove)).ok).toBe(true);
    expect(approvals).toBe(1);
    expect(outbound).toBe(1);
    expect((await r.operations())[0].state).toBe('RETURNED');
    expect(f.receipts.cards).toHaveLength(1);
  },
);

isolated(
  '私聊可交替领取本人读取与单步 Bot 私有写入，撤销本人授权后停止',
  async (f) => {
    await enablePersonalRead(f);
    const list = grants(f);
    list[0].chat = 'direct';
    list[0].visibility = 'private';
    const r = await run(f, list, true);
    const user = await r.claim('user');
    expect(user.authorized).toBe(true);
    await r.claim('read_finished', {
      readId: user.readId,
      command: 'base +field-list',
      elapsedMs: 1,
      outcome: 'RETURNED',
    });
    const binding = request(field);
    const { operationId } = await r.claim('write_prepare', binding);
    const op = { ...binding, operationId };
    const bot = await r.claim('write_issue', op);
    expect(bot.status).toBe('issued');
    expect(
      Boolean(bot.accessToken) && bot.accessToken !== user.accessToken,
    ).toBe(true);
    expect(
      (await r.claim('write_finished', { ...op, ...returned })).status,
    ).toBe('accepted');
    expect((await r.claim('user')).authorized).toBe(true);
    await f.prisma.larkUserConnection.updateMany({
      where: { ...f.scope, actorId: f.actorId },
      data: { nativeReadVerified: false },
    });
    expect((await r.call('write_prepare', request(rows))).status).toBe(409);
    expect((await r.call('delivery')).status).toBe(409);
    expect((await r.operations()).map((o) => o.state)).toEqual(['RETURNED']);
  },
);

for (const reason of ['撤权', '取消'])
  isolated(`已签发后${reason}仍结算原回执，结果不再交给模型`, async (f) => {
    const r = await run(f);
    let recorded;
    let writes = 0;
    const writer = nativeWriter(
      { nativeVersion: 2, deadline: Date.now() + 60000 },
      async (action, body) => {
        const res = await r.claim(action, body);
        if (action === 'write_finished') recorded = res.status;
        return res;
      },
      async () => {
        writes++;
        if (reason === '取消') await r.cancel();
        else
          await f.prisma.larkOfficePolicy.updateMany({
            where: f.scope,
            data: { nativeRevision: { increment: 1 } },
          });
        return { ok: true, text: 'synthetic private output' };
      },
      help,
    );
    const response = await writer(field);
    expect(response.ok).toBe(false);
    expect(response.text).not.toContain('synthetic private output');
    expect(recorded).toBe('recorded');
    expect((await writer(table)).ok).toBe(false);
    expect(writes).toBe(1);
    expect((await r.operations()).map((o) => o.state)).toEqual(['RETURNED']);
    if (reason === '取消')
      expect((await r.callback(cancelled)).status).toBe(202);
  });

isolated(
  '签发后响应丢失不再领权，后续仅核对原目标，最终答复与业务状态独立',
  async (f) => {
    const r = await run(f);
    let issues = 0;
    let outbound = 0;
    const writer = nativeWriter(
      { nativeVersion: 2, deadline: Date.now() + 60000 },
      async (action, body) => {
        const value = await r.claim(action, body);
        if (action === 'write_issue') {
          issues++;
          throw new Error('synthetic dropped response');
        }
        return value;
      },
      async () => {
        outbound++;
        throw new Error();
      },
      help,
    );
    expect((await writer(rows)).text).toContain('may have reached');
    expect((await writer(rows, 2)).ok).toBe(false);
    const check = [
      'base',
      '+record-list',
      '--as',
      'user',
      '--base-token',
      'basSynthetic',
      '--table-id',
      'tblSample',
    ];
    expect(writer.permitsRead(readRequest([...check, '--limit=1'], {}))).toBe(
      true,
    );
    for (const other of [
      check.with(-1, 'tblOther'),
      check.with(5, 'basOther'),
      [...check, '--table-id=tblOther'],
      [...check, '--params', '{}'],
      ['base', '+field-list', ...check.slice(2)],
      ['drive', '+search', '--as', 'user'],
    ])
      expect(writer.permitsRead(readRequest(other, {}))).toBe(false);
    expect(issues).toBe(1);
    expect(outbound).toBe(0);
    expect((await r.operations()).map((o) => o.state)).toEqual(['UNKNOWN']);
    expect((await r.call('write_prepare', request(field))).status).toBe(409);
    expect((await r.call('delivery')).status).toBe(200);
    expect((await r.callback(completed)).status).toBe(202);
    expect((await r.operations())[0].state).toBe('UNKNOWN');
  },
);

isolated(
  '审计失败与准备、签发和回执同事务回滚，不能返回未记录的结果',
  async (f) => {
    let fault;
    let count = 0;
    const prisma = f.prisma.$extends({
      query: {
        auditEvent: {
          async create({ args, query }) {
            if (args.data.action === fault) {
              count++;
              throw new Error('Synthetic audit interruption');
            }
            return query(args);
          },
        },
      },
    });
    const r = await run({ ...f, prisma });
    const binding = request(table);
    fault = 'lark.native.write_prepared';
    expect((await r.call('write_prepare', binding)).status).toBe(409);
    expect(await r.operations()).toHaveLength(0);
    fault = 'lark.native.write_issued';
    const { operationId } = await r.claim('write_prepare', binding);
    const op = { ...binding, operationId };
    expect((await r.call('write_issue', op)).status).toBe(409);
    expect((await r.operations())[0].nativeIssuedAt).toBeNull();
    fault = 'lark.native.write_finished';
    expect((await r.claim('write_issue', op)).status).toBe('issued');
    expect(
      (await r.call('write_finished', { ...op, ...returned })).status,
    ).toBe(409);
    expect((await r.operations())[0].state).toBe('CLAIMED');
    expect((await r.claim('write_issue', op)).status).toBe('unknown');
    expect(count).toBe(3);
    expect((await r.callback({ status: 'FAILED' })).status).toBe(202);
    expect((await r.operations())[0].state).toBe('UNKNOWN');
  },
);

for (const fault of ['prepare', 'finish', 'dropped'])
  isolated(`收据链路失联保持写入事实并释放交付权 ${fault}`, async (f) => {
    const r = await run(f);
    let calls = 0;
    const writer = nativeWriter(
      { nativeVersion: 2, deadline: Date.now() + 60000 },
      async (action, data) => {
        if (action === 'write_finished' && fault === 'finish')
          throw new Error('Synthetic unsent receipt');
        const result = await r.claim(action, data);
        if (
          (action === 'write_prepare' && fault === 'prepare') ||
          (action === 'write_finished' && fault === 'dropped')
        )
          throw new Error('Synthetic response loss');
        return result;
      },
      async () => {
        calls++;
        return { ok: true, text: 'synthetic result' };
      },
      help,
    );
    expect((await writer(field)).ok).toBe(false);
    expect((await writer(field)).ok).toBe(false);
    expect(calls).toBe(fault === 'prepare' ? 0 : 1);
    const outcome =
      fault === 'prepare'
        ? 'REJECTED'
        : fault === 'finish'
          ? 'UNKNOWN'
          : 'RETURNED';
    expect((await r.operations()).map((o) => o.state)).toEqual([outcome]);
    const delivery = await r.claim('delivery');
    expect(delivery.writeOutcome).toBe(outcome);
    const dir = await mkdtemp(join(process.cwd(), 'synthetic-'));
    try {
      const exe = join(dir, 'notify.sh');
      const title =
        fault === 'prepare'
          ? '已停止后续写入'
          : fault === 'finish'
            ? '写入结果待核对'
            : '已回复';
      await writeFile(
        exe,
        `#!/bin/sh
set -eu
test "$1" = im
case "$2" in
  +messages-reply) test "$(cat)" = 'synthetic answer'; printf '{"data":{"message_id":"om_Reply"}}';;
  messages) test "$3" = patch; test "$5" = 'fixture-card'; grep -q '${title}'; printf 'patched';;
  *) exit 1;;
esac`,
        { mode: 0o700 },
      );
      const receipt = await sendNativeReply(
        exe,
        'synthetic-execution',
        delivery,
        'synthetic answer',
      );
      expect(receipt).toEqual(completed);
      expect((await r.callback(receipt)).status).toBe(202);
      expect((await r.state()).finalReply).toBe('SENT');
      expect((await r.operations())[0].state).toBe(outcome);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

test('P4 Unix 桥拒绝本地预览透传、跨版本和混合身份，仅正确版本能写', async () => {
  for (const version of [1, 2]) {
    const dir = await mkdtemp(join('/tmp', 'bridge-'));
    const unix = join(dir, 'bridge.sock');
    let bridge;
    const claims = [];
    let outbound = 0;
    try {
      bridge = await serveNativeBridge(
        unix,
        { nativeVersion: version, deadline: Date.now() + 60000 },
        async (action) => {
          claims.push(action);
          if (action === 'write_prepare')
            return { status: 'ready', operationId: 'synthetic' };
          if (action === 'write_issue')
            return {
              status: 'issued',
              accessToken: crypto.randomUUID(),
              appId: 'synthetic',
              deadline: Date.now() + 4000,
            };
          if (action === 'write_finished') return { status: 'accepted' };
          throw new Error();
        },
        () => {
          throw new Error();
        },
        help,
        async () => {
          outbound++;
          return { ok: true, text: 'done' };
        },
      );
      const send = async (args) =>
        (
          await fetch('http://localhost/read', {
            unix,
            method: 'POST',
            body: JSON.stringify(args),
          })
        ).json();
      for (const args of [
        [...field, '--as', 'user'],
        [...field, '--help'],
        [...field, '--dry-run'],
        [...field, '--dry-run=false'],
        ['schema', 'docs'],
        ['base', '+field-create', '--as', 'user'],
      ])
        expect((await send(args)).ok).toBe(false);
      expect(claims).toHaveLength(0);
      expect((await send(field)).ok).toBe(version === 2);
      expect(claims).toEqual(
        version === 2 ? ['write_prepare', 'write_issue', 'write_finished'] : [],
      );
      expect(outbound).toBe(version === 2 ? 1 : 0);
    } finally {
      bridge?.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  }
});

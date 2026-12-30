import { expect, test } from 'bun:test';
import { deliverOfficeNotices } from '../../apps/worker/src/lark-office-notice';
import { processOfficeMessage } from '../../apps/worker/src/lark-office-runtime';
import { officeReadScopes } from '../../packages/contracts/src';
import {
  beginOfficeRead,
  checkOfficeRead,
  claimLarkDelivery,
  claimNextAttachmentMessage,
  claimNextLarkMessage,
  claimNextLarkTaskControl,
  claimOfficeResult,
  claimOfficeRun,
  consumeLarkOAuthState,
  createLarkOAuthState,
  expireOfficeReads,
  failOfficeRun,
  finishLarkProcessing,
  getLarkUserAccessToken,
  heartbeatOfficeRun,
  listOfficeWakes,
  liveOfficeLeases,
  markStaleLarkMessagesUnknown,
  officeManagement,
  officeRoute,
  processLarkTaskControl,
  saveLarkUserConnection,
  sweepOfficeRuns,
  takeOfficeSupplements,
} from '../../packages/db';

import { createOfficeFixture } from '../fixtures/lark-office';

const {
  db,
  workspaceId,
  appId,
  tenantKey,
  actorId,
  openId,
  scope,
  cipher,
  owner,
  answer,
  bodyMarker,
  granted,
  token,
  tokens,
  calls,
  directMessages,
  replies,
  modelInputs,
  steps,
  config,
  services,
  client,
  runtimeConfig,
  ingress,
  event,
  pump,
  gateway,
  enqueue,
  claim,
  asOwner,
  run,
  leased,
  grantState,
  grant,
  command,
  doc,
  authorizationLink,
  callback,
  scenario,
} = createOfficeFixture();
test('首次群聊查询仅私发授权，回调单次恢复，跨来源资料与派生回复只交付给本人', async () => {
  const message = await enqueue(
    '帮我从上周的会、私聊、文档、妙记和日历汇总未结任务',
    true,
  );
  expect(await run(message)).toBe('handled');
  expect(replies).toHaveLength(0);
  const url = authorizationLink(directMessages[0]);
  expect(url.searchParams.get('scope')?.split(' ')).toEqual([
    ...officeReadScopes,
  ]);
  expect(await claimNextLarkMessage(db, scope)).toBeNull();
  const statuses = await Promise.all([callback(url), callback(url)]);
  expect(statuses.map((r) => r.status).sort()).toEqual([200, 400]);
  expect(scenario.exchanges).toBe(1);
  const resumed = await claim();
  expect(resumed.invocationId).toBe(message.invocationId);
  expect(resumed.officeRead).toBe(true);
  steps.push(
    { name: 'read_skill', args: { path: 'lark-vc/SKILL.md' } },
    { name: 'cli_help', args: { command: 'im' } },
    command('vc', '+search', '--query', '项目'),
    command('minutes', '+search', '--query', '项目'),
    command('drive', '+search', '--query', '项目'),
    doc,
    command('im', '+messages-search', '--query', '项目', '--chat-type', 'p2p'),
    command('task', '+get-my-tasks', '--complete=false'),
    command('calendar', '+agenda'),
    answer,
  );
  expect(await run(resumed)).toBe('handled');
  expect(calls).toEqual([
    'vc +search',
    'minutes +search',
    'drive +search',
    'docs +fetch',
    'im +messages-search',
    'task +get-my-tasks',
    'calendar +agenda',
  ]);
  expect(modelInputs.at(-1)).toContain(bodyMarker);
  expect(directMessages[1]).toBe(answer);
  expect(replies).toEqual(['结果已私聊发送给发起人。']);
  const stored = await db.larkMessage.findUniqueOrThrow({
    where: { id: message.id },
  });
  expect(stored.finalText).toBeNull();
  expect(stored.officeContextEncrypted).toStartWith('v1:');
  expect(stored.finalReply).toBe('SENT');
  const audit = JSON.stringify(
    await db.auditEvent.findMany({ where: { workspaceId } }),
  );
  for (const value of [answer, bodyMarker, token, 'docSynthetic', '项目'])
    expect(audit).not.toContain(value);
  expect(await claimNextLarkMessage(db, scope)).toBeNull();
  scenario.intent = 'followup';
  steps.push(
    command('im', '+messages-mget', '--message-ids', 'om_source'),
    answer,
  );
  const follow = await enqueue(
    '他后来怎么说的？',
    false,
    stored.finalReplyMessageId ?? undefined,
  );
  expect(await run(follow)).toBe('handled');
  expect(
    modelInputs.filter((s) => s.includes('Choose the next read')).at(-2),
  ).toContain('om_source');
  expect(
    modelInputs.filter((s) => s.includes('Choose the next read')).at(-2),
  ).not.toContain(bodyMarker);
  expect(replies.at(-1)).toBe(answer);
  expect(calls.at(-1)).toBe('im +messages-mget');
}, 15000);

test('只有原群对每个来源都有可见证据才能在原群交付', async () => {
  await grant([...granted, 'sheets:spreadsheet:read']);
  steps.push(doc, answer);
  await run(await enqueue('总结群内共享文档', true));
  expect(replies).toEqual([answer]);
  expect(directMessages).toHaveLength(0);
  steps.push(doc, command('docs', '+fetch', '--doc=docPrivate'), answer);
  await run(await enqueue('比较这两个文档', true));
  expect(directMessages).toEqual([answer]);
  expect(replies.at(-1)).not.toContain(answer);
  expect(calls.filter((c) => c === 'acl')).toHaveLength(3);
  const sheet = command(
    'sheets',
    '+cells-get',
    '--spreadsheet-token=docSynthetic',
    '--sheet-id=sheet',
    '--range=A1:B2',
  );
  scenario.readData = { ranges: [{ cells: [[bodyMarker]] }] };
  steps.push(sheet, answer);
  await run(await enqueue('查表格', true));
  expect(directMessages).toEqual([answer, answer]);
  expect(replies.at(-1)).not.toContain(answer);
  expect(calls.filter((c) => c === 'acl')).toHaveLength(3);
  scenario.readData = {
    spreadsheet_token: 'docSynthetic',
    ranges: [{ cells: [[bodyMarker]] }],
  };
  steps.push(sheet, answer);
  await run(await enqueue('查群共享表格', true));
  expect(replies.at(-1)).toBe(answer);
  expect(calls.filter((c) => c === 'acl')).toHaveLength(4);
});
test('私聊未知后不可重复发或回落原群', async () => {
  await grant();
  scenario.failDelivery = true;
  const message = await enqueue('查一对一聊天', true);
  steps.push(command('im', '+messages-search', '--query', '私聊'), answer);
  await expect(run(message)).rejects.toThrow();
  const row = await db.larkMessage.findUniqueOrThrow({
    where: { id: message.id },
  });
  expect(row.finalReply).toBe('UNKNOWN');
  expect(row.processingState).toBe('UNKNOWN');
  expect(row.officeContextEncrypted).toBeNull();
  expect(await claimNextLarkMessage(db, scope)).toBeNull();
  expect(replies).toEqual(['请先核对是否收到回复，本次不会自动重发。']);
  expect(directMessages).toHaveLength(1);
});
test('错误授权人、过期及乱序回调不能覆盖或恢复旧请求', async () => {
  const message = await enqueue('查我的日程');
  await run(message);
  scenario.wrongIdentity = true;
  const url = authorizationLink(replies[0]);
  expect((await callback(url)).status).toBe(400);
  expect((await callback(url)).status).toBe(400);
  expect(await db.larkUserConnection.count({ where: { workspaceId } })).toBe(0);
  await expireOfficeReads(db, scope, new Date(Date.now() + 600000));
  expect(
    (await db.larkMessage.findUniqueOrThrow({ where: { id: message.id } }))
      .processingState,
  ).toBe('FAILED');
  const old = await grantState();
  const now = await grant();
  expect(
    await saveLarkUserConnection(db, {
      state: old,
      appId,
      tenantKey,
      openId,
      cipher,
      tokens: tokens(),
    }),
  ).toBe(false);
  expect(
    (await db.larkUserConnection.findFirstOrThrow({ where: { workspaceId } }))
      .grantSequence,
  ).toBe(now);
});
test('授权等待过期只向本人说明一次，重复清理和迟到的回调不能启动检索', async () => {
  const message = await enqueue('查我的日程', true);
  await run(message);
  const link = authorizationLink(directMessages[0]);
  const afterExpiry = new Date(Date.now() + 301000);
  await Promise.all([
    expireOfficeReads(db, scope, afterExpiry),
    expireOfficeReads(db, scope, afterExpiry),
  ]);
  expect(
    await db.larkNotification.count({
      where: {
        workspaceId,
        messageId: message.id,
        kind: 'OFFICE_TERMINAL',
        state: 'PENDING',
      },
    }),
  ).toBe(1);
  await Promise.all([
    deliverOfficeNotices(db, config, client, services),
    deliverOfficeNotices(db, config, client, services),
  ]);
  expect(directMessages).toHaveLength(2);
  expect(directMessages[1]).toContain('未开始检索');
  expect(directMessages[1]).not.toMatch(/https?:|日程/);
  expect(replies).toEqual([]);
  expect((await callback(link)).status).toBe(400);
  expect(await listOfficeWakes(db, config)).toEqual([]);
  expect(calls).toHaveLength(0);
});

test('回调恢复后进程在交接前退出，普通超时扫描只留下一个未知终态提示', async () => {
  const m = await enqueue('查我的日程');
  await run(m);
  expect((await callback(authorizationLink(replies[0]))).status).toBe(200);
  expect((await claim()).id).toBe(m.id);
  const scan = { ...scope, before: new Date(Date.now() + 601000) };
  expect(await markStaleLarkMessagesUnknown(db, scan)).toBe(1);
  expect(await markStaleLarkMessagesUnknown(db, scan)).toBe(0);
  expect(
    await db.larkMessage.findUnique({ where: { id: m.id } }),
  ).toMatchObject({
    processingState: 'UNKNOWN',
    finalReply: 'SKIPPED',
  });
  await deliverOfficeNotices(db, config, client, services);
  await deliverOfficeNotices(db, config, client, services);
  expect(replies).toHaveLength(2);
  expect(replies[1]).toContain('不会自动重跑');
  expect(calls).toHaveLength(0);
  expect(await listOfficeWakes(db, config)).toEqual([]);
});

test('授权不足时工具逐项拒绝，写入连接与办公只读凭据隔离', async () => {
  const writes = ['offline_access', 'base:record:create'];
  const state = await grantState(false, writes);
  const legacy = tokens(writes);
  legacy.accessToken = crypto.randomUUID();
  expect(
    await saveLarkUserConnection(db, {
      state,
      appId,
      tenantKey,
      openId,
      cipher,
      tokens: legacy,
    }),
  ).toBe(true);
  await grant(['offline_access', 'task:task:read']);
  expect(
    await getLarkUserAccessToken(db, {
      ...owner,
      requiredScopes: ['base:record:create'],
      cipher,
      refresh: services.oauth.refresh,
    }),
  ).toBe(legacy.accessToken);
  steps.push(doc, command('task', '+get-my-tasks'), answer);
  await run(await enqueue('把任务和文档合到一起'));
  expect(calls).toEqual(['task +get-my-tasks']);
  expect(replies[0]).toContain('补充飞书授权');
  expect(await db.larkUserConnection.count({ where: { workspaceId } })).toBe(2);
  const control = await enqueue('解除飞书授权');
  expect(await run(control)).toEqual({
    text: expect.stringContaining('写入和文档评论不受影响'),
  });
  expect(
    await getLarkUserAccessToken(db, {
      ...owner,
      requiredScopes: ['base:record:create'],
      cipher,
      refresh: services.oauth.refresh,
    }),
  ).toBe(legacy.accessToken);
  expect(
    await db.larkUserConnection.count({
      where: { workspaceId, officeRead: true },
    }),
  ).toBe(0);
});
test('中途撤权后不得把已取得的结果传给模型，也不得发送答案', async () => {
  await grant();
  const message = await enqueue('总结文档');
  steps.push(doc, answer);
  scenario.onRead = async () => {
    await db.workspaceMember.update({
      where: { id: actorId },
      data: { active: false },
    });
  };
  await expect(run(message)).rejects.toThrow();
  expect(modelInputs.join('')).not.toContain(bodyMarker);
  expect(replies).toHaveLength(0);
  expect(directMessages).toHaveLength(0);
});
test('仅管理员可管理开关，解除授权同时使已领取的回调和历史引用失效', async () => {
  await grant();
  const old = await grantState();
  const read = await enqueue('读取文件');
  steps.push(doc, answer);
  await run(read);
  await db.workspaceMember.update({
    where: { id: actorId },
    data: { role: 'MEMBER' },
  });
  const control = await enqueue('关闭飞书办公检索');
  expect(await run(control)).toEqual({
    text: '仅工作区管理员可以管理办公检索。',
  });
  await finishLarkProcessing(db, {
    id: control.id,
    workspaceId,
    state: 'COMPLETED',
  });
  const revoke = await enqueue('解除飞书授权');
  expect(await officeManagement(db, asOwner(revoke), 'revoke')).toEqual({
    kind: 'revoked',
  });
  expect(
    await saveLarkUserConnection(db, {
      state: old,
      appId,
      tenantKey,
      openId,
      cipher,
      tokens: tokens(),
    }),
  ).toBe(false);
  expect(
    await db.larkMessage.count({
      where: {
        officeContextEncrypted: { not: null },
        invocation: { workspaceId },
      },
    }),
  ).toBe(0);
});
test('续期权限收窄立即生效且不会恢复未授予范围', async () => {
  const grantId = await grant([
    'offline_access',
    'task:task:read',
    'search:message',
  ]);
  const m = await enqueue('查询待办');
  await beginOfficeRead(db, asOwner(m), m.instruction, false);
  const request = await leased(m);
  await db.larkUserConnection.updateMany({
    where: { workspaceId },
    data: { accessExpiresAt: new Date() },
  });
  const access = await getLarkUserAccessToken(db, {
    ...owner,
    officeGrant: grantId,
    requiredScopes: ['search:message'],
    cipher,
    refresh: async () =>
      tokens(['offline_access', 'task:task:read', 'base:record:update']),
  });
  expect(access).toBeNull();
  expect(await checkOfficeRead(db, request)).toEqual([
    'offline_access',
    'task:task:read',
  ]);
});

test('群内 @ 经真实入口入队，授权通知结果未知时保留原请求，回调恢复后只交付一次', async () => {
  const incoming = event('请帮我从上周的聊天和会议中汇总进展', true);
  await ingress.handle(incoming);
  await ingress.handle(incoming);
  scenario.failDelivery = true;
  await pump();
  await pump();
  const [waiting] = await db.larkMessage.findMany({
    where: { invocation: { workspaceId } },
    include: { notifications: true },
  });
  if (!waiting) throw new Error('Message missing');
  expect(waiting.kind).toBe('CONVERSATION');
  expect(waiting.processingState).toBe('WAITING_OAUTH');
  expect(waiting.finalReply).toBe('PENDING');
  expect(waiting.notifications.map((n) => n.state)).toEqual(['UNKNOWN']);
  expect(
    await claimLarkDelivery(db, {
      workspaceId,
      invocationId: waiting.invocationId,
      kind: 'finalReply',
    }),
  ).toBeNull();
  expect(directMessages).toHaveLength(1);
  expect(replies).toHaveLength(0);
  expect((await callback(authorizationLink(directMessages[0]))).status).toBe(
    200,
  );
  steps.push(
    command('im', '+messages-search', '--query=进展'),
    command('vc', '+search', '--query=进展'),
    answer,
  );
  scenario.failDelivery = false;
  await Promise.all([pump(), pump()]);
  await pump();
  expect(calls).toEqual(['im +messages-search', 'vc +search']);
  expect(
    modelInputs.filter((s) => s.includes('Classify this untrusted')),
  ).toHaveLength(1);
  expect(directMessages.slice(1)).toEqual([answer]);
  expect(replies).toEqual(['结果已私聊发送给发起人。']);
  expect(
    await db.larkMessage.count({
      where: {
        invocation: { workspaceId },
        processingState: 'COMPLETED',
        finalReply: 'SENT',
        finalText: null,
      },
    }),
  ).toBe(1);
}, 15000);

test('取消等待授权的原消息后回调不得恢复或绑定新授权', async () => {
  await ingress.handle(event('查查我昨天参加的会议'));
  await pump();
  const link = authorizationLink(replies[0]);
  await ingress.handle(event('/cancel'));
  const id = await claimNextLarkTaskControl(db, { ...scope, lane: 'cancel' });
  if (!id) throw new Error('No control');
  await processLarkTaskControl(db, runtimeConfig, id);
  expect((await callback(link)).status).toBe(400);
  expect(await db.larkUserConnection.count({ where: { workspaceId } })).toBe(0);
  expect(
    await db.larkMessage.count({
      where: {
        invocation: { workspaceId },
        cancelledAt: { not: null },
        finalReply: 'SKIPPED',
      },
    }),
  ).toBe(1);
  expect(await claimNextLarkMessage(db, scope)).toBeNull();
});

test('恢复后的只读请求排在已经入队的同会话附件之后', async () => {
  const waiting = await enqueue('查日历');
  await run(waiting);
  await db.workspaceRepository.create({
    data: { workspaceId, providerRepositoryId: config.repositoryId },
  });
  await ingress.handle(event('/attachment status'));
  const attachment = await db.larkMessage.findFirstOrThrow({
    where: { invocation: { workspaceId }, kind: 'ATTACHMENT' },
  });
  expect((await callback(authorizationLink(replies[0]))).status).toBe(200);
  expect(await claimNextLarkMessage(db, scope)).toBeNull();
  const claimed = await claimNextAttachmentMessage(db, {
    ...config,
    enabled: true,
  });
  expect(claimed?.id).toBe(attachment.id);
  expect(await claimNextLarkMessage(db, scope)).toBeNull();
  await finishLarkProcessing(db, {
    id: attachment.id,
    workspaceId,
    state: 'COMPLETED',
  });
  expect((await claim()).id).toBe(waiting.id);
});

test('不同主题需明确引用，会议和妙记只保留结构化定位符，过期后不能再读', async () => {
  await grant();
  scenario.readData = {
    items: [{ id: 'meetingSynthetic', display_info: bodyMarker }],
  };
  steps.push(command('vc', '+search', '--query=例会'), answer);
  await run(await enqueue('查上周例会'));
  const first = replies[0];
  expect(first).toBe(answer);
  scenario.readData = {
    items: [{ token: 'minuteSynthetic', display_info: bodyMarker }],
  };
  steps.push(command('minutes', '+search', '--query=例会'), answer);
  await run(await enqueue('查昨天的妙记'));
  scenario.intent = 'followup';
  await run(await enqueue('继续查'));
  expect(replies.at(-1)).toContain('多个可能的话题');
  steps.push(
    command('minutes', '+detail', '--minute-tokens=minuteSynthetic'),
    answer,
  );
  await run(await enqueue('再找一下具体信息', false, 'om_reply_2'));
  expect(
    modelInputs.filter((s) => s.includes('Choose the next read')).at(-2),
  ).toContain('minuteSynthetic');
  expect(
    modelInputs.filter((s) => s.includes('Choose the next read')).at(-2),
  ).not.toContain('meetingSynthetic');
  expect(
    modelInputs.filter((s) => s.includes('Choose the next read')).at(-2),
  ).not.toContain(bodyMarker);
  await expireOfficeReads(db, scope, new Date(Date.now() + 25 * 3600000));
  expect(
    await db.larkMessage.count({
      where: {
        invocation: { workspaceId },
        officeContextEncrypted: { not: null },
      },
    }),
  ).toBe(0);
  expect(
    await run(await enqueue('再找一下会议', false, 'om_reply_1')),
  ).toMatchObject({ text: expect.stringContaining('有效资料引用') });
  expect(calls).toHaveLength(3);
});

test('临时签名链接、嵌套鉴权信息和撤权后的正文不能进入下一次模型请求', async () => {
  await grant();
  for (const content of [
    JSON.stringify({ user_access_token: bodyMarker }),
    `https://example.invalid/download?X-Tos-Signature=${bodyMarker}`,
  ]) {
    scenario.readData = { content };
    steps.push(doc, answer);
    await run(await enqueue('查合成文档'));
    expect(replies.at(-1)).not.toContain(answer);
    expect(modelInputs.join('')).not.toContain(bodyMarker);
  }
  scenario.onRead = async () => {
    await db.larkOfficePolicy.updateMany({
      where: scope,
      data: { enabled: false },
    });
  };
  await ingress.handle(event('查日历'));
  steps.push(command('calendar', '+agenda'), answer);
  await pump();
  await pump();
  expect(replies).toHaveLength(2);
  expect(
    await db.larkMessage.count({
      where: {
        invocation: { workspaceId },
        processingState: 'FAILED',
        finalReply: 'SKIPPED',
      },
    }),
  ).toBe(1);
});

test('并发刷新只领取一次，换证未确认或本地保存失败后不会重复使用旧凭据', async () => {
  for (const failure of ['none', 'provider', 'persist']) {
    let refreshCount = 0;
    const sequence = await grant();
    await db.larkUserConnection.updateMany({
      where: { ...scope, grantSequence: sequence },
      data: { accessExpiresAt: new Date() },
    });
    const refreshed = tokens();
    refreshed.accessToken = crypto.randomUUID();
    const input = {
      ...owner,
      officeGrant: sequence,
      requiredScopes: ['task:task:read'],
      cipher:
        failure === 'persist'
          ? {
              ...cipher,
              encrypt() {
                throw new Error('synthetic store failure');
              },
            }
          : cipher,
      refresh: async () => {
        refreshCount++;
        if (failure === 'provider') throw new Error('synthetic timeout');
        return refreshed;
      },
    };
    const responses = await Promise.allSettled(
      Array.from({ length: 4 }, () => getLarkUserAccessToken(db, input)),
    );
    expect(responses.filter((r) => r.status === 'rejected')).toHaveLength(
      failure === 'persist' ? 1 : 0,
    );
    expect(
      responses.filter(
        (r) => r.status === 'fulfilled' && r.value === refreshed.accessToken,
      ),
    ).toHaveLength(failure === 'none' ? 4 : 0);
    const current = await getLarkUserAccessToken(db, input);
    expect(current === refreshed.accessToken).toBe(failure === 'none');
    expect(refreshCount).toBe(1);
    const saved = await db.larkUserConnection.findFirstOrThrow({
      where: { ...scope, grantSequence: sequence },
    });
    expect(Boolean(saved.refreshUncertainAt)).toBe(failure !== 'none');
    expect(saved.accessTokenEncrypted).not.toContain(refreshed.accessToken);
  }
}, 35000);

test('另一会话正在刷新时不发送重复授权，等待后按新权限核验全部请求', async () => {
  const sequence = await grant();
  await db.larkUserConnection.updateMany({
    where: { ...scope, grantSequence: sequence },
    data: { accessExpiresAt: new Date() },
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const refreshed = tokens(['offline_access', 'task:task:read']);
  refreshed.accessToken = crypto.randomUUID();
  let count = 0;
  const input = {
    ...owner,
    officeGrant: sequence,
    cipher,
    requiredScopes: ['task:task:read'],
    async refresh() {
      count++;
      started.resolve();
      await finish.promise;
      return refreshed;
    },
  };
  const first = getLarkUserAccessToken(db, input);
  await started.promise;
  const message = await enqueue('查询我的任务', true);
  const current = asOwner(message);
  const admitted = await beginOfficeRead(
    db,
    current,
    message.instruction,
    false,
  );
  const guard = checkOfficeRead(db, await leased(message));
  const retained = getLarkUserAccessToken(db, input);
  const narrowed = getLarkUserAccessToken(db, {
    ...input,
    requiredScopes: ['search:message'],
  });
  finish.resolve();
  const results = await Promise.all([first, retained, narrowed, guard]);
  expect(admitted).toEqual({ kind: 'ready', grant: sequence });
  expect(count).toBe(1);
  expect(
    results[0] === refreshed.accessToken &&
      results[1] === refreshed.accessToken,
  ).toBe(true);
  expect(results[2]).toBeNull();
  expect(results[3]).toEqual(refreshed.scopes);
  expect(
    await db.larkNotification.count({
      where: { workspaceId, kind: 'OFFICE_AUTH' },
    }),
  ).toBe(0);
});

test('管理员关闭时停止等待中的请求，重新开启后旧回调仍不可用，命令不进入模型', async () => {
  await ingress.handle(event('查我的日程', true));
  await pump();
  const url = authorizationLink(directMessages[0]);
  for (const text of ['关闭飞书办公检索', '开启飞书办公检索', '飞书授权状态']) {
    await ingress.handle(event(text));
    await pump();
  }
  expect(modelInputs).toHaveLength(1);
  expect(replies[0]).toContain('已关闭');
  expect(replies[1]).toContain('已开启');
  expect(replies[2]).toContain('尚未授权');
  expect((await callback(url)).status).toBe(400);
  expect(scenario.exchanges).toBe(0);
  expect(
    await db.larkMessage.count({
      where: { invocation: { workspaceId }, processingState: 'WAITING_OAUTH' },
    }),
  ).toBe(0);
  expect(
    await db.larkMessage.count({
      where: { invocation: { workspaceId }, finalText: { not: null } },
    }),
  ).toBe(0);
});

test('应用、租户、成员与只读用途均须匹配，重复参数不得消耗有效授权', async () => {
  await expect(grantState(true, ['base:record:create'])).rejects.toThrow(
    'scope',
  );
  await expect(grantState(false, ['search:message'])).rejects.toThrow('scope');
  const state = await createLarkOAuthState(db, {
    ...owner,
    officeRead: true,
    scopes: officeReadScopes,
  });
  for (const wrong of [
    { appId: 'foreign' },
    { tenantKey: 'foreign' },
    { workspaceId: 'foreign' },
  ]) {
    expect(
      await consumeLarkOAuthState(db, state, { ...scope, ...wrong }),
    ).toBeNull();
  }
  for (const extra of ['&state=other', '&code=other']) {
    expect(
      (await gateway.request(`/callback?code=synthetic&state=${state}${extra}`))
        .status,
    ).toBe(400);
  }
  expect(scenario.exchanges).toBe(0);
  const received = await gateway.request(
    `/callback?code=synthetic&state=${state}`,
  );
  expect(received.status).toBe(200);
  expect(received.headers.get('cache-control')).toBe('no-store');
  expect(scenario.exchanges).toBe(1);
  const message = await enqueue('查我的会议');
  await expect(
    checkOfficeRead(db, {
      ...asOwner(message),
      expectedOpenId: 'ou_foreign',
      lease: {
        messageId: message.id,
        leaseOwner: 'wrong',
        generation: 1,
        deadlineAt: new Date(),
      },
      grant: 1n,
    }),
  ).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

test('原有确认、建表、明确写入和明确禁止检索的请求不进入办公分类，咨询与举例不申请授权', async () => {
  async function ordinary(text: string) {
    const message = await enqueue(text);
    expect(await run(message)).toBeNull();
    await finishLarkProcessing(db, {
      id: message.id,
      workspaceId,
      state: 'COMPLETED',
    });
  }
  for (const text of [
    '帮我创建一个飞书多维表格',
    '确认创建 v2',
    '确认删除这条记录',
    '授权新增字段',
    '先给我一个多维表格的建表方案，说明新建后需要哪些字段',
    '请不要搜索我的聊天记录',
    '请发起 PR',
    '执行吧',
  ])
    await ordinary(text);
  expect(modelInputs).toHaveLength(0);
  scenario.intent = 'other';
  for (const text of [
    '怎么查一对一聊天记录？',
    '假设有一次项目例会，给个纯示例',
    '晚上好',
  ])
    await ordinary(text);
  expect(modelInputs).toHaveLength(3);
  expect(await db.larkOAuthState.count({ where: { workspaceId } })).toBe(0);
  expect(calls).toEqual([]);
  scenario.intent = 'search';
  await grant();
  steps.push(command('drive', '+search', '--query=项目'), answer);
  await run(await enqueue('查上周修改过的项目文档，不要修改原文'));
  expect(calls).toEqual(['drive +search']);
  expect(replies).toEqual([answer]);
});

test('只有同一筛选条件下成功取得下一页才消除部分结果提示，游标不进入追问引用', async () => {
  await grant();
  const first = command('im', '+messages-search', '--query=例会');
  const next = command(
    'im',
    '+messages-search',
    '--page-token=pageSynthetic',
    '--query=例会',
  );
  scenario.onRead = async (q) => {
    scenario.readData = q.flags.has('page-token')
      ? {
          messages: [{ message_id: 'om_next', content: bodyMarker }],
          has_more: false,
        }
      : {
          messages: [{ message_id: 'om_first', content: bodyMarker }],
          has_more: true,
          page_token: 'pageSynthetic',
        };
  };
  steps.push(
    first,
    command(
      'im',
      '+messages-search',
      '--page-token=pageSynthetic',
      '--query=其他',
    ),
    answer,
  );
  await run(await enqueue('查例会的发言'));
  expect(replies[0]).toContain('部分查询');
  steps.push(first, next, answer);
  await run(await enqueue('分页查例会的发言'));
  expect(replies[1]).toBe(answer);
  scenario.intent = 'followup';
  steps.push(command('im', '+messages-mget', '--message-ids=om_next'), answer);
  await run(await enqueue('看看第二条', false, 'om_reply_2'));
  expect(
    modelInputs.filter((s) => s.includes('Choose the next read')).at(-2),
  ).toContain('om_next');
  expect(
    modelInputs.filter((s) => s.includes('Choose the next read')).at(-2),
  ).not.toContain('pageSynthetic');
});

test('引用受原会话、发起人、仍在准入范围的原群和授权版次约束', async () => {
  await grant();
  const initial = event('查我和同事的私聊', true);
  await ingress.handle(initial);
  steps.push(
    command('im', '+messages-search', '--query=项目', '--chat-type=p2p'),
    answer,
  );
  await pump();
  expect(directMessages).toEqual([answer]);
  const origin = initial.message.message_id;
  const followReceipt = event('接着查一下', true);
  await ingress.handle({
    ...followReceipt,
    message: {
      ...followReceipt.message,
      root_id: origin,
      parent_id: 'om_reply_1',
    },
  });
  const acknowledged = await claim();
  expect(
    await officeRoute(db, asOwner(acknowledged), acknowledged.instruction),
  ).toEqual({ resume: false, followup: true });
  await finishLarkProcessing(db, {
    id: acknowledged.id,
    workspaceId,
    state: 'COMPLETED',
  });
  const peer = {
    ...scope,
    actorId: `${workspaceId}-peer`,
    expectedOpenId: 'ou_peer',
  };
  await db.workspaceMember.create({
    data: {
      id: peer.actorId,
      workspaceId,
      larkOpenId: peer.expectedOpenId,
      role: 'MEMBER',
    },
  });
  const raw = await createLarkOAuthState(db, {
    ...peer,
    scopes: officeReadScopes,
    officeRead: true,
  });
  const state = await consumeLarkOAuthState(db, raw, scope);
  if (!state) throw new Error('Missing peer state');
  expect(
    await saveLarkUserConnection(db, {
      state,
      appId,
      tenantKey,
      openId: peer.expectedOpenId,
      cipher,
      tokens: tokens(),
    }),
  ).toBe(true);
  const follow = event('他怎么说？', true);
  follow.sender.sender_id.open_id = peer.expectedOpenId;
  await ingress.handle({
    ...follow,
    message: { ...follow.message, root_id: origin, parent_id: 'om_reply_1' },
  });
  const other = await claim();
  expect(other.actorId).toBe(peer.actorId);
  expect(
    await officeRoute(db, { ...asOwner(other), ...peer }, other.instruction),
  ).toEqual({ resume: false, followup: false });
  await finishLarkProcessing(db, {
    id: other.id,
    workspaceId,
    state: 'COMPLETED',
  });
  const unrelated = await enqueue('继续', true, origin);
  expect(
    await officeRoute(db, asOwner(unrelated), unrelated.instruction),
  ).toEqual({ resume: false, followup: false });
  await finishLarkProcessing(db, {
    id: unrelated.id,
    workspaceId,
    state: 'COMPLETED',
  });
  const p2p = await enqueue('继续', false, 'om_direct_1');
  const current = asOwner(p2p);
  expect(await officeRoute(db, current, p2p.instruction)).toEqual({
    resume: false,
    followup: true,
  });
  expect(
    await officeRoute(
      db,
      { ...current, allowedGroupChatIds: [] },
      p2p.instruction,
    ),
  ).toEqual({ resume: false, followup: false });
  await grant();
  expect(await officeRoute(db, current, p2p.instruction)).toEqual({
    resume: false,
    followup: false,
  });
  expect(calls).toHaveLength(1);
}, 15000);

test('刷新失败只给本人固定提示，发送前身份不再匹配时不得交付资料', async () => {
  const grantId = await grant();
  await db.larkUserConnection.updateMany({
    where: { ...scope, grantSequence: grantId },
    data: { accessExpiresAt: new Date() },
  });
  await ingress.handle(event('查我的会议', true));
  await pump();
  await pump();
  expect(directMessages).toHaveLength(1);
  expect(directMessages[0]).toContain('重新授权飞书');
  expect(replies).toHaveLength(0);
  expect(calls).toEqual([]);
  expect(
    await db.larkMessage.count({
      where: {
        invocation: { workspaceId },
        processingState: 'FAILED',
        finalReply: 'SKIPPED',
      },
    }),
  ).toBe(1);
  await grant();
  scenario.onRead = async () => {
    scenario.wrongIdentity = true;
  };
  steps.push(doc, answer);
  await ingress.handle(event('总结这份文档', true));
  await pump();
  await pump();
  expect(directMessages).toHaveLength(1);
  expect(replies).toHaveLength(0);
  expect(
    await db.larkMessage.count({
      where: {
        invocation: { workspaceId },
        processingState: 'FAILED',
        finalReply: 'SKIPPED',
      },
    }),
  ).toBe(2);
});

test('读取审计写入失败时不调用飞书，不把错误、资料或模型答复发回会话', async () => {
  await grant();
  const message = await enqueue('帮我查昨天的消息', true);
  let rejected = 0;
  const blocked = db.$extends({
    query: {
      auditEvent: {
        async create({ args, query }) {
          if (args.data.action === 'lark.office.read') {
            rejected++;
            throw new Error('Synthetic audit failure');
          }
          return query(args);
        },
      },
    },
  });
  const clientWithBlockedAudit = new Proxy(db, {
    get(target, key) {
      return key === '$transaction'
        ? blocked.$transaction.bind(blocked)
        : Reflect.get(target, key);
    },
  });
  await expect(run(message, clientWithBlockedAudit)).rejects.toThrow(
    'Office audit unavailable',
  );
  expect(
    (
      await db.larkOfficeRun.findUniqueOrThrow({
        where: { messageId: message.id },
      })
    ).reason,
  ).toBe('AUDIT');
  expect(rejected).toBe(1);
  expect(calls).toEqual([]);
  expect(replies).toEqual([]);
  expect(directMessages).toEqual([]);
  expect(modelInputs).toHaveLength(1);
});

test('办公领取竞争、超十分钟普通回收、续期、失联换代与旧执行隔离', async () => {
  await grant();
  const message = await enqueue('查上周的日程', true);
  await processOfficeMessage(db, config, services, client, message);
  expect(calls).toHaveLength(0);
  const [wake] = await listOfficeWakes(db, config);
  if (!wake) throw new Error('Missing wake');
  expect(Object.keys(wake).sort()).toEqual(['generation', 'messageId']);
  const claims = await Promise.all(
    Array.from({ length: 4 }, () =>
      claimOfficeRun(db, config, wake, crypto.randomUUID()),
    ),
  );
  expect(claims.filter(Boolean)).toHaveLength(1);
  const first = claims.find(Boolean);
  if (!first) throw new Error('Missing lease');
  await db.larkMessage.update({
    where: { id: message.id },
    data: { processingStartedAt: new Date(Date.now() - 670000) },
  });
  expect(
    await markStaleLarkMessagesUnknown(db, {
      ...scope,
      before: new Date(Date.now() - 600000),
    }),
  ).toBe(0);
  expect(await heartbeatOfficeRun(db, first.request)).toBe(true);
  const current = first.request.lease;
  expect(await liveOfficeLeases(db, config, [current])).toContain(
    current.leaseOwner,
  );
  // 回收扫描使用数据库时钟。显式构造已到期租约，避免宿主机与数据库的毫秒偏差。
  await db.larkOfficeRun.update({
    where: { messageId: message.id },
    data: { leaseUntil: new Date(0) },
  });
  await Promise.all([sweepOfficeRuns(db, config), sweepOfficeRuns(db, config)]);
  expect(
    await db.larkOfficeRun.findUniqueOrThrow({
      where: { messageId: message.id },
      select: { generation: true, leaseOwner: true, leaseUntil: true },
    }),
  ).toEqual({ generation: 2, leaseOwner: null, leaseUntil: null });
  expect(await heartbeatOfficeRun(db, first.request)).toBe(false);
  expect((await liveOfficeLeases(db, config, [current])).size).toBe(0);
  expect(
    await claimOfficeRun(db, config, wake, crypto.randomUUID()),
  ).toBeNull();
  const next = await db.larkOfficeRun.update({
    where: { messageId: message.id },
    data: { availableAt: new Date(0) },
  });
  expect(next.generation).toBe(2);
  expect(next.deadlineAt).toEqual(current.deadlineAt);
  const second = await claimOfficeRun(
    db,
    config,
    { ...wake, generation: 2 },
    crypto.randomUUID(),
  );
  if (!second) throw new Error('Recovery missing');
  await expect(checkOfficeRead(db, first.request)).rejects.toThrow();
  await expect(
    claimOfficeResult(db, first.request, 'private', [], 'COMPLETE'),
  ).rejects.toThrow();
  await checkOfficeRead(db, second.request, { name: 'identity', index: 1 });
  await db.larkOfficeRun.update({
    where: { messageId: message.id },
    data: { leaseUntil: new Date(0) },
  });
  await sweepOfficeRuns(db, config);
  const ended = await db.larkMessage.findUniqueOrThrow({
    where: { id: message.id },
  });
  expect(ended.processingState).toBe('UNKNOWN');
  expect(ended.finalReply).toBe('SKIPPED');
  expect(await listOfficeWakes(db, config)).toHaveLength(0);
});

test('同成员跨话题并发限额与临时失败最多两次共享原截止', async () => {
  await grant();
  for (let i = 0; i < 3; i++)
    await processOfficeMessage(
      db,
      config,
      services,
      client,
      await enqueue('查文档', true),
    );
  const wakes = await listOfficeWakes(db, config);
  expect(wakes).toHaveLength(3);
  const claims = await Promise.all(
    wakes.map((w) => claimOfficeRun(db, config, w, crypto.randomUUID())),
  );
  expect(claims.filter(Boolean)).toHaveLength(2);
  const run = claims.find(Boolean);
  if (!run) throw new Error('Missing lease');
  const { messageId, deadlineAt } = run.request.lease;
  let attempt = run;
  for (let generation = 1; generation <= 3; generation++) {
    await failOfficeRun(db, attempt.request, 'TRANSIENT');
    const saved = await db.larkOfficeRun.findUniqueOrThrow({
      where: { messageId },
    });
    expect(saved.deadlineAt).toEqual(deadlineAt);
    if (generation === 3) {
      expect(saved.availableAt).toBeNull();
      expect(saved.reason).toBe('TRANSIENT');
      break;
    }
    expect(saved.generation).toBe(generation + 1);
    expect(saved.availableAt?.getTime()).toBeGreaterThan(Date.now());
    await db.larkOfficeRun.update({
      where: { messageId },
      data: { availableAt: new Date(0) },
    });
    const again = await claimOfficeRun(
      db,
      config,
      { messageId, generation: generation + 1 },
      crypto.randomUUID(),
    );
    if (!again) throw new Error('Retry missing');
    attempt = again;
  }
});

test('投递已领取后失联只标记未知，硬截止不再领取，通知只能发送一次', async () => {
  await grant();
  const message = await enqueue('查文档', true);
  await processOfficeMessage(db, config, services, client, message);
  const req = await leased(message);
  await takeOfficeSupplements(db, req, true);
  await claimOfficeResult(db, req, 'private', [], 'PARTIAL');
  await db.larkMessage.update({
    where: { id: message.id },
    data: { finalReplyAt: new Date(0) },
  });
  await sweepOfficeRuns(db, config);
  expect(
    await db.larkMessage.findUnique({ where: { id: message.id } }),
  ).toMatchObject({ processingState: 'UNKNOWN', finalReply: 'UNKNOWN' });
  expect(await listOfficeWakes(db, config)).toHaveLength(0);
  const slow = await enqueue('查日程');
  await processOfficeMessage(db, config, services, client, slow);
  await db.larkOfficeRun.update({
    where: { messageId: slow.id },
    data: { deadlineAt: new Date(0) },
  });
  await sweepOfficeRuns(db, config);
  expect(await listOfficeWakes(db, config)).toHaveLength(0);
  for (let i = 0; i < 3; i++)
    await Promise.all([
      deliverOfficeNotices(db, config, client, services),
      deliverOfficeNotices(db, config, client, services),
    ]);
  expect(replies.sort()).toEqual(
    [
      '请先核对是否收到回复，本次不会自动重发。',
      '本次任务已超时，请缩小范围后重新提问。',
    ].sort(),
  );
  expect(directMessages).toHaveLength(0);
});

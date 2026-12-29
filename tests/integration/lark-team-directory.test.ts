import { expect, test } from 'bun:test';
import { processOfficeMessage } from '../../apps/worker/src/lark-office-runtime';
import {
  listTeamMembers,
  resolveTeamMember,
  resolveTeamMembers,
  saveGitHubIdentityBinding,
  saveLarkUserConnection,
} from '../../packages/db';
import { createOfficeFixture } from '../fixtures/lark-office';

const {
  db,
  workspaceId,
  actorId,
  appId,
  tenantKey,
  openId,
  cipher,
  tokens,
  grantState,
  grant,
  granted,
  enqueue,
  run,
  scenario,
  calls,
  client,
  config,
  event,
  ingress,
  claim,
  command,
  replies,
  steps,
  modelInputs,
  blankPlan,
} = createOfficeFixture();

async function register() {
  const member = await db.workspaceMember.create({
    data: { workspaceId, displayName: '合成甲', larkOpenId: 'ou_alpha' },
  });
  expect(
    await saveGitHubIdentityBinding(db, {
      state: {
        workspaceId,
        actorId: member.id,
        expectedLarkOpenId: 'ou_alpha',
      },
      githubUserId: '12345',
      githubLogin: 'Demo-Alpha',
    }),
  ).toBe(true);
  return member.id;
}

test('仅本人成功授权可补齐空姓名，后续授权保留人工更正', async () => {
  const save = async (identity: string, displayName: string) =>
    saveLarkUserConnection(db, {
      state: await grantState(),
      openId: identity,
      displayName,
      appId,
      tenantKey,
      cipher,
      tokens: tokens(),
    });
  const where = { id: actorId, workspaceId };
  const name = async () =>
    (await db.workspaceMember.findUniqueOrThrow({ where })).displayName;
  expect(await save('ou_mismatch', '合成错误')).toBe(false);
  expect(await name()).toBeNull();
  expect(await save(openId, ' 合成授权人 ')).toBe(true);
  expect(await name()).toBe('合成授权人');
  await db.workspaceMember.update({ where, data: { displayName: '人工指定' } });
  expect(await save(openId, '合成新名')).toBe(true);
  expect(await name()).toBe('人工指定');
});

test('成员双向精确查询按工作区和活跃状态隔离，去重且不信任失效或手填的 GitHub 身份', async () => {
  const id = await register();
  const other = await db.workspace.create({
    data: {
      id: crypto.randomUUID(),
      members: { create: { larkOpenId: 'ou_alpha', displayName: '合成甲' } },
    },
  });
  try {
    await db.workspaceMember.createMany({
      data: [
        {
          workspaceId,
          displayName: '合成甲',
          larkOpenId: 'ou_disabled',
          active: false,
        },
        {
          workspaceId,
          displayName: '合成乙',
          larkOpenId: 'ou_beta',
          githubLogin: 'manual',
          githubUserId: '456',
        },
      ],
    });
    const match = {
      status: 'matched' as const,
      member: {
        id,
        name: '合成甲',
        openId: 'ou_alpha',
        githubLogin: 'Demo-Alpha',
        githubUserId: '12345',
      },
    };
    for (const query of [
      { type: 'name', value: '合成甲' },
      { type: 'openId', value: 'ou_alpha' },
      { type: 'githubLogin', value: 'DEMO-alpha' },
      { type: 'githubUserId', value: '12345' },
    ] as const)
      expect(await resolveTeamMember(db, workspaceId, query)).toEqual(match);
    expect(
      await resolveTeamMembers(db, workspaceId, [
        { type: 'name', value: '合成甲' },
        { type: 'openId', value: 'ou_alpha' },
        { type: 'githubLogin', value: 'manual' },
        { type: 'githubUserId', value: '456' },
        { type: 'name', value: '合成' },
      ]),
    ).toEqual([
      match,
      { status: 'not_found' },
      { status: 'not_found' },
      { status: 'not_found' },
    ]);
    expect(
      (await listTeamMembers(db, workspaceId)).map((m) => m.openId).sort(),
    ).toEqual([openId, 'ou_alpha', 'ou_beta'].sort());
    await db.gitHubIdentityBinding.updateMany({
      where: { workspaceId, actorId: id },
      data: { invalidatedAt: new Date() },
    });
    expect(
      await resolveTeamMember(db, workspaceId, {
        type: 'githubLogin',
        value: 'Demo-Alpha',
      }),
    ).toEqual({ status: 'not_found' });
    expect(
      await resolveTeamMember(db, workspaceId, {
        type: 'openId',
        value: 'ou_alpha',
      }),
    ).toMatchObject({
      status: 'matched',
      member: { githubLogin: null, githubUserId: null },
    });
  } finally {
    await db.workspace.delete({ where: { id: other.id } });
  }
});

function mentioned(text: string, target: string, parent?: string) {
  const current = event(text, true);
  return {
    ...current,
    message: {
      ...current.message,
      ...(parent && { parent_id: parent, root_id: parent }),
      mentions: [
        ...(current.message.mentions ?? []),
        { key: '@_user_2', id: { open_id: target } },
      ],
    },
  };
}

test('未启用办公检索时，真实提及、本人和 GitHub 登录名可定位成员，不披露内部标识', async () => {
  await register();
  await db.workspaceMember.update({
    where: { id: actorId, workspaceId },
    data: { displayName: '合成发起人' },
  });
  await db.larkOfficePolicy.updateMany({
    where: { workspaceId },
    data: { enabled: false },
  });
  scenario.intent = 'member_lookup';
  scenario.targets = [
    { type: 'self', value: '我' },
    { type: 'mention', value: '@_user_2' },
    { type: 'githubLogin', value: 'demo-alpha' },
  ];
  scenario.requestedField = 'both';
  await ingress.handle(
    mentioned(
      '我、@_user_2 和 demo-alpha 的姓名和 GitHub 登录名是什么？',
      'ou_alpha',
    ),
  );
  const m = await claim();
  const result = await processOfficeMessage(db, config, undefined, client, m);
  expect(result).toEqual({
    text: '合成发起人 暂无有效的 GitHub 绑定\n合成甲 的 GitHub 登录名是 Demo-Alpha',
  });
  expect(modelInputs.join('')).not.toContain('ou_alpha');
  expect(calls).toHaveLength(0);
  expect(await db.larkOfficeRun.count({ where: { messageId: m.id } })).toBe(0);
});

test('重名时不猜测，也不按姓名退回普通搜索', async () => {
  await register();
  await db.workspaceMember.create({
    data: { workspaceId, displayName: '合成甲', larkOpenId: 'ou_same' },
  });
  await grant();
  scenario.plan = {
    ...blankPlan,
    sources: ['tasks'],
    memberFilters: [
      {
        role: 'task_assignee',
        targets: [{ type: 'name', value: '合成甲' }],
      },
    ],
  };
  await run(await enqueue('查合成甲负责的任务'));
  expect(replies.at(-1)).toContain('同名');
  expect(calls).toHaveLength(0);
});

test('手输的提及占位符不能用来查询人员', async () => {
  await register();
  scenario.intent = 'member_lookup';
  const message = await enqueue('查一下 @_user_2 是谁');
  scenario.targets = [{ type: 'mention', value: '@_user_2' }];
  expect(await run(message)).toEqual({
    text: '无法核实提及的成员，请重新 @ 对方。',
  });
  expect(
    await db.auditEvent.count({
      where: { workspaceId, action: 'lark.office.member_lookup' },
    }),
  ).toBe(0);
});

test('模型补出的目标没有出现在原消息里时不读取资料', async () => {
  await register();
  await grant();
  scenario.plan = {
    ...blankPlan,
    sources: ['tasks'],
    memberFilters: [
      {
        role: 'task_assignee',
        targets: [{ type: 'name', value: '合成甲' }],
      },
    ],
  };
  await run(await enqueue('查合成乙负责的任务'));
  expect(replies.at(-1)).toContain('请明确');
  expect(calls).toHaveLength(0);
});

test('明确查飞书通讯录仍走已有授权查询且不建立工作区成员', async () => {
  await grant([...granted, 'contact:user:search']);
  scenario.plan = { ...blankPlan, sources: ['people'] };
  scenario.readData = {
    users: [{ name: '合成外部联系人', open_id: 'ou_external' }],
  };
  steps.push(
    command('contact', '+search-user', '--query=合成外部联系人'),
    'DONE',
  );
  await run(await enqueue('查飞书通讯录里的合成外部联系人'));
  expect(calls).toEqual(['contact +search-user']);
  expect(
    await resolveTeamMember(db, workspaceId, {
      type: 'openId',
      value: 'ou_external',
    }),
  ).toEqual({ status: 'not_found' });
});

test('各来源在首批读取之前按角色绑定成员，ID 来自有效绑定', async () => {
  await register();
  await grant();
  scenario.plan = {
    ...blankPlan,
    sources: ['docs', 'meetings', 'minutes', 'tasks', 'calendar'],
    memberFilters: [
      'document_owner',
      'document_creator',
      'meeting_participant',
      'meeting_organizer',
      'minute_participant',
      'minute_owner',
      'task_creator',
      'task_assignee',
      'attendee',
    ].map((role) => ({
      role,
      targets: [{ type: 'githubLogin', value: 'demo-alpha' }],
    })),
  };
  const observed: Record<string, string[]> = {};
  scenario.onRead = async (q) => {
    observed[q.operation.name] = q.args
      .filter((a) => a.endsWith('=ou_alpha'))
      .sort();
  };
  steps.push('DONE');
  await run(
    await enqueue(
      '查 demo-alpha 创建和负责的文档与任务、组织和参加的会议、拥有和参与的妙记以及参加的日程',
    ),
  );
  expect(observed).toEqual({
    'drive +search': [
      '--creator-ids=ou_alpha',
      '--original-creator-ids=ou_alpha',
    ],
    'vc +search': ['--organizer-ids=ou_alpha', '--participant-ids=ou_alpha'],
    'minutes +search': ['--owner-ids=ou_alpha', '--participant-ids=ou_alpha'],
    'task +search': ['--assignee=ou_alpha', '--creator=ou_alpha'],
    'calendar +search-event': ['--attendee-ids=ou_alpha'],
  });
});

test('补充人员条件后重新检索，不能用未限定人员的旧页代替', async () => {
  await register();
  await grant();
  const message = await enqueue('查合成项目的任务', true);
  const initial = { ...blankPlan, sources: ['tasks'], topic: '合成项目' };
  scenario.plan = initial;
  const observed: (string | undefined)[] = [];
  scenario.readMock = async (q) => {
    observed.push(q.flags.get('assignee'));
    if (observed.length === 1) {
      scenario.plan = {
        ...initial,
        memberFilters: [
          {
            role: 'task_assignee',
            targets: [{ type: 'mention', value: '@_user_1' }],
          },
        ],
      };
      await ingress.handle(
        mentioned(
          '只看 @_user_2 负责的任务',
          'ou_alpha',
          message.anchor.messageId,
        ),
      );
      return { items: [{ guid: 'all', summary: '之前的全部任务' }] };
    }
    return { items: [{ guid: 'filtered', summary: '按成员筛选的任务' }] };
  };
  steps.push('DONE');
  await run(message);
  expect(observed).toEqual([undefined, 'ou_alpha']);
  expect(modelInputs.at(-1)).toContain('按成员筛选的任务');
  expect(modelInputs.at(-1)).not.toContain('之前的全部任务');
});

test('消息翻页和追问都保留发送人，拒绝替换、丢失条件的命令和已停用的成员', async () => {
  const id = await register();
  await grant();
  scenario.plan = {
    ...blankPlan,
    sources: ['group'],
    memberFilters: [
      {
        role: 'sender',
        targets: [{ type: 'name', value: '合成甲' }],
      },
    ],
  };
  const observed: string[] = [];
  scenario.readMock = async (q) => {
    observed.push(q.args.join(' '));
    return {
      messages: [{ message_id: 'om_synthetic', content: '合成发言' }],
      ...(observed.length === 1 && { has_more: true, page_token: 'page2' }),
    };
  };
  steps.push(
    command('im', '+messages-search', '--chat-type=group', '--sender=ou_wrong'),
    command('im', '+messages-mget', '--message-ids=om_unrelated'),
    command(
      'im',
      '+messages-search',
      '--chat-type=group',
      '--page-token=page2',
    ),
    'DONE',
  );
  await run(await enqueue('查合成甲在群里发的消息'));
  expect(observed).toHaveLength(2);
  expect(observed[1]).toContain('--page-token=page2');
  scenario.intent = 'followup';
  scenario.plan = { ...blankPlan, sources: ['group'] };
  steps.push('DONE');
  await run(await enqueue('继续看他在群里发的消息'));
  expect(observed).toHaveLength(3);
  for (const line of observed) expect(line).toContain('--sender=ou_alpha');
  expect(modelInputs.join('')).not.toContain('ou_alpha');
  await db.workspaceMember.update({
    where: { id, workspaceId },
    data: { active: false },
  });
  await run(await enqueue('继续看他在群里发的消息'));
  expect(replies.at(-1)).toContain('未找到');
  expect(observed).toHaveLength(3);
});

test.each([
  true,
  false,
])('补充消息复用同一提及编号时仅采用新成员的资料，有效成员 %s', async (valid) => {
  await register();
  await grant();
  await ingress.handle(mentioned('查 @_user_2 负责的任务', 'ou_alpha'));
  const m = await claim();
  const plan = (key: string) => ({
    ...blankPlan,
    sources: ['tasks'],
    memberFilters: [
      {
        role: 'task_assignee',
        targets: [{ type: 'mention', value: key }],
      },
    ],
  });
  scenario.plan = plan('@_user_2');
  const observed: (string | undefined)[] = [];
  scenario.readMock = async (q) => {
    observed.push(q.flags.get('assignee'));
    if (observed.length === 1) {
      scenario.plan = plan('@_user_3');
      await ingress.handle(
        mentioned(
          '改查 @_user_2 负责的任务',
          valid ? openId : 'ou_missing',
          m.anchor.messageId,
        ),
      );
      return { items: [{ guid: 'old', summary: '旧成员资料' }] };
    }
    return { items: [{ guid: 'new', summary: '新成员资料' }] };
  };
  steps.push('DONE');
  await run(m);
  expect(observed).toEqual(valid ? ['ou_alpha', openId] : ['ou_alpha']);
  if (valid) {
    expect(modelInputs.at(-1)).toContain('新成员资料');
    expect(modelInputs.at(-1)).not.toContain('旧成员资料');
  }
  const extra = await db.larkMessage.findFirstOrThrow({
    where: { supplementTargetId: m.id },
  });
  expect(extra.supplementState).toBe(valid ? 'CONSUMED' : 'NOT_INCLUDED');
});

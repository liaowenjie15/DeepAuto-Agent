import { expect, mock, test } from 'bun:test';
import {
  codexFeishuCapabilityId,
  codexSmokeRepositoryId,
  createAdmittedSnapshot,
  defaultExecutionCapabilityId,
  officeReadSource,
  repositoryAnalysisBudgetDefaults,
} from '@deepauto/contracts';
import {
  type CodexSupplementPhase,
  PrismaClient,
} from '../../src/generated/prisma/client';
import {
  type CodeReply,
  resolveLarkActiveTask,
} from '../../src/lark-active-task';
import {
  isConfirmedPlanDetail,
  prepareCodeTask,
} from '../../src/lark-code-supplement';
import { createOrGetLarkMessage } from '../../src/lark-message';
import {
  analysisHash,
  analysisPolicyVersion,
} from '../../src/lark-repository-analysis';

type Input = Parameters<typeof resolveLarkActiveTask>[1];
const group = {
  appId: 'app',
  tenantKey: 'tenant',
  workspaceId: 'ws',
  chatId: 'room',
  chatType: 'group',
  allowedGroupChatIds: ['room'],
  actorId: 'member',
  senderOpenId: 'sender',
  messageId: 'followup',
  invocationId: 'new-request',
  larkMessageId: 'new-record',
  rootMessageId: 'original',
  conversationKey: 'feishu:app:tenant:room:original',
} satisfies Input;
const direct = {
  ...group,
  chatType: 'p2p',
  conversationKey: 'feishu:app:tenant:room:direct',
} satisfies Input;
const owner = {
  actorId: 'owner',
  senderOpenId: 'original-sender',
};

function local(input: Input = group) {
  const sender = input.chatType === 'p2p' ? input : owner;
  return {
    id: 'prior-record',
    invocationId: 'prior-request',
    messageId: 'original',
    senderOpenId: sender.senderOpenId,
    kind: 'CHAT',
    contextSource: 'UNCLASSIFIED',
    processingState: 'CLAIMED',
    acceptingSupplements: null,
    processingStartedAt: new Date(),
    processingFinishedAt: null,
    cancelledAt: null,
    notifications: [],
    taskControl: null,
    invocation: {
      actorId: sender.actorId,
      sourceEventId: 'app:tenant:original',
      conversationKey: input.conversationKey,
      repositoryId: null,
      githubAutomationRequest: null,
      job: null,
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

function offline(targets: object[]) {
  const prisma = offlineClient();
  const audit = mock(async (_event: object) => ({}));
  const source = mock(
    async (_query: object): Promise<object | null> => ({
      ingressSequence: 12n,
    }),
  );
  const lookup = mock(async (_query: object) => targets);
  const member = mock(
    async (_query: object): Promise<object | null> => ({ id: 'active' }),
  );
  const binding = mock(
    async (_query: object): Promise<object | null> => ({
      id: 'binding',
      version: 2,
      githubUserId: '14',
      githubLogin: 'synthetic',
      member: { githubUserId: '14' },
    }),
  );
  const repository = mock(
    async (): Promise<object | null> => ({ id: 'enabled' }),
  );
  const feedback = mock(
    async (
      _query: TemplateStringsArray,
      ..._values: unknown[]
    ): Promise<object[]> => [{ chatId: group.chatId }],
  );
  const admissionOrder: string[] = [];
  const create = mock(async (_query: object) => {
    admissionOrder.push('create');
    return { id: group.invocationId, larkMessage: { id: group.larkMessageId } };
  });
  const route = mock(async (_query: object) => ({ count: 1 }));
  const redact = mock(async (_query: object) => ({}));
  const existing = mock(async (): Promise<object | null> => null);
  const tx = {
    invocation: { create, update: redact },
    larkMessage: { findFirst: source, findMany: lookup, updateMany: route },
    workspaceMember: { findFirst: member },
    workspaceRepository: { findFirst: repository },
    gitHubIdentityBinding: { findFirst: binding },
    auditEvent: { create: audit },
    $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
      if (query.join(' ').includes('pg_advisory_xact_lock')) {
        admissionOrder.push('lock');
        return [];
      }
      return feedback(query, ...values);
    },
  };
  let inTransaction = false;
  const db = new Proxy(prisma, {
    get(_, key) {
      if (key === 'larkMessage') return { findUnique: existing };
      if (key !== '$transaction') throw new Error('Unexpected access');
      return async (work: (client: typeof tx) => Promise<unknown>) => {
        inTransaction = true;
        try {
          return await work(tx);
        } finally {
          inTransaction = false;
        }
      };
    },
  });
  const readPermission = mock<
    NonNullable<Input['repository']>['readPermission']
  >(async () => {
    expect(inTransaction).toBe(false);
    return 'write';
  });
  const resolve = (input: Input = group) =>
    resolveLarkActiveTask(db, {
      repository: {
        repositoryId: '42',
        repository: 'sample/project',
        readPermission,
      },
      ...input,
    });
  return {
    db,
    admissionOrder,
    route,
    redact,
    create,
    existing,
    resolve,
    audit,
    source,
    lookup,
    member,
    binding,
    repository,
    feedback,
    readPermission,
  };
}

function admitReply(
  client: PrismaClient,
  input: Input = group,
  instruction = '用表格展示',
  analysisRepository?: { repository: string; repositoryId: string },
  codeReply?: CodeReply,
) {
  const {
    workspaceId,
    actorId,
    appId,
    tenantKey,
    chatId,
    chatType,
    messageId,
    senderOpenId,
    conversationKey,
  } = input;
  return createOrGetLarkMessage(client, {
    authorized: {
      source: 'feishu',
      workspaceId,
      actorId,
      memberRole: 'MEMBER',
      conversationKey,
      anchor: 'message',
      instruction,
      sourceEventId: `${appId}:${tenantKey}:${messageId}`,
      receivedAt: '2026-12-26T08:00:00.000Z',
    },
    anchor: { appId, tenantKey, chatId, messageId },
    senderOpenId,
    chatType,
    chatReply: {
      codeReply,
      analysisRepository,
      codexPilot: input.codexPilot,
      rootMessageId: input.rootMessageId,
      parentMessageId: input.parentMessageId,
      allowedGroupChatIds: input.allowedGroupChatIds,
      canAccept: () => true,
    },
  });
}

test('群内另一位成员的补充只在首次受理事务中挂到原任务，重投不再定位', async () => {
  const target = { ...local(), acceptingSupplements: true };
  const store = offline([target]);
  store.feedback.mockResolvedValueOnce([{ id: target.id }]);
  expect(await admitReply(store.db)).toMatchObject({
    kind: 'SUPPLEMENT',
    created: true,
  });
  expect(store.admissionOrder).toEqual(['lock', 'create']);
  expect(store.route.mock.calls[0]?.[0]).toMatchObject({
    where: {
      processingState: 'QUEUED',
      invocation: { actorId: group.actorId },
    },
    data: {
      kind: 'SUPPLEMENT',
      processingState: 'RECORDED',
      supplementTargetId: target.id,
      supplementState: 'PENDING',
      acknowledgement: 'PENDING',
      finalReply: 'SKIPPED',
    },
  });
  expect(store.feedback.mock.calls[0]?.[0].join(' ')).toContain(
    'FOR UPDATE OF m',
  );
  expect(JSON.stringify(store.audit.mock.calls)).not.toContain('用表格展示');
  store.create.mockRejectedValueOnce({ code: 'P2002' });
  store.existing.mockResolvedValueOnce({
    id: group.larkMessageId,
    invocationId: group.invocationId,
    chatId: group.chatId,
    chatType: 'GROUP',
    senderOpenId: group.senderOpenId,
    kind: 'SUPPLEMENT',
    invocation: {
      workspaceId: group.workspaceId,
      actorId: group.actorId,
      sourceEventId: 'app:tenant:followup',
      conversationKey: group.conversationKey,
    },
  });
  expect(await admitReply(store.db)).toMatchObject({
    kind: 'SUPPLEMENT',
    created: false,
  });
  expect(store.lookup).toHaveBeenCalledTimes(1);
  expect(store.route).toHaveBeenCalledTimes(1);
});

test('原任务收尾抢先、目标歧义或成员失权都不另起任务，未接入的任务维持原路径', async () => {
  const target = { ...local(), acceptingSupplements: true };
  const store = offline([target]);
  store.feedback.mockResolvedValueOnce([]);
  await admitReply(store.db);
  store.lookup.mockResolvedValueOnce([target, { ...target, id: 'second' }]);
  await admitReply(store.db);
  store.member.mockResolvedValueOnce(null);
  await admitReply(store.db);
  for (const [query] of store.route.mock.calls)
    expect(query).toMatchObject({
      data: {
        kind: 'SUPPLEMENT',
        processingState: 'RECORDED',
        supplementState: 'NOT_INCLUDED',
        finalReply: 'PENDING',
      },
    });
  expect(store.route).toHaveBeenCalledTimes(3);
  for (const original of [
    local(),
    remote().target,
    { ...local(), kind: 'FEEDBACK' },
  ]) {
    store.lookup.mockResolvedValueOnce([original]);
    expect((await admitReply(store.db)).kind).toBe('CHAT');
  }
  expect(store.route).toHaveBeenCalledTimes(3);
  expect(store.readPermission).not.toHaveBeenCalled();
});

test('私聊只能追加给本人的原消息，审计失败时不得确认受理', async () => {
  const target = { ...local(direct), acceptingSupplements: true };
  const store = offline([target]);
  const reply = { ...direct, parentMessageId: target.messageId };
  expect((await admitReply(store.db, direct)).kind).toBe('CHAT');
  store.feedback.mockResolvedValueOnce([{ id: target.id }]);
  expect((await admitReply(store.db, reply)).kind).toBe('SUPPLEMENT');
  store.lookup.mockResolvedValueOnce([
    { ...target, invocation: { ...target.invocation, actorId: 'other' } },
  ]);
  await admitReply(store.db, reply);
  expect(store.route.mock.calls[1]?.[0]).toMatchObject({
    data: { supplementTargetId: null, supplementState: 'NOT_INCLUDED' },
  });
  store.audit.mockRejectedValueOnce(new Error('audit failed'));
  await expect(admitReply(store.db, reply)).rejects.toThrow('audit failed');
});

test('群内回复已有补充只沿原关联定位，不能转给别的任务或在私聊沿用', async () => {
  const original = { ...local(), acceptingSupplements: true };
  const prior = {
    ...local(),
    id: 'prior-supplement',
    messageId: 'supplement',
    kind: 'SUPPLEMENT',
    processingState: 'RECORDED',
    supplementTargetId: original.id,
  };
  const store = offline([prior]);
  store.source
    .mockResolvedValueOnce({ ingressSequence: 12n })
    .mockResolvedValueOnce(original);
  store.feedback.mockResolvedValueOnce([{ id: original.id }]);
  const reply = { ...group, parentMessageId: prior.messageId };
  expect((await admitReply(store.db, reply)).kind).toBe('SUPPLEMENT');
  expect(store.route.mock.calls[0]?.[0]).toMatchObject({
    data: { supplementTargetId: original.id, supplementState: 'PENDING' },
  });
  store.source
    .mockResolvedValueOnce({ ingressSequence: 13n })
    .mockResolvedValueOnce(null);
  await admitReply(store.db, reply);
  expect(store.route.mock.calls[1]?.[0]).toMatchObject({
    data: { supplementTargetId: null, supplementState: 'NOT_INCLUDED' },
  });
  expect(
    (
      await admitReply(store.db, {
        ...direct,
        parentMessageId: prior.messageId,
      })
    ).kind,
  ).toBe('CHAT');
  expect(store.lookup).toHaveBeenCalledTimes(3);
});

test('私聊直发、仅同根和群根消息不查询任务；私聊回复只查本人和本聊天', async () => {
  const db = offline([local(direct)]);
  for (const input of [
    direct,
    { ...direct, rootMessageId: undefined },
    {
      ...group,
      rootMessageId: undefined,
      conversationKey: 'feishu:app:tenant:room:followup',
    },
  ])
    expect((await db.resolve(input)).kind).toBe('NEW');
  expect(db.lookup).not.toHaveBeenCalled();
  expect(
    await db.resolve({ ...direct, parentMessageId: 'original' }),
  ).toMatchObject({
    kind: 'APPEND',
    reason: 'REPLY',
    targetInvocationId: 'prior-request',
    round: null,
  });
  expect(db.lookup.mock.calls[0]?.[0]).toMatchObject({
    where: {
      appId: 'app',
      tenantKey: 'tenant',
      chatId: 'room',
      chatType: 'P2P',
      senderOpenId: 'sender',
      ingressSequence: { lt: 12n },
      invocation: { source: 'FEISHU', workspaceId: 'ws', actorId: 'member' },
      OR: [
        { messageId: 'original' },
        { codexCardMessageId: 'original' },
        {
          contextSource: officeReadSource,
          notifications: {
            some: {
              workspaceId: 'ws',
              kind: 'OFFICE_CARD',
              version: '1',
              state: 'SENT',
              providerMessageId: 'original',
            },
          },
        },
      ],
    },
  });
  db.lookup.mockResolvedValueOnce([]);
  expect(
    (await db.resolve({ ...direct, parentMessageId: 'unrelated' })).kind,
  ).toBe('NEW');
  expect(db.lookup).toHaveBeenCalledTimes(2);
});

test('同话题唯一任务允许另一位有效成员补充，审计仅保留内部关联和当前成员', async () => {
  const db = offline([local()]);
  const decision = await db.resolve();
  expect(decision).toEqual({
    kind: 'APPEND',
    reason: 'THREAD',
    targetInvocationId: 'prior-request',
    targetMessageId: 'prior-record',
    round: null,
  });
  expect(db.lookup.mock.calls[0]?.[0]).toMatchObject({
    where: {
      invocation: { workspaceId: 'ws', conversationKey: group.conversationKey },
    },
    take: 2,
  });
  expect(db.audit.mock.calls).toEqual([
    [
      {
        data: {
          workspaceId: 'ws',
          actorId: 'member',
          action: 'lark.active_task_observed',
          metadata: { invocationId: 'new-request', ...decision },
        },
      },
    ],
  ]);
  expect(db.readPermission).not.toHaveBeenCalled();
  db.member.mockResolvedValueOnce(null);
  expect((await db.resolve()).kind).toBe('DENIED');
  expect(db.lookup).toHaveBeenCalledTimes(1);
});

test('群回复旧任务或旧卡片不转投；多个候选不取最新；无法核实投递时停止关联', async () => {
  const db = offline([local()]);
  const reply = { ...group, parentMessageId: 'receipt' };
  for (const processingState of ['COMPLETED', 'FAILED', 'QUEUED']) {
    db.lookup.mockResolvedValueOnce([
      { ...local(), processingState, notifications: [{ state: 'SENT' }] },
    ]);
    expect((await db.resolve(reply)).kind).toBe('NEW');
  }
  db.lookup.mockResolvedValueOnce([
    { ...local(), notifications: [{ state: 'UNKNOWN' }] },
  ]);
  expect((await db.resolve(reply)).kind).toBe('DENIED');
  expect(db.lookup).toHaveBeenCalledTimes(4);
  db.lookup.mockResolvedValueOnce([local(), { ...local(), id: 'other' }]);
  expect((await db.resolve()).kind).toBe('AMBIGUOUS');
  db.lookup.mockResolvedValueOnce([]);
  expect((await db.resolve(reply)).kind).toBe('APPEND');
  expect(db.lookup).toHaveBeenCalledTimes(7);
  db.lookup.mockResolvedValueOnce([
    {
      ...local(),
      kind: 'GITHUB_AUTOMATION',
      processingState: 'QUEUED',
      invocation: {
        ...local().invocation,
        githubAutomationRequest: { id: 'reserved' },
      },
    },
  ]);
  expect(
    (await db.resolve({ ...group, parentMessageId: 'original' })).kind,
  ).toBe('DENIED');
  expect(db.lookup).toHaveBeenCalledTimes(8);
});

test('来源或话题不匹配、过期领取、未知结果和审计故障均不能授权关联', async () => {
  const db = offline([local()]);
  db.source.mockResolvedValueOnce(null);
  await expect(db.resolve()).rejects.toThrow(
    'LARK_ACTIVE_TASK_SOURCE_MISMATCH',
  );
  await expect(
    db.resolve({ ...group, allowedGroupChatIds: [] }),
  ).rejects.toThrow('LARK_ACTIVE_TASK_SCOPE_MISMATCH');
  db.lookup.mockResolvedValueOnce([{ ...local(), processingState: 'UNKNOWN' }]);
  await expect(db.resolve()).rejects.toThrow('LARK_ACTIVE_TASK_STATE_UNKNOWN');
  expect(db.audit).not.toHaveBeenCalled();
  db.lookup.mockResolvedValueOnce([
    { ...local(), processingStartedAt: new Date(0) },
  ]);
  expect((await db.resolve()).kind).toBe('DENIED');
  db.lookup.mockResolvedValueOnce([
    {
      ...local(),
      invocation: { ...local().invocation, conversationKey: 'other' },
    },
  ]);
  expect(
    (await db.resolve({ ...group, parentMessageId: 'original' })).kind,
  ).toBe('DENIED');
  db.audit.mockRejectedValueOnce(new Error('audit failed'));
  await expect(db.resolve()).rejects.toThrow('audit failed');
});

function remote(
  id:
    | 'repository.change-pr.v1'
    | 'repository.analyze.v1'
    | typeof codexFeishuCapabilityId = defaultExecutionCapabilityId,
  chat: Input = id === codexFeishuCapabilityId ? direct : group,
  codexSupplementPhase: CodexSupplementPhase | null = null,
) {
  const snapshot = createAdmittedSnapshot(id, 'feishu');
  const policy = {
    capabilityId: id,
    capabilityPolicyHash: snapshot.policyHash,
    capabilityPolicy: snapshot.policy,
  };
  const codex = id === codexFeishuCapabilityId;
  const analysis = id === 'repository.analyze.v1';
  const prior = local(chat);
  const budget = repositoryAnalysisBudgetDefaults.low;
  const execution = {
    ...policy,
    codexSupplementPhase,
    id: 'execution',
    status: 'RUNNING',
    finishedAt: null,
    externalRunId: 55n,
    externalRunAttempt: 1,
    bootstrapUsedAt: new Date(),
    cancellationRequest: null,
    callbackClaim: { usedAt: null, expiresAt: new Date(Date.now() + 60_000) },
    remoteObservedAt: null,
    remoteActive: false,
  };
  const job = {
    ...policy,
    id: 'job',
    status: 'RUNNING',
    cancelledAt: null,
    conversationKey: prior.invocation.conversationKey,
    currentAttemptNumber: 2,
    attempts: [{ id: 'attempt', number: 2, execution }],
    planConfirmation: null,
    repositoryAnalysis: analysis
      ? {
          ...owner,
          conversationKey: group.conversationKey,
          workspaceId: 'ws',
          appId: 'app',
          tenantKey: 'tenant',
          repositoryId: '42',
          repository: 'sample/project',
          startedAt: new Date(),
          budget,
          budgetHash: analysisHash(budget),
          policyVersion: analysisPolicyVersion,
          feedbackAuthorizationId: null,
          finishedAt: null,
          resultStatus: null,
        }
      : null,
  };
  const target = {
    ...prior,
    kind: codex ? 'CODEX_FEISHU_QA' : analysis ? 'REPOSITORY_ANALYSIS' : 'CHAT',
    processingState: codex
      ? 'QUEUED'
      : analysis
        ? 'WAITING_ANALYSIS'
        : 'WAITING_PR',
    invocation: {
      ...prior.invocation,
      repositoryId: codex ? codexSmokeRepositoryId : '42',
      job,
    },
  };
  return { target, job, execution };
}

test('分析补充在入站时锁定目标及补充者自己的绑定，关窗和解绑都不能投到普通队列', async () => {
  const { target, job } = remote('repository.analyze.v1');
  const repository = { repository: 'sample/project', repositoryId: '42' };
  if (!job.repositoryAnalysis) throw new Error('缺少合成分析记录');
  const analysis = { ...job.repositoryAnalysis, supplementPhase: 'OPEN' };
  const store = offline([
    {
      ...target,
      invocation: {
        ...target.invocation,
        job: { ...job, repositoryAnalysis: analysis },
      },
    },
  ]);
  const send = (text: string) => admitReply(store.db, group, text, repository);
  expect((await send('再看看接口和缓存')).kind).toBe('SUPPLEMENT');
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: {
      supplementState: 'PENDING',
      supplementExecutionId: 'execution',
      supplementTargetId: target.id,
      supplementBindingId: 'binding',
      supplementBindingVersion: 2,
    },
  });
  expect(store.binding.mock.calls[0]?.[0]).toMatchObject({
    where: { actorId: group.actorId, workspaceId: group.workspaceId },
  });
  expect(store.readPermission).not.toHaveBeenCalled();
  store.binding.mockResolvedValueOnce(null);
  expect((await send('再看看接口')).kind).toBe('SUPPLEMENT');
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: { supplementState: 'NOT_INCLUDED' },
  });
  await send('再检查 /home/sample/private');
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: { supplementState: 'NOT_INCLUDED' },
  });
  expect(JSON.stringify(store.create.mock.calls.at(-1))).not.toContain(
    '/home/sample/private',
  );
  analysis.supplementPhase = 'SECOND_READY';
  expect((await send('也检查重试')).kind).toBe('SUPPLEMENT');
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: { supplementState: 'NOT_INCLUDED' },
  });
});

test('代码任务只查补充者自己的有效绑定和仓库权限，在事务外查询并复核当前轮次', async () => {
  const { target } = remote();
  const db = offline([target]);
  expect(await db.resolve()).toMatchObject({
    kind: 'APPEND',
    round: {
      jobId: 'job',
      attemptId: 'attempt',
      attemptNumber: 2,
      executionId: 'execution',
    },
  });
  expect(db.binding.mock.calls[0]?.[0]).toMatchObject({
    where: {
      actorId: 'member',
      workspaceId: 'ws',
      invalidatedAt: null,
      member: {
        larkOpenId: 'sender',
        active: true,
        role: { in: ['OPERATOR', 'ADMIN'] },
      },
    },
  });
  expect(db.readPermission.mock.calls).toEqual([
    [
      {
        githubUserId: '14',
        githubLogin: 'synthetic',
        repository: 'sample/project',
        repositoryId: '42',
      },
    ],
  ]);
  expect(db.lookup).toHaveBeenCalledTimes(2);
  expect(db.audit).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(db.audit.mock.calls)).not.toContain('synthetic');
  db.binding.mockResolvedValueOnce(null);
  expect((await db.resolve()).kind).toBe('DENIED');
  db.repository.mockResolvedValueOnce(null);
  expect((await db.resolve()).kind).toBe('DENIED');
  expect(db.readPermission).toHaveBeenCalledTimes(1);
  db.readPermission.mockResolvedValueOnce(null);
  expect((await db.resolve()).kind).toBe('DENIED');
  db.readPermission.mockRejectedValueOnce(new Error('permission unavailable'));
  await expect(db.resolve()).rejects.toThrow('permission unavailable');
});

test('查权限后换绑或切换到新的执行轮次，不能沿用旧授权结果', async () => {
  const { target, job } = remote();
  const db = offline([target]);
  db.readPermission.mockImplementationOnce(async () => {
    db.binding.mockResolvedValueOnce({
      id: 'binding',
      version: 3,
      githubUserId: '14',
      githubLogin: 'synthetic',
      member: { githubUserId: '14' },
    });
    return 'write';
  });
  expect(await db.resolve()).toEqual({ kind: 'DENIED', reason: 'CHANGED' });
  db.readPermission.mockImplementationOnce(async () => {
    job.currentAttemptNumber++;
    for (const attempt of job.attempts) attempt.number++;
    return 'admin';
  });
  expect(await db.resolve()).toEqual({ kind: 'DENIED', reason: 'CHANGED' });
});

test('群内方案回执须属于原任务发起者，并能核对对应的确认请求', async () => {
  const { target, job } = remote();
  const receipt = {
    workspaceId: group.workspaceId,
    actorId: owner.actorId,
    action: 'execute',
    outcome: 'queued',
    receiptState: 'SENT',
    receiptMessageId: 'accepted',
  };
  const plan = {
    actorId: owner.actorId,
    confirmationInvocationId: target.invocationId,
  };
  const db = offline([
    {
      ...target,
      kind: 'PLAN_EXECUTION',
      taskControl: receipt,
      invocation: {
        ...target.invocation,
        job: { ...job, planConfirmation: plan },
      },
    },
  ]);
  const input = { ...group, parentMessageId: 'accepted' };
  expect((await db.resolve(input)).kind).toBe('APPEND');
  plan.confirmationInvocationId = 'different-invocation';
  expect((await db.resolve(input)).kind).toBe('DENIED');
  plan.confirmationInvocationId = target.invocationId;
  receipt.actorId = group.actorId;
  expect((await db.resolve(input)).kind).toBe('DENIED');
  expect(db.readPermission).toHaveBeenCalledTimes(1);
});

test('当前轮次不符、执行取消、回调过期或状态不可确认时不触发权限查询', async () => {
  const { target, execution, job } = remote();
  const db = offline([target]);
  job.currentAttemptNumber++;
  expect((await db.resolve()).kind).toBe('DENIED');
  job.currentAttemptNumber--;
  for (const change of [
    { cancellationRequest: { status: 'REQUESTED' } },
    { callbackClaim: { usedAt: null, expiresAt: new Date(0) } },
    { callbackClaim: { ...execution.callbackClaim, usedAt: new Date() } },
    { externalRunId: null },
    { status: 'TIMED_OUT' },
    { capabilityPolicyHash: 'invalid' },
  ]) {
    db.lookup.mockResolvedValueOnce([
      {
        ...target,
        invocation: {
          ...target.invocation,
          job: {
            ...job,
            attempts: [
              {
                id: 'attempt',
                number: 2,
                execution: { ...execution, ...change },
              },
            ],
          },
        },
      },
    ]);
    expect((await db.resolve()).kind).toBe('DENIED');
  }
  for (const status of ['QUEUED', 'COMPLETED', 'FAILED', 'CANCELLED']) {
    job.status = status;
    expect(
      (await db.resolve({ ...group, parentMessageId: 'original' })).kind,
    ).toBe('NEW');
  }
  expect(db.readPermission).not.toHaveBeenCalled();
});

test('云端问答以当前执行和已发送的卡片为准，试点限制继续生效', async () => {
  const { target } = remote(codexFeishuCapabilityId);
  const db = offline([
    { ...target, codexCardMessageId: 'card', codexCardDelivery: 'SENT' },
  ]);
  const input = { ...direct, parentMessageId: 'card' };
  expect((await db.resolve(input)).kind).toBe('DENIED');
  expect(
    (
      await db.resolve({
        ...input,
        codexPilot: { memberId: 'member', groupChatId: 'room' },
      })
    ).kind,
  ).toBe('APPEND');
  expect(db.readPermission).not.toHaveBeenCalled();
});

test('回复已完成的云端问答作为新请求保留 Responder 准入，不写入补充状态', async () => {
  const { target, job } = remote(codexFeishuCapabilityId, direct, 'OPEN');
  const store = offline([
    {
      ...target,
      invocation: {
        ...target.invocation,
        job: { ...job, status: 'COMPLETED' },
      },
    },
  ]);
  const input = {
    ...direct,
    parentMessageId: target.messageId,
    codexPilot: { memberId: direct.actorId, groupChatId: group.chatId },
  };

  expect(await admitReply(store.db, input, '请解释新的技术问题')).toMatchObject(
    {
      kind: 'CHAT',
      created: true,
    },
  );
  expect(store.route).not.toHaveBeenCalled();
  expect(store.readPermission).not.toHaveBeenCalled();
});

test('云端问答允许试点群另一位成员补充方案文字，只关联当前执行，关窗和敏感文字均不得另起任务', async () => {
  const { target, execution } = remote(codexFeishuCapabilityId, group, 'OPEN');
  const store = offline([target]);
  const input = {
    ...group,
    codexPilot: { memberId: owner.actorId, groupChatId: group.chatId },
  };
  const locked = {
    id: target.id,
    invocationId: target.invocationId,
    attemptId: 'attempt',
    ownerId: owner.actorId,
    runId: 55n,
    chatId: group.chatId,
    chatType: 'GROUP',
    conversationKey: group.conversationKey,
  };
  const queueLock = (phase: CodexSupplementPhase) => {
    store.feedback
      .mockResolvedValueOnce([{ id: 'job' }])
      .mockResolvedValueOnce([{ ...locked, phase }]);
    if (phase === 'OPEN' || phase === 'FIRST_RUNNING')
      store.feedback.mockResolvedValueOnce([{ id: group.actorId }]);
  };
  queueLock('FIRST_RUNNING');
  expect((await admitReply(store.db, input, '请比较两个方案')).kind).toBe(
    'SUPPLEMENT',
  );
  expect(store.route.mock.calls[0]?.[0]).toMatchObject({
    data: {
      kind: 'SUPPLEMENT',
      supplementTargetId: target.id,
      supplementExecutionId: execution.id,
      supplementState: 'PENDING',
      acknowledgement: 'PENDING',
      finalReply: 'SKIPPED',
    },
  });
  expect(store.feedback.mock.calls[0]?.[0].join(' ')).toContain(
    'FOR UPDATE OF j',
  );
  expect(store.feedback.mock.calls[2]).toContain(group.actorId);
  queueLock('SECOND_READY');
  await admitReply(store.db, input);
  queueLock('OPEN');
  await admitReply(store.db, input, '字'.repeat(1_001));
  expect(store.create.mock.calls[2]?.[0]).toMatchObject({
    data: { instruction: 'Feishu supplement not included' },
  });
  expect(store.redact).not.toHaveBeenCalled();
  store.lookup.mockResolvedValueOnce([target, { ...target, id: 'second' }]);
  await admitReply(store.db, input, '请比较两个方案');
  for (const [query] of store.route.mock.calls.slice(1))
    expect(query).toMatchObject({
      data: {
        supplementTargetId: null,
        supplementExecutionId: null,
        supplementState: 'NOT_INCLUDED',
        acknowledgement: 'SKIPPED',
        finalReply: 'PENDING',
      },
    });
  expect(store.route).toHaveBeenCalledTimes(4);
  expect(store.readPermission).not.toHaveBeenCalled();
  expect(JSON.stringify(store.audit.mock.calls)).not.toContain(
    '请比较两个方案',
  );
});

test('旧工作流保留原路径，回复旧执行的补充不能跨执行，私聊仅收本人明确回复的已发卡片', async () => {
  const pilot = { memberId: direct.actorId, groupChatId: group.chatId };
  const input = { ...direct, codexPilot: pilot, parentMessageId: 'card' };
  const { target } = remote(codexFeishuCapabilityId, direct, 'OPEN');
  const card = {
    ...target,
    codexCardMessageId: 'card',
    codexCardDelivery: 'SENT',
  };
  const store = offline([card]);
  expect(
    (await admitReply(store.db, { ...direct, codexPilot: pilot })).kind,
  ).toBe('CHAT');
  store.lookup.mockResolvedValueOnce([
    {
      ...remote(codexFeishuCapabilityId).target,
      codexCardMessageId: 'card',
      codexCardDelivery: 'SENT',
    },
  ]);
  expect((await admitReply(store.db, input)).kind).toBe('CHAT');
  store.feedback
    .mockResolvedValueOnce([{ id: 'job' }])
    .mockResolvedValueOnce([
      {
        id: target.id,
        invocationId: target.invocationId,
        attemptId: 'attempt',
        phase: 'OPEN',
        runId: 55n,
        chatId: direct.chatId,
        chatType: 'P2P',
        conversationKey: direct.conversationKey,
        ownerId: direct.actorId,
      },
    ])
    .mockResolvedValueOnce([{ id: direct.actorId }]);
  expect((await admitReply(store.db, input)).kind).toBe('SUPPLEMENT');
  expect(store.route.mock.calls[0]?.[0]).toMatchObject({
    data: { supplementState: 'PENDING', supplementExecutionId: 'execution' },
  });
  store.lookup.mockResolvedValueOnce([
    { ...card, codexCardDelivery: 'UNKNOWN' },
  ]);
  await admitReply(store.db, input);
  const prior = {
    ...local(),
    kind: 'SUPPLEMENT',
    messageId: 'earlier',
    supplementTargetId: target.id,
    supplementExecutionId: 'previous-execution',
  };
  store.lookup.mockResolvedValueOnce([prior]);
  store.source
    .mockResolvedValueOnce({ ingressSequence: 13n })
    .mockResolvedValueOnce(
      remote(codexFeishuCapabilityId, group, 'OPEN').target,
    );
  await admitReply(store.db, {
    ...group,
    parentMessageId: prior.messageId,
    codexPilot: { ...pilot, memberId: owner.actorId },
  });
  expect(store.route).toHaveBeenCalledTimes(3);
  for (const [query] of store.route.mock.calls.slice(1))
    expect(query).toMatchObject({ data: { supplementState: 'NOT_INCLUDED' } });
});

test('反馈从本地调查转入远端分析后只关联一个目标，并遵守分析时间预算和反馈群限制', async () => {
  const feedback = { ...local(), kind: 'FEEDBACK', contextSource: 'FEEDBACK' };
  const db = offline([feedback]);
  expect(await db.resolve()).toMatchObject({ kind: 'APPEND', round: null });
  db.feedback.mockResolvedValueOnce([]);
  expect((await db.resolve()).kind).toBe('DENIED');
  const { target, job } = remote('repository.analyze.v1');
  const regular = offline([target]);
  expect((await regular.resolve()).kind).toBe('APPEND');
  expect(regular.feedback).not.toHaveBeenCalled();
  const analysis = job.repositoryAnalysis;
  if (!analysis) throw new Error('Missing analysis fixture');
  const row = { ...analysis, feedbackAuthorizationId: 'original-grant' };
  const running = offline([
    {
      ...target,
      contextSource: 'FEEDBACK',
      invocation: {
        ...target.invocation,
        job: { ...job, repositoryAnalysis: row },
      },
    },
  ]);
  expect(await running.resolve()).toMatchObject({
    kind: 'APPEND',
    round: { executionId: 'execution' },
  });
  row.startedAt = new Date(0);
  expect((await running.resolve()).kind).toBe('DENIED');
  expect(running.readPermission).toHaveBeenCalledTimes(1);
});

test('代码补充按当前运行和本人绑定入库，换目标、关窗、失权都不新建任务', async () => {
  const { job, target, execution } = remote();
  const run = { ...execution, codeSupplementPhase: 'OPEN' };
  const store = offline([
    {
      ...target,
      invocation: {
        ...target.invocation,
        job: {
          ...job,
          attempts: [{ id: 'attempt', number: 2, execution: run }],
        },
      },
    },
  ]);
  const repo = { repository: 'sample/project', repositoryId: '42' };
  const send = (link?: CodeReply['link']) =>
    admitReply(store.db, group, '不改接口', undefined, { ...repo, link });
  expect((await send()).kind).toBe('SUPPLEMENT');
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: {
      contextSource: 'CODE_SUPPLEMENT',
      supplementState: 'PENDING',
      supplementExecutionId: execution.id,
      supplementBindingId: 'binding',
      supplementBindingVersion: 2,
    },
  });
  expect(
    (
      await send({
        repository: repo.repository,
        pullRequestNumber: 9,
        instruction: '补充测试',
      })
    ).kind,
  ).toBe('SUPPLEMENT');
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: {
      supplementState: 'NOT_INCLUDED',
      supplementExclusionReason: 'CODE_TARGET',
    },
  });
  store.binding.mockResolvedValueOnce(null);
  await send();
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: { supplementState: 'NOT_INCLUDED', supplementTargetId: null },
  });
  run.codeSupplementPhase = 'CLOSED';
  await send();
  expect(store.route.mock.calls.at(-1)?.[0]).toMatchObject({
    data: { supplementState: 'NOT_INCLUDED', finalReply: 'PENDING' },
  });
  expect(store.readPermission).not.toHaveBeenCalled();
});

test('已确认方案只接收整句可核对的限制或对应测试', () => {
  for (const text of ['不改接口，不新增依赖', '补充对应测试', '不要修改后端。'])
    expect(isConfirmedPlanDetail(text)).toBe(true);
  for (const text of [
    '不改接口，另做一个后台',
    '不改接口但增加一张表',
    '改成其他仓库',
    '执行第二个项目',
    '只修改后端',
  ])
    expect(isConfirmedPlanDetail(text)).toBe(false);
});

test('交付前复核已纳入的成员，权限变化、批次不符或已领取均停止交付', async () => {
  const { target, job, execution } = remote();
  const run = {
    executionId: execution.id,
    attemptId: 'attempt',
    externalRunId: execution.externalRunId,
    externalRunAttempt: execution.externalRunAttempt,
  };
  let permitted = false;
  let changed = false;
  let claimed = false;
  const scope = {
    ...group,
    repository: 'sample/project',
    repositoryId: '42',
    hasPermission: async ({ githubUserId }: { githubUserId: string }) =>
      githubUserId === '1' || (githubUserId === '2' && permitted),
  };
  const task = {
    ...execution,
    jobId: job.id,
    targetId: target.id,
    chatId: group.chatId,
    baseSha: 'a'.repeat(40),
    batch: 1,
    modelBatch: 1,
    githubUserId: '1',
    githubLogin: 'owner',
    bindingId: 'owner-binding',
    version: 1,
  };
  const row = {
    id: 'entry',
    state: 'CONSUMED',
    batch: 1,
    instruction: '不改接口',
    githubUserId: '2',
    githubLogin: 'member',
    bindingId: 'member-binding',
    version: 1,
  };
  const audit = mock(async () => ({}));
  const update = mock(async ({ where }: { where: object }) => {
    expect(where).toMatchObject({
      id: run.executionId,
      codeSupplementPhase: 'CLOSED',
      codeSupplementBatch: 1,
      codeModelBatch: 1,
      codeDeliveryClaimedAt: null,
    });
    claimed = true;
  });
  let reads = 0;
  const tx = {
    async $queryRaw(parts: TemplateStringsArray) {
      const sql = parts.join('?');
      if (sql.includes('FOR UPDATE OF j')) return [{ id: job.id }];
      if (sql.includes('FOR UPDATE OF e')) {
        expect(sql).toContain('e."codeDeliveryClaimedAt" IS NULL');
        expect(sql).toContain('"ExecutionCancellationRequest"');
        return claimed ? [] : [task];
      }
      if (sql.includes('m."supplementBatch"')) {
        reads++;
        return changed && reads === 2 ? [] : [row];
      }
      throw new Error('Unexpected query');
    },
    larkMessage: { count: async () => 1 },
    execution: { update },
    auditEvent: { create: audit },
    job: {
      findUnique: async () => ({
        ...job,
        invocation: {
          ...target.invocation,
          larkMessage: { id: target.id, kind: 'CHAT', chatType: 'GROUP' },
        },
      }),
    },
  };
  const db = new Proxy(offlineClient(), {
    get(_, key) {
      if (key !== '$transaction') throw new Error('Unexpected access');
      return async (work: (client: typeof tx) => Promise<unknown>) => work(tx);
    },
  });
  const deliver = (batch = 1) => {
    reads = 0;
    return prepareCodeTask(db, scope, run, { action: 'delivery', batch });
  };
  expect(await deliver()).toBeNull();
  permitted = true;
  expect(await deliver(0)).toBeNull();
  changed = true;
  expect(await deliver()).toBeNull();
  expect(update).not.toHaveBeenCalled();
  changed = false;
  expect(await deliver()).toMatchObject({
    kind: 'delivery',
    target: { repositoryId: '42', number: null, baseSha: task.baseSha },
  });
  expect(await deliver()).toBeNull();
  expect(update).toHaveBeenCalledTimes(1);
  expect(audit).toHaveBeenCalledTimes(1);
});

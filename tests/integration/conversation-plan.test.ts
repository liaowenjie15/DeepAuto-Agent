import { afterAll, beforeEach, expect, test } from 'bun:test';
import {
  beginConversationTurn,
  saveConversationPlan,
  markConversationResourceBound,
  createLarkTokenCipher,
  createOrGetLarkMessage,
  createPrismaClient,
  getTestEnvironment,
  processLarkTaskControl,
  claimNextLarkMessage,
  claimPlanReceipt,
  finishPlanReceipt,
  beginJobAttempt,
  startExecution,
  getActiveExecutionBootstrap,
  suspendUnclassifiedConversation,
  markConversationConfirmationHint,
  type ConversationConfiguration,
  type ConversationScope,
} from '../../packages/db/src';

const prisma = createPrismaClient(getTestEnvironment().databaseUrl);
const prefix = `conversation-plan-${crypto.randomUUID()}`;
const workspaceId = `${prefix}-workspace`;
const actorId = `${prefix}-actor`;
const otherActorId = `${prefix}-other`;
const appId = `${prefix}-app`;
const tenantKey = `${prefix}-tenant`;
const conversationKey = `feishu:${appId}:${tenantKey}:chat:topic`;
const cipher = createLarkTokenCipher(Buffer.alloc(32, 9).toString('base64'));
let baseSha = 'a'.repeat(40);
const config: ConversationConfiguration = {
  enabled: true,
  repository: 'deepauto/test',
  repositoryId: '42',
  baseRef: 'main',
  planTtlMs: 900_000,
  cipher,
  allowedGroupChatIds: ['chat'],
  readBase: async () => ({ repositoryId: '42', ref: 'main', sha: baseSha }),
};
const runtimeConfig = {
  appId,
  tenantKey,
  workspaceId,
  repository: config.repository,
  repositoryId: config.repositoryId,
  cipher,
  allowedGroupChatIds: ['chat'],
  conversation: config,
};
const scope: ConversationScope = {
  workspaceId,
  appId,
  tenantKey,
  actorId,
  senderOpenId: 'ou-self',
  conversationKey,
};
const draft = {
  objective: '去除重复请求',
  steps: ['限定当前列表请求', '保持原有加载行为'],
  exclusions: ['不改页面布局'],
};

async function message(
  instruction: string,
  override: Partial<ConversationScope> = {},
) {
  const current = { ...scope, ...override };
  const event = crypto.randomUUID();
  const created = await createOrGetLarkMessage(prisma, {
    authorized: {
      source: 'feishu',
      workspaceId: current.workspaceId,
      actorId: current.actorId,
      memberRole: 'OPERATOR',
      conversationKey: current.conversationKey,
      anchor: 'message',
      instruction,
      sourceEventId: `${prefix}-${event}`,
      receivedAt: new Date().toISOString(),
    },
    anchor: {
      appId: current.appId,
      tenantKey: current.tenantKey,
      chatId: 'chat',
      messageId: event,
    },
    senderOpenId: current.senderOpenId,
    chatType: 'group',
    conversationEnabled: true,
  });
  return prisma.larkMessage.update({
    where: { invocationId: created.invocationId },
    data: { processingState: 'CLAIMED', processingStartedAt: new Date() },
  });
}

async function plan(
  instruction = '只分析代码方案，不改接口',
  proposal = draft,
) {
  const source = await message(instruction);
  const turn = await beginConversationTurn(
    prisma,
    config,
    scope,
    source.invocationId,
  );
  expect(turn).not.toBeNull();
  const rendered = await saveConversationPlan(
    prisma,
    config,
    scope,
    source.invocationId,
    turn!,
    proposal,
    await config.readBase(),
  );
  expect(rendered).toContain('尚未检查仓库源码');
  await prisma.larkMessage.update({
    where: { id: source.id },
    data: { processingState: 'COMPLETED' },
  });
  return prisma.conversationPlan.findUniqueOrThrow({
    where: { sourceInvocationId: source.invocationId },
  });
}

async function command(
  text: string,
  override: Partial<ConversationScope> = {},
  options = runtimeConfig,
) {
  const source = await message(text, override);
  await processLarkTaskControl(prisma, options, source.id);
  return prisma.larkMessage.findUniqueOrThrow({
    where: { id: source.id },
    include: { taskControl: true, invocation: { include: { job: true } } },
  });
}

beforeEach(async () => {
  baseSha = 'a'.repeat(40);
  await prisma.planConfirmation.deleteMany({
    where: { actorId: { in: [actorId, otherActorId] } },
  });
  await prisma.conversationContext.deleteMany({ where: { workspaceId } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId } });
  await prisma.invocation.deleteMany({ where: { workspaceId } });
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.workspace.create({
    data: {
      id: workspaceId,
      members: {
        create: [
          {
            id: actorId,
            larkOpenId: 'ou-self',
            role: 'OPERATOR',
            githubUserId: `${prefix}-github`,
          },
          {
            id: otherActorId,
            larkOpenId: 'ou-other',
            role: 'OPERATOR',
            githubUserId: `${prefix}-other-github`,
          },
        ],
      },
      repositories: { create: { providerRepositoryId: '42' } },
    },
  });
});
afterAll(async () => {
  await prisma.$disconnect();
});

test('analysis creates only an encrypted plan; explicit confirmation creates one task and outbox', async () => {
  const proposed = await plan();
  expect(proposed.contentEncrypted).not.toContain(draft.objective);
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(0);
  const accepted = await command(`/execute ${proposed.publicId}`);
  expect(accepted.kind).toBe('PLAN_EXECUTION');
  expect(accepted.processingState).toBe('WAITING_PR');
  expect(accepted.taskControl?.outcome).toBe('queued');
  expect(accepted.finalReply).toBe('PENDING');
  const receipt = await claimPlanReceipt(prisma, runtimeConfig);
  expect(receipt?.text).toContain(accepted.publicTaskId);
  await finishPlanReceipt(prisma, runtimeConfig, receipt!.id);
  expect(
    (
      await prisma.taskControlRequest.findUniqueOrThrow({
        where: { messageId: accepted.id },
      })
    ).receiptState,
  ).toBe('UNKNOWN');
  expect(await claimPlanReceipt(prisma, runtimeConfig)).toBeNull();
  const repeated = await command(`/execute ${proposed.publicId}`);
  expect(repeated.taskControl?.outcome).toBe('already_queued');
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(1);
  expect(
    await prisma.outboxEvent.count({
      where: { jobId: accepted.invocation.job!.id },
    }),
  ).toBe(1);
  const detail = await command(`/task ${accepted.publicTaskId}`);
  expect(detail.taskControl?.outcome).toBe('detail');
  expect(
    (await command(`/cancel ${accepted.publicTaskId}`)).taskControl?.outcome,
  ).toBe('cancelled');
});

test('editing invalidates old confirmation first, and reset rejects an in-flight plan save', async () => {
  const first = await plan();
  const edit = await message('修改代码方案，不做缓存，只做步骤一');
  const turn = await beginConversationTurn(
    prisma,
    config,
    scope,
    edit.invocationId,
  );
  expect(
    (await command(`/execute ${first.publicId}`)).taskControl?.outcome,
  ).toBe('pending_revision');
  await command('/plan reset');
  expect(
    await saveConversationPlan(
      prisma,
      config,
      scope,
      edit.invocationId,
      turn!,
      draft,
      await config.readBase(),
    ),
  ).toBeNull();
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(0);
});

test('same-topic other members, other conversations and tenants cannot confirm a public plan', async () => {
  const proposed = await plan();
  for (const override of [
    { actorId: otherActorId, senderOpenId: 'ou-other' },
    { conversationKey: `${conversationKey}-other` },
  ])
    expect(
      (await command(`/execute ${proposed.publicId}`, override)).taskControl
        ?.outcome,
    ).toBe('not_found');
  expect(
    (
      await command(`/execute ${proposed.publicId}`, {
        tenantKey: `${tenantKey}-other`,
      })
    ).taskControl?.outcome,
  ).toBeNull();
  await prisma.workspaceMember.update({
    where: { id: actorId },
    data: { active: false },
  });
  expect(
    (await command(`/execute ${proposed.publicId}`)).taskControl?.outcome,
  ).toBe('unauthorized');
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(0);
});

test('persisted unprocessed revisions cannot be overtaken and unknown constraints suspend old confirmation', async () => {
  const proposed = await plan();
  const edit = await message('登录页不要动');
  expect(edit.kind).toBe('CONVERSATION');
  expect(
    (await command(`/execute ${proposed.publicId}`)).taskControl?.outcome,
  ).toBe('pending_revision');
  expect(
    await suspendUnclassifiedConversation(
      prisma,
      config,
      scope,
      edit.invocationId,
    ),
  ).toBe(true);
  expect(
    (
      await prisma.conversationPlan.findUniqueOrThrow({
        where: { id: proposed.id },
      })
    ).state,
  ).toBe('INVALIDATED');
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(0);
});

test('a deterministic confirmation hint does not change the plan or block the later explicit selector', async () => {
  const proposed = await plan();
  const hint = await message('执行吧');
  await markConversationConfirmationHint(
    prisma,
    config,
    scope,
    hint.invocationId,
  );
  expect(
    (await command(`/execute ${proposed.publicId}`)).taskControl?.outcome,
  ).toBe('queued');
});

test('final consumption uses current server time and rolls back all writes when encryption fails', async () => {
  const expired = await plan();
  const source = await message(`/execute ${expired.publicId}`);
  await prisma.conversationPlan.update({
    where: { id: expired.id },
    data: { expiresAt: new Date(Date.now() - 1_000) },
  });
  await processLarkTaskControl(
    prisma,
    runtimeConfig,
    source.id,
    new Date(Date.now() - 5_000),
  );
  expect(
    (
      await prisma.taskControlRequest.findUniqueOrThrow({
        where: { messageId: source.id },
      })
    ).outcome,
  ).toBe('expired');
  const proposed = await plan();
  const confirmation = await message(`/execute ${proposed.publicId}`);
  const brokenCipher = {
    ...cipher,
    encrypt() {
      throw new Error('encryption unavailable');
    },
  };
  await expect(
    processLarkTaskControl(
      prisma,
      {
        ...runtimeConfig,
        cipher: brokenCipher,
        conversation: { ...config, cipher: brokenCipher },
      },
      confirmation.id,
    ),
  ).rejects.toThrow('encryption unavailable');
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(0);
  expect(await prisma.planConfirmation.count({ where: { actorId } })).toBe(0);
});

test('disabling the feature keeps an established scope on the new worker protocol', async () => {
  await plan();
  const event = crypto.randomUUID();
  const inbound = await createOrGetLarkMessage(prisma, {
    authorized: {
      source: 'feishu',
      workspaceId,
      actorId,
      memberRole: 'OPERATOR',
      conversationKey,
      anchor: 'message',
      instruction: '实现新功能',
      sourceEventId: `${prefix}-${event}`,
      receivedAt: new Date().toISOString(),
    },
    anchor: { appId, tenantKey, chatId: 'chat', messageId: event },
    senderOpenId: scope.senderOpenId,
    chatType: 'group',
    conversationEnabled: false,
  });
  expect(
    (
      await prisma.larkMessage.findUniqueOrThrow({
        where: { invocationId: inbound.invocationId },
      })
    ).kind,
  ).toBe('CONVERSATION');
});

test('expired plans, base drift, explicit read-only constraints and disabled confirmation fail closed', async () => {
  const expired = await plan();
  await prisma.conversationPlan.update({
    where: { id: expired.id },
    data: { expiresAt: new Date(0) },
  });
  expect(
    (await command(`/execute ${expired.publicId}`)).taskControl?.outcome,
  ).toBe('expired');
  const changed = await plan();
  baseSha = 'b'.repeat(40);
  expect(
    (await command(`/execute ${changed.publicId}`)).taskControl?.outcome,
  ).toBe('base_changed');
  const readOnly = await plan('分析代码方案，禁止修改代码');
  expect(
    (await command(`/execute ${readOnly.publicId}`)).taskControl?.outcome,
  ).toBe('read_only');
  expect(
    (
      await command(
        `/execute ${readOnly.publicId}`,
        {},
        { ...runtimeConfig, conversation: { ...config, enabled: false } },
      )
    ).taskControl?.outcome,
  ).toBe('disabled');
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(0);
});

test('resource-bound turns cannot load previous plans or save resource-derived content', async () => {
  const proposed = await plan();
  const resource = await message(
    '阅读文档 https://example.feishu.cn/docx/doc123456 并生成代码方案',
  );
  await markConversationResourceBound(
    prisma,
    config,
    scope,
    resource.invocationId,
  );
  expect(
    await beginConversationTurn(prisma, config, scope, resource.invocationId),
  ).toBeNull();
  const context = await prisma.conversationContext.findFirstOrThrow({
    where: { workspaceId, actorId },
  });
  expect(
    await saveConversationPlan(
      prisma,
      config,
      scope,
      resource.invocationId,
      {
        contextId: context.id,
        version: context.version,
        state: {
          schemaVersion: 1,
          constraints: [],
          analysisOnly: true,
          exclusions: [],
        },
      },
      {
        objective: 'PRIVATE_RESOURCE_BODY',
        steps: ['PRIVATE_RESOURCE_SUMMARY'],
        exclusions: [],
      },
      await config.readBase(),
    ),
  ).toBeNull();
  expect(
    await prisma.conversationPlan.count({
      where: { context: { workspaceId } },
    }),
  ).toBe(1);
  expect(
    (
      await prisma.conversationPlan.findUniqueOrThrow({
        where: { id: proposed.id },
      })
    ).state,
  ).toBe('AWAITING_EXECUTION');
});

test('plan revisions preserve generated exclusions and resource taint defeats an in-flight save', async () => {
  await plan();
  const second = await plan('修改代码方案，不做缓存', {
    objective: '调整请求',
    steps: ['合并重复请求'],
    exclusions: [],
  });
  const displayed = await command(`/plan ${second.publicId}`);
  expect(
    cipher.decrypt(
      displayed.finalText!,
      `lark-reply:${workspaceId}:${displayed.invocationId}`,
    ),
  ).toContain('不改页面布局');
  const source = await message('修改代码方案');
  const turn = await beginConversationTurn(
    prisma,
    config,
    scope,
    source.invocationId,
  );
  await markConversationResourceBound(
    prisma,
    config,
    scope,
    source.invocationId,
  );
  expect(
    await saveConversationPlan(
      prisma,
      config,
      scope,
      source.invocationId,
      turn!,
      draft,
      await config.readBase(),
    ),
  ).toBeNull();
});

test('concurrent confirmations consume once and reset preserves the already queued job', async () => {
  const proposed = await plan();
  const results = await Promise.all([
    command(`/execute ${proposed.publicId}`),
    command(`/execute ${proposed.publicId}`),
  ]);
  expect(results.map((result) => result.taskControl?.outcome).sort()).toEqual([
    'already_queued',
    'queued',
  ]);
  const queued = results.find(
    (result) => result.taskControl?.outcome === 'queued',
  )!;
  await command('/plan reset');
  expect(
    (
      await prisma.job.findUniqueOrThrow({
        where: { id: queued.invocation.job!.id },
      })
    ).status,
  ).toBe('QUEUED');
  await message('新的普通聊天');
  expect(await claimNextLarkMessage(prisma, runtimeConfig)).toBeNull();
});

test('confirmed instruction and exact base are supplied only through scoped bootstrap decryption', async () => {
  const proposed = await plan();
  const accepted = await command(`/execute ${proposed.publicId}`);
  const attempt = await beginJobAttempt(prisma, accepted.invocation.job!.id);
  const execution = await startExecution(prisma, {
    attemptId: attempt!.id,
    callbackExpiresAt: new Date(Date.now() + 600_000),
  });
  expect(await getActiveExecutionBootstrap(prisma, execution.id)).toBeNull();
  const bootstrap = await getActiveExecutionBootstrap(
    prisma,
    execution.id,
    new Date(),
    cipher,
  );
  expect(bootstrap?.instruction).toContain(draft.objective);
  expect(bootstrap?.instruction).toContain('不修改接口');
  expect(bootstrap?.instruction).not.toContain(`/execute ${proposed.publicId}`);
  expect(bootstrap?.planBase).toEqual({ ref: 'main', sha: baseSha });
});

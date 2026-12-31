import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { createGatewayApp } from '../../apps/gateway/src/app';
import { createLarkIngress } from '../../apps/gateway/src/lark-ingress';
import { executeQueuedGitHubActionsJob } from '../../apps/worker/src/execute-job';
import { startExecutionControlWorkerRuntime } from '../../apps/worker/src/execution-control-worker-runtime';
import { startGitHubActionsWorkerRuntime } from '../../apps/worker/src/github-actions-worker-runtime';
import { startLarkChatRuntime } from '../../apps/worker/src/lark-chat-runtime';
import { processLarkResponder } from '../../apps/worker/src/lark-responder';
import { createWorkerExecutionRouter } from '../../apps/worker/src/worker-bootstrap';
import {
  larkOfficePilotSchema,
  repositoryAnalysisBudgetDefaults,
} from '../../packages/contracts/src';
import {
  beginConversationTurn,
  claimNextLarkMessage,
  createExecutionControlQueue,
  createJobQueue,
  createLarkPullRequestJob,
  createLarkRepositoryAnalysis,
  createLarkTokenCipher,
  createOrGetLarkMessage,
  createPrismaClient,
  createRedisConnection,
  enqueueCodexSmoke,
  getTestEnvironment,
  type PrismaClient,
  processLarkTaskControl,
  releaseConversationClaim,
  saveConversationPlan,
} from '../../packages/db/src';
import type {
  GitHubRepositoryPermissionReader,
  GitHubWorkflowController,
} from '../../packages/github/src';
import type { FeishuClient } from '../../packages/lark/src';
import {
  type ExpectedExecution,
  executionMatrix,
  syntheticRepository,
} from './execution-matrix';

import { reactStep, withResponderModel } from './feishu-responder';

export const [smoke, qa, office, analysis, code, agent, native, nativeV2] =
  executionMatrix;
export const referenceQuestion =
  '项目接入飞书时，能结合 lark-doc 说明解释 docs +fetch 的参数吗？';
export const question = '项目的异步队列为什么需要幂等键？';
export const answer = '这是合成验收回答。';
export const field = {
  operation: 'field',
  text: '请在试点表新增一个文本字段。',
  appToken: 'DemoBase01',
  tableId: 'tblDemo01',
  name: '办公验收备注',
  fieldEditorsVerified: true,
} as const;
export const fixedCommit = 'a'.repeat(40);
const configured = syntheticRepository(code);
const environment = getTestEnvironment();
export const db = createPrismaClient(environment.databaseUrl);
export const redis = createRedisConnection(environment.redisUrl);
let runSequence = Date.now() * 1000 + randomInt(1, 500);

// Publishers and background expiry scans must see only this test's data.
function scopedClient(workspaceId: string): PrismaClient {
  return db.$extends({
    query: {
      execution: {
        async findMany({ args, query }) {
          args.where = {
            AND: [
              args.where ?? {},
              { attempt: { job: { invocation: { workspaceId } } } },
            ],
          };
          return query(args);
        },
      },
      outboxEvent: {
        async findMany({ args, query }) {
          args.where = {
            AND: [args.where ?? {}, { job: { invocation: { workspaceId } } }],
          };
          return query(args);
        },
      },
    },
  }) as unknown as PrismaClient;
}

export async function eventually(predicate: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 8000;
  while (!(await predicate())) {
    if (performance.now() >= deadline)
      throw new Error('Fixture condition timed out');
    await Bun.sleep(20);
  }
}

function controllers(workspaceId: string) {
  const runs = new Map<
    number,
    { executionId: string; row: ExpectedExecution; cancelled: boolean }
  >();
  // Bootstrap material never enters the trace or the test output.
  const bootstrap = new Map<string, string>();
  const traces = executionMatrix.map((row) => {
    const calls = { start: 0, lookup: 0, cancelRun: 0, valid: true };
    const { repository } = syntheticRepository(row);
    const controller: GitHubWorkflowController = {
      async dispatch(input) {
        calls.start++;
        const id = input.inputs?.execution_id;
        const capability = input.inputs?.bootstrap_capability;
        if (
          !id ||
          !capability ||
          input.workflow !== row.workflow ||
          input.ref !== 'main' ||
          input.repository !== repository ||
          Object.keys(input.inputs ?? {})
            .sort()
            .join(',') !== 'bootstrap_capability,execution_id'
        ) {
          calls.valid = false;
          throw new Error('Unexpected dispatch');
        }
        // An independent connection cannot see an uncommitted transaction.
        const committed = await db.execution.findFirst({
          where: {
            id,
            status: 'RUNNING',
            capabilityId: row.id,
            externalRunId: null,
            callbackClaim: { usedAt: null },
            attempt: {
              status: 'RUNNING',
              job: { status: 'RUNNING', invocation: { workspaceId } },
            },
          },
          select: {
            attempt: { select: { job: { select: { conversationKey: true } } } },
          },
        });
        if (
          !committed ||
          (await redis.get(
            `deepauto:conversation:${committed.attempt.job.conversationKey}`,
          )) !== id
        ) {
          calls.valid = false;
          throw new Error('Dispatch before commit or lease transfer');
        }
        const runId = ++runSequence;
        runs.set(runId, { executionId: id, row, cancelled: false });
        bootstrap.set(id, capability);
      },
      async getRun(input) {
        calls.lookup++;
        const run = runs.get(input.runId);
        if (
          !run ||
          run.row !== row ||
          input.repository !== repository ||
          (row.id.startsWith('codex.') && input.runAttempt !== 1)
        ) {
          calls.valid = false;
          throw new Error('Unexpected lookup');
        }
        return {
          id: input.runId,
          runAttempt: 1,
          status: run.cancelled ? 'completed' : 'in_progress',
          conclusion: run.cancelled ? 'cancelled' : null,
          displayTitle: `${row.title} ${run.executionId}`,
          url: 'https://example.test/run',
        };
      },
      async cancelRun(input, _expected, assertCanSend) {
        if (assertCanSend) await assertCanSend();
        calls.cancelRun++;
        const run = runs.get(input.runId);
        if (
          !run ||
          run.row !== row ||
          input.repository !== repository ||
          row.id.startsWith('codex.')
        )
          calls.valid = false;
      },
    };
    return { row, calls, controller };
  });
  const restoreRun = (executionId: string, row: ExpectedExecution) => {
    const runId = ++runSequence;
    runs.set(runId, { executionId, row, cancelled: false });
    return runId;
  };
  const adapter = (id: string) => {
    const found = traces.find((entry) => entry.row.id === id);
    if (!found) throw new Error('Unknown test controller');
    return found;
  };
  const makeRouter = () =>
    createWorkerExecutionRouter(
      configured,
      (profile) => adapter(profile.id).controller,
    );
  function runFor(executionId: string) {
    const found = Array.from(runs).find(
      ([, run]) => run.executionId === executionId,
    );
    if (!found) throw new Error('Synthetic Run not found');
    const [runId, run] = found;
    return { runId, run, capability: () => bootstrap.get(executionId) };
  }
  return { traces, adapter, runs, makeRouter, runFor, restoreRun };
}

export type ExecutionFixture = Awaited<ReturnType<typeof executionFixture>>;

export async function executionFixture() {
  const workspaceId = `p2-${crypto.randomUUID()}`;
  const actorId = `${workspaceId}-member`;
  const senderOpenId = 'ou_SyntheticOperator';
  const chatId = 'oc_Synthetic';
  const botOpenId = 'ou_SyntheticBot';
  const scope = {
    workspaceId,
    appId: `cli_${workspaceId}`,
    tenantKey: `tenant_${workspaceId}`,
  };
  const githubUserId = '1701';
  const larkTrust = { ...scope, allowedGroupChatIds: [chatId] };
  const cipher = createLarkTokenCipher(randomBytes(32).toString('base64'));
  const pilot = larkOfficePilotSchema.parse({
    memberId: actorId,
    groupChatId: chatId,
    requests: [field],
  });
  const prisma = scopedClient(workspaceId);
  const actions = controllers(workspaceId);
  const permission = { allowed: true, reads: 0 };
  const codePermissionReader: GitHubRepositoryPermissionReader = {
    async read(identity) {
      permission.reads++;
      return permission.allowed &&
        identity.repository === configured.repository &&
        identity.repositoryId === configured.repositoryId &&
        identity.githubUserId === githubUserId &&
        identity.githubLogin === 'synthetic'
        ? 'write'
        : null;
    },
  };
  const deps = {
    prisma,
    redis,
    router: actions.makeRouter(),
    larkTrust,
    codePermissionReader,
    analysisCipher: cipher,
    configuredRepository: configured.repository,
    feishuCodexEnabled: true,
    smokeWorkspaceId: workspaceId,
    analysisEnabled: true,
  };
  await db.workspace.create({
    data: {
      id: workspaceId,
      repositories: {
        create: [smoke, code].map((row) => ({
          providerRepositoryId: syntheticRepository(row).repositoryId,
        })),
      },
      members: {
        create: {
          id: actorId,
          role: 'OPERATOR',
          githubUserId,
          githubLogin: 'synthetic',
          larkOpenId: senderOpenId,
        },
      },
    },
  });
  await db.gitHubIdentityBinding.create({
    data: { workspaceId, actorId, githubUserId, githubLogin: 'synthetic' },
  });
  const replies: {
    messageId: string;
    scoped: boolean;
    exactAnswer: boolean;
  }[] = [];
  const receipts = {
    reactions: [] as string[],
    cards: [] as string[],
    updates: [] as string[],
    scoped: true,
  };
  function inScope(anchor: Parameters<FeishuClient['react']>[0]) {
    return (
      anchor.appId === scope.appId &&
      anchor.tenantKey === scope.tenantKey &&
      anchor.chatId === chatId
    );
  }
  const client: FeishuClient = {
    async react(anchor) {
      receipts.reactions.push(anchor.messageId);
      receipts.scoped &&= inScope(anchor);
    },
    async reply(anchor, text) {
      replies.push({
        messageId: anchor.messageId,
        scoped: inScope(anchor),
        exactAnswer: text === answer,
      });
      return 'fixture-receipt';
    },
    async replyStatusCard(anchor) {
      receipts.cards.push(anchor.messageId);
      receipts.scoped &&= inScope(anchor);
      return 'fixture-card';
    },
    async updateStatusCard(anchor) {
      receipts.updates.push(anchor.messageId);
      receipts.scoped &&= inScope(anchor);
    },
    async replyCard() {
      throw new Error('Unexpected authorization');
    },
    async start() {
      throw new Error('External ingress disabled');
    },
    close() {},
  };
  const poll = (repository = syntheticRepository(qa).repository) =>
    startLarkChatRuntime(
      prisma,
      {
        ...larkTrust,
        appSecret: crypto.randomUUID(),
        repository,
        codexReceipts: {},
        cipher,
      },
      client,
    ).close();
  function receive(
    messageId: string,
    text = question,
    enabled = true,
    connection = prisma,
    rootId?: string,
    nativeExecution = false,
  ) {
    const ingress = createLarkIngress(connection, {
      ...larkTrust,
      botOpenId,
      client,
      nativeExecution,
      codexPilot: enabled
        ? { memberId: actorId, groupChatId: chatId }
        : undefined,
      office: {
        pilot,
        async confirm() {
          throw new Error('Unexpected confirmation');
        },
        async authorize() {
          throw new Error('Unexpected OAuth');
        },
      },
    });
    return ingress.handle({
      app_id: scope.appId,
      tenant_key: scope.tenantKey,
      sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: 'group',
        message_type: 'text',
        ...(rootId ? { root_id: rootId } : {}),
        content: JSON.stringify({ text: `@_user_1 ${text}` }),
        create_time: String(Date.now()),
        mentions: [{ key: '@_user_1', id: { open_id: botOpenId } }],
      },
    });
  }
  async function respond(
    connection = prisma,
    target: 'codex' | 'codex_agent' = 'codex',
  ) {
    const message = await claimNextLarkMessage(connection, scope);
    if (!message?.responder) return null;
    return withResponderModel(
      (model) =>
        processLarkResponder(connection, larkTrust, model, client, message),
      [
        [reactStep],
        [{ name: 'dispatch', input: { target, effort: 'medium' } }],
      ],
    );
  }
  const message = (messageId: string) =>
    prisma.larkMessage.findFirstOrThrow({
      where: {
        messageId,
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        invocation: { workspaceId },
      },
      select: {
        id: true,
        kind: true,
        contextSource: true,
        finalReply: true,
        invocationId: true,
        invocation: { select: { job: { select: { id: true } } } },
      },
    });
  const analysisConfig = {
    ...configured,
    enabled: true,
    cipher,
    allowedGroupChatIds: [chatId],
    readBase: async () => ({
      repositoryId: configured.repositoryId,
      ref: 'main',
      sha: fixedCommit,
    }),
    readLatestPullRequest: async () => null,
  };
  const webhookSecret = crypto.randomUUID();
  const githubIngress = createGatewayApp({
    prisma,
    githubWebhookSecret: webhookSecret,
    githubWorkspaceId: workspaceId,
    githubBotMention: '@fixture',
    githubPullRequestInspector: { inspect: async () => ({ isFork: false }) },
    githubCodePermissionReader: codePermissionReader,
  });
  const pullRequests = new Map<string, number>();
  function receiveGitHub(reference: string, thread = reference) {
    if (!pullRequests.has(thread)) pullRequests.set(thread, ++runSequence);
    const body = JSON.stringify({
      action: 'created',
      repository: {
        id: configured.repositoryId,
        full_name: configured.repository,
      },
      issue: { number: pullRequests.get(thread), pull_request: {} },
      comment: {
        id: reference,
        body: '@fixture Synthetic change request',
        user: { id: githubUserId },
      },
    });
    return githubIngress.fetch(
      new Request('https://gateway.example.test/github/webhooks', {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-github-delivery': reference,
          'x-github-event': 'issue_comment',
          'x-hub-signature-256': `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`,
        },
      }),
    );
  }
  async function submit(
    row: ExpectedExecution,
    reference: string = crypto.randomUUID(),
    feishuCode = false,
    thread = reference,
  ) {
    if (row.id === smoke.id)
      return (await enqueueCodexSmoke(prisma, workspaceId, reference)).job.id;
    if (row.id === native.id || row.id === nativeV2.id) {
      const nativeVersion = row.id === nativeV2.id ? 2 : 1;
      await prisma.larkOfficePolicy.upsert({
        where: { workspaceId_appId_tenantKey: scope },
        create: { ...scope, nativeEnabled: true, nativeVersion },
        update: {
          nativeEnabled: true,
          nativeVersion,
          ...(nativeVersion === 1 && { nativeGrants: [] }),
        },
      });
      await receive('om_' + reference, question, true, prisma, undefined, true);
      if ((await respond()) !== 'native')
        throw new Error('Missing native dispatch');
      const saved = await message('om_' + reference);
      if (!saved.invocation.job) throw new Error('Missing native Job');
      return saved.invocation.job.id;
    }
    if (row.id === qa.id || row.id === office.id || row.id === agent.id) {
      await receive(
        reference,
        row.id === office.id
          ? field.text
          : row.id === agent.id
            ? referenceQuestion
            : question,
      );
      const target = row.id === agent.id ? 'codex_agent' : 'codex';
      if (row.id !== office.id && (await respond(prisma, target)) !== target)
        throw new Error('Missing responder dispatch');
      const saved = await message(reference);
      if (!saved.invocation.job || saved.kind !== row.kind)
        throw new Error('Incorrect first reception');
      return saved.invocation.job.id;
    }
    if (row.id === code.id && !feishuCode) {
      const response = await receiveGitHub(reference, thread);
      const result = (await response.json()) as {
        status: string;
        jobId?: string;
      };
      if (
        response.status !== 202 ||
        result.status !== 'accepted' ||
        !result.jobId
      )
        throw new Error('Synthetic GitHub admission denied');
      return result.jobId;
    }
    const conversationKey = `feishu:${scope.tenantKey}:${chatId}:${thread}`;
    const { invocationId } = await createOrGetLarkMessage(prisma, {
      authorized: {
        source: 'feishu',
        workspaceId,
        actorId,
        memberRole: 'OPERATOR',
        conversationKey,
        anchor: 'message',
        instruction:
          row.id === analysis.id ? '/analyze 解释调用链' : '合成代码修改请求',
        sourceEventId: reference,
        receivedAt: new Date().toISOString(),
      },
      anchor: {
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        chatId,
        messageId: reference,
      },
      senderOpenId,
      chatType: 'group',
    });
    await prisma.larkMessage.update({
      where: { invocationId },
      data: { processingState: 'CLAIMED' },
    });
    if (row.id === analysis.id) {
      const result = await createLarkRepositoryAnalysis(
        prisma,
        analysisConfig,
        { ...scope, actorId, senderOpenId, conversationKey },
        invocationId,
        '解释调用链',
        repositoryAnalysisBudgetDefaults.low,
      );
      if (!result) throw new Error('Synthetic analysis denied');
    } else {
      const result = await createLarkPullRequestJob(prisma, {
        ...scope,
        actorId,
        invocationId,
        repositoryId: configured.repositoryId,
      });
      if (!result) throw new Error('Synthetic Feishu code request denied');
    }
    return (
      await prisma.job.findUniqueOrThrow({
        where: { invocationId },
        select: { id: true },
      })
    ).id;
  }
  const dispatch = (jobId: string, workerId: string = crypto.randomUUID()) =>
    executeQueuedGitHubActionsJob({ jobId, workerId }, deps);
  async function confirmPlan() {
    const conversationKey = `feishu:${scope.appId}:${scope.tenantKey}:${chatId}:${crypto.randomUUID()}`;
    const context = { ...scope, actorId, senderOpenId, conversationKey };
    const config = {
      ...configured,
      enabled: true,
      cipher,
      allowedGroupChatIds: [chatId],
      baseRef: 'main',
      planTtlMs: 900_000,
      readBase: analysisConfig.readBase,
    };
    async function claimedMessage(instruction: string) {
      const messageId = crypto.randomUUID();
      const { invocationId } = await createOrGetLarkMessage(prisma, {
        authorized: {
          source: 'feishu',
          workspaceId,
          actorId,
          memberRole: 'OPERATOR',
          conversationKey,
          anchor: 'message',
          instruction,
          sourceEventId: messageId,
          receivedAt: new Date().toISOString(),
        },
        anchor: {
          appId: scope.appId,
          tenantKey: scope.tenantKey,
          chatId,
          messageId,
        },
        senderOpenId,
        chatType: 'group',
        conversationEnabled: true,
      });
      return prisma.larkMessage.update({
        where: { invocationId },
        data: { processingState: 'CLAIMED', processingStartedAt: new Date() },
        select: { id: true, invocationId: true },
      });
    }
    const original = await claimedMessage('只分析代码方案，不改接口');
    const turn = await beginConversationTurn(
      prisma,
      config,
      context,
      original.invocationId,
    );
    if (!turn) throw new Error('Missing synthetic conversation turn');
    await saveConversationPlan(
      prisma,
      config,
      context,
      original.invocationId,
      turn,
      {
        objective: '去除重复请求',
        steps: ['限定当前列表请求', '保持原有加载行为'],
        exclusions: ['不改页面布局'],
      },
      await config.readBase(),
    );
    await prisma.larkMessage.update({
      where: { id: original.id },
      data: { processingState: 'COMPLETED' },
    });
    const plan = await prisma.conversationPlan.findUniqueOrThrow({
      where: { sourceInvocationId: original.invocationId },
      select: { publicId: true },
    });
    const command = await claimedMessage(`/execute ${plan.publicId}`);
    await processLarkTaskControl(
      prisma,
      {
        ...scope,
        ...configured,
        cipher,
        allowedGroupChatIds: [chatId],
        conversation: config,
      },
      command.id,
    );
    return prisma.planConfirmation.findUniqueOrThrow({
      where: { confirmationInvocationId: command.invocationId },
      select: {
        jobId: true,
        actorId: true,
        scopeHash: true,
        plan: {
          select: { scopeHash: true, baseSha: true, repositoryId: true },
        },
      },
    });
  }
  const stored = (jobId: string) =>
    prisma.job.findFirstOrThrow({
      where: { id: jobId, invocation: { workspaceId } },
      select: {
        id: true,
        invocationId: true,
        status: true,
        conversationKey: true,
        currentAttemptNumber: true,
        capabilityId: true,
        capabilityPolicy: true,
        capabilityPolicyHash: true,
        invocation: { select: { source: true, repositoryId: true } },
        attempts: {
          select: {
            id: true,
            number: true,
            status: true,
            execution: {
              select: {
                id: true,
                status: true,
                externalRunId: true,
                externalRunAttempt: true,
                startedAt: true,
                bootstrapExpiresAt: true,
                capabilityId: true,
                capabilityPolicy: true,
                capabilityPolicyHash: true,
                callbackClaim: { select: { usedAt: true, expiresAt: true } },
              },
            },
          },
        },
      },
    });
  const owner = (conversationKey: string) =>
    redis.get(`deepauto:conversation:${conversationKey}`);
  const closeWorkers: (() => Promise<void>)[] = [];
  const startQueues = () => {
    const queueName = `${workspaceId}-jobs`;
    const controlName = `${workspaceId}-control`;
    const jobs = createJobQueue(queueName, redis);
    const controls = createExecutionControlQueue(controlName, redis);
    const execution = startGitHubActionsWorkerRuntime(
      {
        workerId: workspaceId,
        queueName,
        connection: redis,
        retryPublisherIntervalMilliseconds: 100,
      },
      deps,
    );
    const control = startExecutionControlWorkerRuntime(
      {
        queueName: controlName,
        connection: redis,
        publisherIntervalMilliseconds: 100,
      },
      deps,
    );
    closeWorkers.push(async () => {
      await Promise.all([execution.close(), control.close()]);
      try {
        await jobs.obliterate({ force: true });
        await controls.obliterate({ force: true });
      } finally {
        await Promise.all([jobs.close(), controls.close()]);
      }
    });
    return { jobs, controls };
  };
  async function cleanup() {
    for (const close of closeWorkers) await close();
    const executions = await prisma.execution.findMany({
      where: { attempt: { job: { invocation: { workspaceId } } } },
      select: {
        id: true,
        attempt: { select: { job: { select: { conversationKey: true } } } },
      },
    });
    for (const item of executions)
      await releaseConversationClaim(
        redis,
        item.attempt.job.conversationKey,
        item.id,
      );
    await db.analysisModelReservation.deleteMany({
      where: { analysis: { workspaceId } },
    });
    await db.repositoryAnalysis.deleteMany({ where: { workspaceId } });
    await db.planConfirmation.deleteMany({
      where: { actorId, job: { invocation: { workspaceId } } },
    });
    await db.conversationContext.deleteMany({ where: { workspaceId } });
    await db.auditEvent.deleteMany({ where: { workspaceId } });
    await db.invocation.deleteMany({
      where: { workspaceId, larkMessage: { is: { kind: 'SUPPLEMENT' } } },
    });
    await db.job.deleteMany({ where: { invocation: { workspaceId } } });
    await db.invocation.deleteMany({ where: { workspaceId } });
    await db.workspace.delete({ where: { id: workspaceId } });
  }
  return {
    scope,
    actorId,
    senderOpenId,
    chatId,
    cipher,
    pilot,
    prisma,
    actions,
    deps,
    client,
    replies,
    receipts,
    poll,
    receive,
    respond,
    receiveGitHub,
    permission,
    analysisConfig,
    message,
    submit,
    confirmPlan,
    dispatch,
    stored,
    owner,
    startQueues,
    cleanup,
  };
}

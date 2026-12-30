import { afterAll, afterEach, expect, test } from 'bun:test';
import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import {
  parseGatewayConfiguration,
  startGatewayRuntime,
} from '../../apps/gateway/src/gateway-bootstrap';
import {
  type ExecuteQueuedGitHubActionsJobDependencies,
  executeQueuedGitHubActionsJob,
  releaseGitHubActionsExecutionConversation,
} from '../../apps/worker/src/execute-job';
import { startExecutionControlWorkerRuntime } from '../../apps/worker/src/execution-control-worker-runtime';
import { startGitHubActionsExecutionReconciler } from '../../apps/worker/src/github-actions-execution-reconciler';
import { startGitHubActionsWorkerRuntime } from '../../apps/worker/src/github-actions-worker-runtime';
import { startLarkChatRuntime } from '../../apps/worker/src/lark-chat-runtime';
import { processLarkResponder } from '../../apps/worker/src/lark-responder';
import {
  codexSmokeExpectedAnswer,
  codexSmokeReconciliationGraceMilliseconds,
  codexSmokeRepositoryId,
} from '../../packages/contracts/src';
import {
  acceptCodexFeishuCallback,
  acceptCodexSmokeCallback,
  claimNextLarkMessage,
  consumeExecutionBootstrapCapability,
  createExecutionControlQueue,
  createJobQueue,
  createLarkTokenCipher,
  createOrGetLarkMessage,
  createPrismaClient,
  createRedisConnection,
  enqueueCodexSmoke,
  getActiveExecutionBootstrap,
  getTestEnvironment,
  type PrismaClient,
  publishPendingExecutionControlEvents,
  publishPendingOutboxEvents,
  reconcileExpiredExecutionBootstraps,
  releaseConversationClaim,
  tryClaimConversation,
} from '../../packages/db/src';
// Use the same built classes as the worker for its instanceof rejection checks.
import { GitHubRequestError } from '../../packages/github/dist/index.js';
import {
  type ExecutorExecutionState,
  ExecutorStartError,
} from '../../packages/runner-manager/dist/index.js';
import { testExecutionRouter } from '../fixtures/execution-router';
import { withResponderModel } from '../fixtures/feishu-responder';

const environment = getTestEnvironment();
const prisma = createPrismaClient(environment.databaseUrl);
const redis = createRedisConnection(environment.redisUrl);
const prefix = `local-actions-${crypto.randomUUID()}`;
let sequence = 0;
let runId = BigInt(Date.now()) * 1000n + BigInt(randomInt(1, 900));
type Profile = 'smoke' | 'feishu';
const cleanups: (() => Promise<void>)[] = [];

function scopedClient(client: PrismaClient, workspaceId: string): PrismaClient {
  return client.$extends({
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

async function fixture(profile: Profile) {
  const workspaceId = `${prefix}-${++sequence}`;

  const scope = {
    workspaceId,
    appId: `${workspaceId}-app`,
    tenantKey: `${workspaceId}-tenant`,
  };
  const memberId = `${workspaceId}-member`;
  const senderOpenId = `${workspaceId}-sender`;
  const workerId = `${workspaceId}-worker`;
  const chatId = 'oc_Synthetic';
  const root = `${workspaceId}-conversation`;
  const conversation = `feishu:${scope.appId}:${scope.tenantKey}:${chatId}:${root}`;
  const client = scopedClient(prisma, workspaceId);
  const t0 = new Date();
  let current = t0;
  let starts = 0;
  const startedAt = new Map<string, number>();
  let statusCalls = 0;
  let mode: 'ok' | 'lost' | 'denied' = 'ok';
  let state: ExecutorExecutionState = 'unknown';
  const bootstrap = new Map<string, string>();
  const owners = new Set([workerId]);
  const conversations = new Set<string>([conversation]);
  await prisma.workspace.create({ data: { id: workspaceId } });
  await prisma.workspaceRepository.create({
    data: {
      workspaceId,
      providerRepositoryId: codexSmokeRepositoryId,
      enabled: true,
    },
  });
  await prisma.workspaceMember.create({
    data: { id: memberId, workspaceId, larkOpenId: senderOpenId, active: true },
  });
  cleanups.push(async () => {
    for (const key of conversations) {
      for (const owner of owners)
        await releaseConversationClaim(redis, key, owner);
    }
    await prisma.auditEvent.deleteMany({ where: { workspaceId } });
    await prisma.job.deleteMany({ where: { invocation: { workspaceId } } });
    await prisma.invocation.deleteMany({ where: { workspaceId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  });
  const executor = {
    isConfiguredForRepository: (id: string) => id === codexSmokeRepositoryId,
    async start(input: { executionId: string; bootstrapCapability?: string }) {
      starts++;
      owners.add(input.executionId);
      if (!startedAt.has(input.executionId))
        startedAt.set(input.executionId, performance.now());
      if (input.bootstrapCapability)
        bootstrap.set(input.executionId, input.bootstrapCapability);
      if (mode === 'lost') throw new Error('Synthetic dispatch response lost');
      if (mode === 'denied')
        throw new ExecutorStartError(
          false,
          new GitHubRequestError('dispatch', 403, 'Forbidden'),
        );
      return { executionRef: `fixture:${input.executionId}` };
    },
    async getStatus(input: { externalRunId?: bigint }) {
      statusCalls++;
      return {
        executionRef: 'fixture',
        externalRunId: input.externalRunId,
        state,
      };
    },
  };
  const dependencies: ExecuteQueuedGitHubActionsJobDependencies = {
    prisma: client,
    redis,
    now: () => current,
    router: testExecutionRouter({
      [profile === 'smoke' ? 'codex.smoke.v1' : 'codex.feishu-qa.v1']: executor,
    }),
    feishuCodexEnabled: true,
    smokeWorkspaceId: workspaceId,
    larkTrust: { ...scope, allowedGroupChatIds: [chatId] },
  };

  const reactions: string[] = [];
  async function receive(
    reference: string,
    enabled: boolean,
    rootMessageId = root,
  ) {
    const thread = `feishu:${scope.appId}:${scope.tenantKey}:${chatId}:${rootMessageId}`;
    conversations.add(thread);
    const sourceEventId = `${scope.appId}:${scope.tenantKey}:${workspaceId}-${reference}`;
    return createOrGetLarkMessage(client, {
      authorized: {
        source: 'feishu',
        workspaceId,
        actorId: memberId,
        memberRole: 'MEMBER',
        conversationKey: thread,
        anchor: 'message',
        instruction: `Synthetic question ${reference}`,
        sourceEventId,
        receivedAt: t0.toISOString(),
      },
      anchor: {
        appId: scope.appId,
        tenantKey: scope.tenantKey,
        chatId,
        messageId: `${workspaceId}-${reference}`,
      },
      senderOpenId,
      chatType: 'group',
      chatReply: {
        rootMessageId,
        allowedGroupChatIds: [chatId],
        canAccept: () => true,
      },
      responder: enabled
        ? {
            memberId,
            groupChatId: chatId,
            idempotencyKey: `feishu:message:${sourceEventId}`,
            canAccept: () => true,
          }
        : undefined,
    });
  }
  async function respond() {
    const claimed = await claimNextLarkMessage(client, scope);
    if (!claimed?.responder) return null;
    const outcome = await withResponderModel((model) =>
      processLarkResponder(
        client,
        { ...scope, allowedGroupChatIds: [chatId] },
        model,
        {
          async react(anchor) {
            if (
              anchor.appId !== scope.appId ||
              anchor.tenantKey !== scope.tenantKey ||
              anchor.chatId !== chatId
            )
              throw new Error('Unexpected scope');
            reactions.push(anchor.messageId);
          },
        },
        claimed,
      ),
    );
    if (outcome !== 'codex') throw new Error('Missing responder dispatch');
    return claimed.invocationId;
  }
  async function submit(reference: string, thread = root) {
    if (profile === 'smoke') {
      const result = await enqueueCodexSmoke(client, workspaceId, reference);
      conversations.add(result.job.conversationKey);
      return {
        jobId: result.job.id,
        invocationId: result.invocation.id,
        created: result.created,
      };
    }
    const message = await receive(reference, true, thread);
    if (message.created) expect(await respond()).toBe(message.invocationId);
    const job = () =>
      client.job.findUnique({
        where: { invocationId: message.invocationId },
        select: { id: true },
      });
    if (!message.created) await until(async () => Boolean(await job()));
    const saved = await job();
    if (!saved) throw new Error('Missing question job');
    return {
      jobId: saved.id,
      invocationId: message.invocationId,
      created: message.created,
    };
  }
  async function dispatch(jobId: string) {
    const result = await executeQueuedGitHubActionsJob(
      { jobId, workerId },
      dependencies,
    );
    if (result.executionId) owners.add(result.executionId);
    return result;
  }
  const stored = (id: string) =>
    prisma.execution.findFirstOrThrow({
      where: { id, attempt: { job: { invocation: { workspaceId } } } },
      select: {
        status: true,
        finishedAt: true,
        failureCategory: true,
        retryable: true,
        reason: true,
        answerText: true,
        externalRunId: true,
        externalRunAttempt: true,
        bootstrapExpiresAt: true,
        bootstrapUsedAt: true,
        callbackClaim: { select: { expiresAt: true, usedAt: true } },
        attempt: {
          select: {
            status: true,
            job: { select: { status: true, conversationKey: true } },
          },
        },
      },
    });
  async function started(reference = 'synthetic') {
    const job = await submit(reference);
    const result = await dispatch(job.jobId);
    if (!result.executionId || !result.attemptId)
      throw new Error('Missing dispatched execution');
    return {
      ...job,
      executionId: result.executionId,
      attemptId: result.attemptId,
    };
  }
  function identity(externalRunId = ++runId) {
    return {
      externalRunId,
      externalRunAttempt: 1,
      ...(profile === 'smoke'
        ? { smokeWorkspaceId: workspaceId }
        : { feishu: scope }),
    };
  }
  async function claim(id: string, run = identity()) {
    const capability = bootstrap.get(id);
    if (!capability) throw new Error('Missing in-memory bootstrap fixture');
    const accepted = await consumeExecutionBootstrapCapability(
      dependencies.prisma,
      id,
      capability,
      run.externalRunId,
      run.externalRunAttempt,
      current,
      profile === 'smoke'
        ? { smokeWorkspaceId: workspaceId }
        : { feishu: scope },
    );
    return { accepted, run };
  }
  async function callback(
    target: { executionId: string; attemptId: string },
    run: ReturnType<typeof identity>,
    outcome:
      | 'COMPLETED'
      | 'INSTALL_CLI'
      | 'MODEL_SESSION'
      | 'EXECUTE_CLI'
      | 'VALIDATE_ANSWER'
      | 'TIMED_OUT' = 'COMPLETED',
    reference = 'synthetic',
  ) {
    if (profile === 'smoke') {
      if (outcome === 'TIMED_OUT')
        throw new Error('Smoke has no timeout callback');
      return acceptCodexSmokeCallback(
        dependencies.prisma,
        {
          ...target,
          now: current,
          result:
            outcome === 'COMPLETED'
              ? {
                  status: 'COMPLETED',
                  answerText: codexSmokeExpectedAnswer(reference),
                }
              : { status: 'FAILED', failureStage: outcome },
        },
        { ...run, smokeWorkspaceId: workspaceId },
      );
    }
    return acceptCodexFeishuCallback(
      dependencies.prisma,
      {
        ...target,
        now: current,
        result:
          outcome === 'COMPLETED'
            ? { status: 'COMPLETED', answerText: 'Synthetic answer' }
            : outcome === 'TIMED_OUT'
              ? { status: 'TIMED_OUT' }
              : { status: 'FAILED', failureStage: outcome },
      },
      { ...run, feishu: scope },
    );
  }
  async function terminal(
    target: { jobId: string; executionId: string },
    status: string,
    attempt = status,
  ) {
    const row = await stored(target.executionId);
    expect(row.status).toBe(status);
    expect(row.attempt.status).toBe(attempt);
    expect(row.attempt.job.status).toBe(attempt);
    expect(row.retryable).toBe(false);
    expect(row.callbackClaim?.usedAt).toBeInstanceOf(Date);
    expect(row.finishedAt !== null).toBe(true);
    expect(
      await prisma.jobAttempt.count({ where: { jobId: target.jobId } }),
    ).toBe(1);
    expect(
      await prisma.outboxEvent.count({
        where: { jobId: target.jobId, kind: 'EXECUTION_CONVERSATION_RELEASE' },
      }),
    ).toBe(1);
    return row;
  }
  return {
    profile,
    workspaceId,
    conversation,
    scope,
    t0,
    dependencies,
    executor,
    workerId,
    owners,
    submit,
    receive,
    respond,
    reactions,
    dispatch,
    started,
    startedAt,
    stored,
    claim,
    callback,
    terminal,
    identity,
    counts: () => ({ starts, statusCalls }),
    change(patch: {
      current?: Date;
      mode?: typeof mode;
      state?: ExecutorExecutionState;
    }) {
      current = patch.current ?? current;
      mode = patch.mode ?? mode;
      state = patch.state ?? state;
    },
    current: () => current,
    async restart() {
      const replacement = createPrismaClient(environment.databaseUrl);
      const connection = createRedisConnection(environment.redisUrl);
      dependencies.prisma = scopedClient(replacement, workspaceId);
      dependencies.redis = connection;
      cleanups.push(async () => {
        await connection.quit();
        await replacement.$disconnect();
      });
      return { prisma: dependencies.prisma, redis: connection };
    },
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

for (const profile of ['smoke', 'feishu'] as const) {
  test(`D01 E01 ${profile} preserves queued work and dispatches once after Outbox recovery`, async () => {
    const f = await fixture(profile);
    const [first, duplicate] = await Promise.all([
      f.submit('same'),
      f.submit('same'),
    ]);
    expect(first.jobId).toBe(duplicate.jobId);
    expect(first.invocationId === duplicate.invocationId).toBe(true);
    expect([first.created, duplicate.created].filter(Boolean)).toHaveLength(1);
    expect(
      await prisma.invocation.count({ where: { workspaceId: f.workspaceId } }),
    ).toBe(1);
    expect(
      await prisma.job.count({
        where: { invocation: { workspaceId: f.workspaceId } },
      }),
    ).toBe(1);
    expect(
      await prisma.outboxEvent.count({
        where: { jobId: first.jobId, kind: 'JOB_ENQUEUE' },
      }),
    ).toBe(1);
    let accept = false;
    const queued = new Set<string>();
    const queue = {
      async add(
        _name: string,
        _data: { jobId: string },
        options: { jobId: string },
      ) {
        if (!accept) throw new Error('Synthetic queue unavailable');
        queued.add(options.jobId);
      },
    };
    await expect(
      publishPendingOutboxEvents(f.dependencies.prisma, queue, 100, [
        first.jobId,
      ]),
    ).rejects.toThrow();
    expect(
      await prisma.execution.count({
        where: { attempt: { jobId: first.jobId } },
      }),
    ).toBe(0);
    accept = true;
    expect(
      await publishPendingOutboxEvents(f.dependencies.prisma, queue, 100, [
        first.jobId,
      ]),
    ).toBe(1);
    expect(
      await publishPendingOutboxEvents(f.dependencies.prisma, queue, 100, [
        first.jobId,
      ]),
    ).toBe(0);
    expect(queued.size).toBe(1);
    const dispatched = await f.dispatch(first.jobId);
    expect(dispatched.status).toBe('dispatched');
    await f.dispatch(first.jobId);
    expect(f.counts().starts).toBe(1);
    expect(
      await prisma.jobAttempt.count({ where: { jobId: first.jobId } }),
    ).toBe(1);
    expect(
      await prisma.execution.count({
        where: { attempt: { jobId: first.jobId } },
      }),
    ).toBe(1);
  });

  test(`E03–E04 ${profile} retains unknown dispatch and expires only unclaimed executions at B`, async () => {
    const f = await fixture(profile);
    f.change({ mode: 'lost' });
    const target = await f.started();
    const row = await f.stored(target.executionId);
    expect(row.externalRunId).toBeNull();
    expect(row.bootstrapExpiresAt?.getTime()).toBe(f.t0.getTime() + 5 * 60_000);
    expect(row.callbackClaim?.expiresAt.getTime()).toBe(
      f.t0.getTime() + 17 * 60_000,
    );
    const b = row.bootstrapExpiresAt;
    if (!b) throw new Error('Missing bootstrap deadline');
    expect(
      await reconcileExpiredExecutionBootstraps(
        f.dependencies.prisma,
        new Date(b.getTime() - 1),
      ),
    ).toEqual([]);
    expect((await f.stored(target.executionId)).status).toBe('RUNNING');
    expect(
      await reconcileExpiredExecutionBootstraps(f.dependencies.prisma, b),
    ).toEqual([target.executionId]);
    expect(
      await reconcileExpiredExecutionBootstraps(
        f.dependencies.prisma,
        new Date(b.getTime() + 1),
      ),
    ).toEqual([]);
    await f.terminal(target, 'TIMED_OUT', 'FAILED');
    f.change({ current: b });
    expect((await f.claim(target.executionId)).accepted).toBe(false);
    await releaseGitHubActionsExecutionConversation(
      target.executionId,
      f.dependencies,
    );
    const key = (await f.stored(target.executionId)).attempt.job
      .conversationKey;
    const owner = `${f.workspaceId}-next`;
    f.owners.add(owner);
    expect(await tryClaimConversation(redis, key, owner)).toBe(true);
    await f.dispatch(target.jobId);
    expect(f.counts().starts).toBe(1);
  });

  test(`D03 E03–E04 ${profile} claims an uncertain dispatch once just before B`, async () => {
    const f = await fixture(profile);
    f.change({ mode: 'lost' });
    const target = await f.started();
    const b = (await f.stored(target.executionId)).bootstrapExpiresAt;
    if (!b) throw new Error('Missing bootstrap deadline');
    f.change({ current: new Date(b.getTime() - 1) });
    const run = f.identity();
    const results = await Promise.all([
      f.claim(target.executionId, run),
      f.claim(target.executionId, run),
    ]);
    expect(results.filter(({ accepted }) => accepted)).toHaveLength(1);
    const binding = await f.stored(target.executionId);
    expect(binding.bootstrapUsedAt).toEqual(f.current());
    expect(binding.externalRunId === run.externalRunId).toBe(true);
    expect(binding.externalRunAttempt).toBe(1);
    expect(
      await reconcileExpiredExecutionBootstraps(f.dependencies.prisma, b),
    ).toEqual([]);
    expect((await f.callback(target, run)).accepted).toBe(true);
    await f.terminal(target, 'COMPLETED');
    expect(f.counts().starts).toBe(1);
  });

  test(`D07 E08 ${profile} commits one callback, ignores its lost confirmation and survives restart`, async () => {
    const f = await fixture(profile);
    const target = await f.started();
    const { accepted, run } = await f.claim(target.executionId);
    expect(accepted).toBe(true);
    const callbacks = await Promise.all([
      f.callback(target, run),
      f.callback(target, run),
    ]);
    expect(callbacks.filter(({ accepted }) => accepted)).toHaveLength(1);
    const original = await f.terminal(target, 'COMPLETED');
    await f.restart();
    expect((await f.callback(target, run)).accepted).toBe(false);
    await expectControlHandoff(f, target, true);
    const restored = await f.terminal(target, 'COMPLETED');
    expect(
      restored.answerText === original.answerText &&
        Boolean(original.answerText),
    ).toBe(true);
    expect(restored.finishedAt).toEqual(original.finishedAt);
    expect(restored.callbackClaim?.usedAt).toEqual(
      original.callbackClaim?.usedAt,
    );
    await f.dispatch(target.jobId);
    expect(f.counts().starts).toBe(1);
  }, 15_000);

  for (const outcome of [
    'INSTALL_CLI',
    'MODEL_SESSION',
    'EXECUTE_CLI',
    'VALIDATE_ANSWER',
  ] as const) {
    test(`D08 ${profile} keeps ${outcome} as a fixed failure without retry`, async () => {
      const f = await fixture(profile);
      const target = await f.started();
      const { run } = await f.claim(target.executionId);
      expect((await f.callback(target, run, outcome)).accepted).toBe(true);
      const row = await f.terminal(target, 'FAILED');
      const reasons = {
        INSTALL_CLI: 'failed to install the CLI',
        MODEL_SESSION: 'failed to prepare its model session',
        EXECUTE_CLI: 'CLI execution failed',
        VALIDATE_ANSWER: 'CLI did not return',
      };
      expect(row.reason).toContain(reasons[outcome]);
      expect(row.answerText).toBeNull();
      await expectControlHandoff(f, target);
      await f.dispatch(target.jobId);
      expect(f.counts().starts).toBe(1);
    }, 12_000);
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function until(condition: () => Promise<boolean>, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() >= deadline)
      throw new Error('Synthetic observation timed out');
    await Bun.sleep(10);
  }
}

type StartedQuestion = Awaited<ReturnType<Fixture['started']>>;

function releaseEvent(f: Fixture, jobId: string) {
  return f.dependencies.prisma.outboxEvent.findFirstOrThrow({
    where: {
      jobId,
      job: { invocation: { workspaceId: f.workspaceId } },
      kind: 'EXECUTION_CONVERSATION_RELEASE',
    },
    select: { id: true, publishedAt: true },
  });
}

// All queues are unique to one fixture. Only remove its own jobs after stopping
// the consumers. Never drain a shared queue or shorten the conversation lease.
function controlQueue(f: Fixture) {
  const { prisma, redis } = f.dependencies;
  const queueName = `${f.workspaceId}-control`;
  const queue = createExecutionControlQueue(queueName, redis);
  let runtime:
    | ReturnType<typeof startExecutionControlWorkerRuntime>
    | undefined;
  async function stop() {
    await runtime?.close();
    runtime = undefined;
  }
  cleanups.push(async () => {
    try {
      await stop();
      for (const job of await queue.getJobs()) await job.remove();
    } finally {
      await queue.close();
    }
  });

  function start(releaseConnection = redis) {
    if (runtime) throw new Error('Control worker already active');
    runtime = startExecutionControlWorkerRuntime(
      { queueName, connection: redis },
      {
        prisma,
        redis: releaseConnection,
        router: testExecutionRouter({
          'repository.change-pr.v1': {
            async getStatus() {
              throw new Error('A release cannot look up a Run');
            },
            async cancel() {
              throw new Error('A release cannot cancel a Run');
            },
          },
        }),
      },
    );
  }

  async function delayReleaseOnce(jobId: string) {
    // Disconnect only the private lease client. BullMQ keeps a healthy
    // connection and must delay the release of this specific Execution.
    const offline = createRedisConnection(environment.redisUrl);
    try {
      await offline.ping();
      await offline.quit();
      await until(async () => offline.status === 'end');
      start(offline);
      await until(async () => {
        const event = await releaseEvent(f, jobId);
        if (!event.publishedAt) return false;
        const job = await queue.getJob(`execution-control-${event.id}`);
        return Boolean(job && (await job.isDelayed()));
      });
    } finally {
      offline.disconnect();
      await stop();
    }
  }

  async function consumed(jobId: string, timeout = 4000) {
    const event = await releaseEvent(f, jobId);
    const key = `execution-control-${event.id}`;
    await until(async () => {
      const job = await queue.getJob(key);
      return Boolean(
        job &&
          (await job.isCompleted()) &&
          (await releaseEvent(f, jobId)).publishedAt,
      );
    }, timeout);
    const job = await queue.getJob(key);
    if (!job) throw new Error('Missing completed control job');
    expect(job.name).toBe('execution-control');
    expect(job.data.outboxEventId === event.id).toBe(true);
    expect(job.returnvalue?.status).toBe('completed');
    expect(await queue.getFailedCount()).toBe(0);
    return job;
  }
  async function redeliver(
    jobId: string,
    release: Awaited<ReturnType<typeof consumed>>,
  ) {
    // Only retry a completed control for this fixture, never the business job.
    const previous = release.attemptsStarted;
    await release.retry('completed');
    const repeated = await consumed(jobId);
    expect(repeated.attemptsStarted).toBe(previous + 1);
  }
  return { queue, start, stop, consumed, delayReleaseOnce, redeliver };
}

test('B07 the Feishu-enabled Worker drains a release and exits on one SIGTERM', async () => {
  // A synthetic smoke result exercises the control queue without creating
  // any message that the real Feishu receipt pumps could send.
  const f = await fixture('smoke');
  const target = await f.started();
  const claim = await f.claim(target.executionId);
  expect(claim.accepted).toBe(true);
  expect((await f.callback(target, claim.run)).accepted).toBe(true);
  const before = await f.terminal(target, 'COMPLETED');
  const key = `deepauto:conversation:${before.attempt.job.conversationKey}`;
  expect((await redis.get(key)) === target.executionId).toBe(true);
  const controls = controlQueue(f);
  const execution = createJobQueue(`${f.workspaceId}-execute`, redis);
  cleanups.push(() => execution.close());
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      join(import.meta.dir, 'fixtures/worker-shutdown.ts'),
    ],
    {
      env: {
        NODE_ENV: 'test',
        DEEPAUTO_ENV_FILE: '/dev/null',
        DATABASE_URL: environment.databaseUrl,
        REDIS_URL: environment.redisUrl,
        DEEPAUTO_EXECUTION_QUEUE_NAME: execution.name,
        DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME: controls.queue.name,
        DEEPAUTO_GITHUB_REPOSITORY: 'fixture/repository',
        DEEPAUTO_GITHUB_REPOSITORY_ID: '1',
        GITHUB_APP_ID: '1',
        GITHUB_APP_INSTALLATION_ID: '2',
        GITHUB_BOT_USER_ID: '3',
        GITHUB_APP_PRIVATE_KEY: 'synthetic',
        DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: 'https://gateway.example.test',
        LARK_APP_ID: f.scope.appId,
        LARK_TENANT_KEY: f.scope.tenantKey,
        LARK_WORKSPACE_ID: f.workspaceId,
        LARK_APP_SECRET: 'synthetic',
        LARK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    },
  );
  const output = new Response(child.stdout).text();
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  try {
    const release = await controls.consumed(target.jobId, 8_000);
    expect(release.attemptsStarted).toBe(1);
    expect(await redis.get(key)).toBeNull();
    for (const queue of [execution, controls.queue])
      await until(async () => (await queue.getWorkersCount()) === 1);
    child.kill('SIGTERM');
    await until(async () => exited(), 4_000);
    expect(await child.exited).toBe(0);
    expect(child.signalCode).toBeNull();
    expect((await output).trim() === 'closing\nclosed').toBe(true);
    for (const queue of [execution, controls.queue]) {
      expect(await queue.getWorkersCount()).toBe(0);
      expect(await queue.count()).toBe(0);
      expect(await queue.getActiveCount()).toBe(0);
      expect(await queue.getFailedCount()).toBe(0);
    }
    expect(await controls.queue.getCompletedCount()).toBe(1);
    expect(await execution.getCompletedCount()).toBe(0);
    expect(await redis.get(key)).toBeNull();
    const after = await f.terminal(target, 'COMPLETED');
    expect(after.answerText === before.answerText).toBe(true);
    expect(after.finishedAt).toEqual(before.finishedAt);
    expect(after.callbackClaim?.usedAt).toEqual(before.callbackClaim?.usedAt);
    expect(f.counts().starts).toBe(1);
  } finally {
    // A forced cleanup can only run after an assertion or timeout has failed.
    if (!exited()) child.kill('SIGKILL');
    await child.exited;
  }
}, 18_000);

async function expectControlHandoff(
  f: Fixture,
  target: StartedQuestion,
  interrupt = false,
) {
  const { prisma, redis } = f.dependencies;
  const before = await f.stored(target.executionId);
  const conversation = before.attempt.job.conversationKey;
  const key = `deepauto:conversation:${conversation}`;
  const successor = `${f.workspaceId}-successor`;
  f.owners.add(successor);
  const started = performance.now();
  const remaining = await redis.pttl(key);
  expect(remaining).toBeGreaterThan(0);
  expect((await redis.get(key)) === target.executionId).toBe(true);
  expect(await tryClaimConversation(redis, conversation, successor)).toBe(
    false,
  );
  const event = await releaseEvent(f, target.jobId);
  expect(event.publishedAt).toBeNull();
  const controls = controlQueue(f);

  if (interrupt) {
    // Lose the DB acknowledgement AFTER BullMQ accepts the real job. The
    // identical unpublished event must still occupy just one queue slot.
    const interrupted = prisma.$extends({
      query: {
        outboxEvent: {
          async updateMany() {
            throw new Error('Synthetic lost publication acknowledgement');
          },
        },
      },
    }) as unknown as PrismaClient;
    await expect(
      publishPendingExecutionControlEvents(interrupted, controls.queue),
    ).rejects.toThrow('Synthetic lost publication acknowledgement');
    expect(await controls.queue.getWaitingCount()).toBe(1);
    expect((await releaseEvent(f, target.jobId)).publishedAt).toBeNull();
    expect(
      await publishPendingExecutionControlEvents(prisma, controls.queue),
    ).toBe(1);
    expect(
      await publishPendingExecutionControlEvents(prisma, controls.queue),
    ).toBe(0);
    expect(await controls.queue.getWaitingCount()).toBe(1);

    await controls.delayReleaseOnce(target.jobId);
    expect((await redis.get(key)) === target.executionId).toBe(true);
    expect(await tryClaimConversation(redis, conversation, successor)).toBe(
      false,
    );
  }

  controls.start();
  const release = await controls.consumed(
    target.jobId,
    interrupt ? 8000 : 4000,
  );
  expect(await controls.queue.getCompletedCount()).toBe(1);
  expect(await tryClaimConversation(redis, conversation, successor)).toBe(true);
  expect(performance.now() - started).toBeLessThan(remaining);
  if (interrupt) {
    expect(release.attemptsStarted).toBe(2);
    await controls.redeliver(target.jobId, release);
  }
  expect((await redis.get(key)) === successor).toBe(true);
  const after = await f.terminal(target, before.status, before.attempt.status);
  expect(after.answerText === before.answerText).toBe(true);
  expect(after.reason === before.reason).toBe(true);
  expect(after.failureCategory).toBe(before.failureCategory);
  expect(after.externalRunId === before.externalRunId).toBe(true);
  expect(after.finishedAt).toEqual(before.finishedAt);
  expect(after.callbackClaim?.usedAt).toEqual(before.callbackClaim?.usedAt);
  expect(f.counts().starts).toBe(1);
}

async function expectActiveLease(f: Fixture, target: StartedQuestion) {
  const row = await f.stored(target.executionId);
  expect([row.status, row.attempt.status, row.attempt.job.status]).toEqual([
    'RUNNING',
    'RUNNING',
    'RUNNING',
  ]);
  expect(row.callbackClaim?.usedAt).toBeNull();
  expect(row.finishedAt).toBeNull();
  expect(row.answerText).toBeNull();
  expect(row.failureCategory).toBeNull();
  expect(
    await prisma.outboxEvent.count({
      where: { jobId: target.jobId, kind: 'EXECUTION_CONVERSATION_RELEASE' },
    }),
  ).toBe(0);
  const key = `deepauto:conversation:${row.attempt.job.conversationKey}`;
  expect((await redis.get(key)) === target.executionId).toBe(true);
  expect(await redis.pttl(key)).toBeGreaterThan(0);
}

for (const profile of ['smoke', 'feishu'] as const) {
  for (const [state, status, category] of [
    ['completed', 'FAILED', 'CALLBACK_REJECTED'],
    ['failed', 'FAILED', 'VALIDATION_FAILED'],
    ['cancelled', 'CANCELLED', 'CANCELLED'],
    ['timed_out', 'TIMED_OUT', 'TIMEOUT'],
    ['running', 'RUNNING', null],
    ['unknown', 'RUNNING', null],
  ] as const) {
    test(`E05 ${profile} preserves or releases the original lease after C for ${state}`, async () => {
      const f = await fixture(profile);
      const target = await f.started();
      const { accepted, run } = await f.claim(target.executionId);
      expect(accepted).toBe(true);
      const claim = (await f.stored(target.executionId)).callbackClaim;
      if (!claim) throw new Error('Missing callback deadline');
      f.change({ current: new Date(claim.expiresAt.getTime() + 1), state });
      const queries: boolean[] = [];
      const executor = {
        ...f.executor,
        async getStatus(input: {
          executionId: string;
          externalRunId?: bigint;
        }) {
          queries.push(
            input.executionId === target.executionId &&
              input.externalRunId === run.externalRunId,
          );
          return f.executor.getStatus(input);
        },
      };
      const reconcile = startGitHubActionsExecutionReconciler(
        {
          ...f.dependencies,
          router: testExecutionRouter({
            [profile === 'smoke' ? 'codex.smoke.v1' : 'codex.feishu-qa.v1']: executor,
          }),
        },
        60_000,
      );
      try {
        if (status === 'RUNNING') {
          await until(async () => queries.length === 1);
          await expectActiveLease(f, target);
          f.change({
            current: new Date(
              claim.expiresAt.getTime() +
                codexSmokeReconciliationGraceMilliseconds -
                1,
            ),
          });
          await reconcile.reconcileOnce();
          expect(queries).toEqual([true, true]);
          await expectActiveLease(f, target);
          expect(f.counts()).toEqual({ starts: 1, statusCalls: 2 });
          return;
        }
        await until(
          async () => (await f.stored(target.executionId)).status !== 'RUNNING',
        );
        expect(queries).toEqual([true]);
        const row = await f.terminal(
          target,
          status,
          status === 'TIMED_OUT' ? 'FAILED' : status,
        );
        expect(row.failureCategory).toBe(category);
        expect(row.answerText).toBeNull();
        await expectControlHandoff(f, target);
        expect((await f.callback(target, run)).accepted).toBe(false);
        expect(f.counts()).toEqual({ starts: 1, statusCalls: 1 });
      } finally {
        reconcile.stop();
      }
    }, 12_000);
  }

  test(`E06 ${profile} a hung lookup cannot delay local D settlement or overwrite it later`, async () => {
    const f = await fixture(profile);
    const target = await f.started();
    const { run } = await f.claim(target.executionId);
    const claim = (await f.stored(target.executionId)).callbackClaim;
    if (!claim) throw new Error('Missing callback deadline');
    const cutoff =
      claim.expiresAt.getTime() + codexSmokeReconciliationGraceMilliseconds;
    expect(cutoff - f.t0.getTime()).toBe(22 * 60_000);
    f.change({ current: claim.expiresAt });
    let queries = 0;
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const executor = {
      ...f.executor,
      async getStatus({ externalRunId }: { externalRunId?: bigint }) {
        queries++;
        if (queries === 1) throw new Error('Synthetic lookup failure');
        if (queries === 2)
          return { state: 'running' as const, executionRef: 'fixture', externalRunId };
        if (queries === 3)
          return { state: 'unknown' as const, executionRef: 'fixture', externalRunId };
        await blocked;
        return { state: 'completed' as const, executionRef: 'fixture', externalRunId };
      },
    };
    const reconcile = startGitHubActionsExecutionReconciler(
      {
        ...f.dependencies,
        router: testExecutionRouter({
          [profile === 'smoke' ? 'codex.smoke.v1' : 'codex.feishu-qa.v1']: executor,
        }),
      },
      60_000,
    );
    let pending: Promise<number> | undefined;
    try {
      await until(async () => queries === 1);
      f.change({ current: new Date(cutoff - 1) });
      await reconcile.reconcileOnce();
      await reconcile.reconcileOnce();
      expect(queries).toBe(3);
      pending = reconcile.reconcileOnce();
      await until(async () => queries === 4);
      expect((await f.stored(target.executionId)).status).toBe('RUNNING');
      f.change({ current: new Date(cutoff) });
      expect(await reconcile.reconcileOnce()).toBe(1);
      const row = await f.terminal(target, 'TIMED_OUT', 'FAILED');
      expect(row.failureCategory).toBe('TIMEOUT');
      expect(row.callbackClaim?.usedAt).toEqual(new Date(cutoff));
      resume();
      await pending;
      expect((await f.callback(target, run)).accepted).toBe(false);
      expect((await f.stored(target.executionId)).status).toBe('TIMED_OUT');
      expect(f.counts().starts).toBe(1);
    } finally {
      reconcile.stop();
      resume();
      await pending;
    }
  });
}

test('D08 Feishu accepts the explicit timeout outcome and never retries', async () => {
  const f = await fixture('feishu');
  const target = await f.started();
  const { run } = await f.claim(target.executionId);
  expect((await f.callback(target, run, 'TIMED_OUT')).accepted).toBe(true);
  expect(
    (await f.terminal(target, 'TIMED_OUT', 'FAILED')).failureCategory,
  ).toBe('TIMEOUT');
  await expectControlHandoff(f, target);
  expect(f.counts().starts).toBe(1);
}, 12_000);

test('E03 a known GitHub rejection fails Feishu but smoke still waits for bootstrap expiry', async () => {
  for (const profile of ['smoke', 'feishu'] as const) {
    const f = await fixture(profile);
    f.change({ mode: 'denied' });
    const target = await f.started();
    if (profile === 'feishu') await f.terminal(target, 'FAILED');
    else expect((await f.stored(target.executionId)).status).toBe('RUNNING');
    await f.dispatch(target.jobId);
    expect(f.counts().starts).toBe(1);
  }
});

async function restartableSmoke(
  f: Fixture,
  run: ReturnType<Fixture['identity']>,
) {
  const config = parseGatewayConfiguration({
    DATABASE_URL: environment.databaseUrl,
    GITHUB_WEBHOOK_SECRET: 'w'.repeat(48),
    GITHUB_WORKSPACE_ID: f.workspaceId,
    GITHUB_BOT_MENTION: '@fixture',
    DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: f.workspaceId,
    DEEPAUTO_CODEX_SMOKE_GATEWAY_URL: 'https://gateway.example.test',
    DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL:
      'https://upstream.example.test/responses',
    DEEPAUTO_CODEX_UPSTREAM_API_KEY: 'fixture',
    DEEPAUTO_CODEX_MODEL: 'fixture',
    DEEPAUTO_CODEX_SESSION_TOKEN_SECRET: 's'.repeat(48),
    DEEPAUTO_ACTIONS_INGRESS_PORT: '7682',
  });
  config.appConfiguration.now = f.current;
  const smoke = config.appConfiguration.codexSmoke;
  if (!smoke) throw new Error('Missing synthetic configuration');
  smoke.verifyOidcToken = async (_token, policy) => ({
    repository: policy.repository,
    repository_id: policy.repositoryId,
    workflow_ref: policy.workflowRef,
    ref: policy.ref,
    event_name: policy.eventName,
    run_id: String(run.externalRunId),
    run_attempt: 1,
  });
  smoke.proxy.fetch = async () => {
    throw new Error('No model requests in recovery fixtures');
  };
  const gateway = await startGatewayRuntime(config);
  const worker = startGitHubActionsWorkerRuntime(
    {
      queueName: f.workspaceId,
      connection: f.dependencies.redis,
      workerId: f.workerId,
      retryPublisherIntervalMilliseconds: 60_000,
    },
    { ...f.dependencies },
  );
  return {
    async post(id: string, path: 'codex/session' | 'callback', data?: unknown) {
      const response = await gateway.fetch(
        new Request(
          `http://127.0.0.1/github/actions/executions/${id}/${path}`,
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer synthetic',
              'content-type': 'application/json',
            },
            body: data ? JSON.stringify(data) : undefined,
          },
        ),
      );
      await response.body?.cancel();
      return response.status;
    },
    async close() {
      try {
        await worker.close();
      } finally {
        await gateway.close();
      }
    },
  };
}

for (const scenario of ['unclaimed', 'bound', 'before-deadline'] as const) {
  test(`D04 D07 E07 rebuild Gateway and Worker over the same durable services: ${scenario}`, async () => {
    const f = await fixture('smoke');
    const job = await f.submit('synthetic');
    const queue = createJobQueue(f.workspaceId, redis);
    const queuedIds = [job.jobId];
    cleanups.push(async () => {
      try {
        for (const jobId of queuedIds) {
          const ownJob = await queue.getJob(`${jobId}-0`);
          await ownJob?.remove();
        }
      } finally {
        await queue.close();
      }
    });
    // Use the real publisher's wall clock at restart. The first T0 is injected
    // into the worker after its initial empty bootstrap scan and before dispatch.
    const offset = scenario === 'unclaimed' ? 6 : scenario === 'bound' ? 23 : 1;
    f.change({
      current: new Date(f.t0.getTime() - offset * 60_000),
      mode: 'lost',
    });
    const run = f.identity();
    const first = await restartableSmoke(f, run);
    let executionId: string;
    let attemptId: string;
    let before: Awaited<ReturnType<typeof f.stored>>;
    try {
      await until(async () => f.counts().starts === 1);
      const execution = await prisma.execution.findFirstOrThrow({
        where: {
          attempt: {
            jobId: job.jobId,
            job: { invocation: { workspaceId: f.workspaceId } },
          },
        },
        select: { id: true, attemptId: true },
      });
      executionId = execution.id;
      attemptId = execution.attemptId;
      f.owners.add(executionId);
      expect(await first.post(executionId, 'codex/session')).toBe(404);
      if (scenario !== 'unclaimed') {
        expect((await f.claim(executionId, run)).accepted).toBe(true);
        expect(await first.post(executionId, 'codex/session')).toBe(200);
      }
      before = await f.stored(executionId);
      expect(before.status).toBe('RUNNING');
    } finally {
      await first.close();
    }
    await f.restart();
    f.change({ current: f.t0 });
    const second = await restartableSmoke(f, run);
    try {
      const target = { ...job, executionId, attemptId };
      const data = {
        attemptId,
        result: {
          status: 'COMPLETED',
          answerText: codexSmokeExpectedAnswer('synthetic'),
        },
      };
      if (scenario === 'before-deadline') {
        expect(await second.post(executionId, 'codex/session')).toBe(200);
        expect(
          await second.post(executionId, 'callback', {
            ...data,
            attemptId: 'other',
          }),
        ).toBe(409);
        const statuses = await Promise.all([
          second.post(executionId, 'callback', data),
          second.post(executionId, 'callback', data),
        ]);
        expect(statuses.sort()).toEqual([202, 409]);
        const row = await f.terminal(target, 'COMPLETED');
        expect(row.answerText === data.result.answerText).toBe(true);
      } else {
        await until(
          async () => (await f.stored(executionId)).status === 'TIMED_OUT',
        );
        await f.terminal(target, 'TIMED_OUT', 'FAILED');
      }
      expect(await second.post(executionId, 'callback', data)).toBe(409);
      expect(await second.post(executionId, 'codex/session')).toBe(404);
      const original = await f.stored(executionId);
      expect(original.callbackClaim?.expiresAt).toEqual(
        before.callbackClaim?.expiresAt,
      );
      expect(original.bootstrapExpiresAt).toEqual(before.bootstrapExpiresAt);
      expect(original.externalRunId).toBe(before.externalRunId);
      expect(f.counts().starts).toBe(1);
      // An independent new question can be consumed by the rebuilt Worker.
      f.change({ mode: 'ok' });
      const next = await f.submit('after-restart');
      queuedIds.push(next.jobId);
      await publishPendingOutboxEvents(f.dependencies.prisma, queue, 1, [
        next.jobId,
      ]);
      await until(async () => f.counts().starts === 2);
      const nextExecution = await prisma.execution.findFirstOrThrow({
        where: {
          attempt: {
            jobId: next.jobId,
            job: { invocation: { workspaceId: f.workspaceId } },
          },
        },
        select: { id: true, attemptId: true },
      });
      f.owners.add(nextExecution.id);
      expect(nextExecution.id !== executionId).toBe(true);
      const nextTarget = {
        ...next,
        executionId: nextExecution.id,
        attemptId: nextExecution.attemptId,
      };
      const nextClaim = await f.claim(nextExecution.id);
      expect(nextClaim.accepted).toBe(true);
      expect(
        (
          await f.callback(
            nextTarget,
            nextClaim.run,
            'COMPLETED',
            'after-restart',
          )
        ).accepted,
      ).toBe(true);
      await f.terminal(nextTarget, 'COMPLETED');
      expect(f.counts().starts).toBe(2);
    } finally {
      await second.close();
    }
  }, 12_000);
}

type SubmittedQuestion = Awaited<ReturnType<Fixture['submit']>>;

async function waitForDispatch(f: Fixture, submitted: SubmittedQuestion) {
  // Wait for the actual executor start, not just an Attempt created before
  // the Redis lease transfer. The default Worker publishes once per second.
  const find = () =>
    prisma.execution.findFirst({
      where: {
        attempt: {
          jobId: submitted.jobId,
          job: { invocation: { workspaceId: f.workspaceId } },
        },
      },
      select: { id: true, attemptId: true },
    });
  await until(async () => {
    const execution = await find();
    return Boolean(execution && f.startedAt.has(execution.id));
  }, 8_000);
  const row = await find();
  if (!row) throw new Error('Missing dispatched question');
  return { ...submitted, executionId: row.id, attemptId: row.attemptId };
}

for (const scenario of ['completed', 'timed-out', 'release-retry'] as const) {
  test(`F03 default Workers hand off the same Feishu thread before lease expiry: ${scenario}`, async () => {
    const expired = scenario === 'timed-out';
    const f = await fixture('feishu');
    const queueName = `${f.workspaceId}-execute`;
    const queue = createJobQueue(queueName, redis);
    const controls = controlQueue(f);
    controls.start();
    const firstJob = await f.submit('synthetic');
    // Keep the real default publisher, deferral and reconciliation intervals.
    // Only the timeout case advances the application clock. Redis time is real.
    const worker = startGitHubActionsWorkerRuntime(
      { queueName, connection: redis, workerId: f.workerId },
      { ...f.dependencies, now: expired ? f.current : undefined },
    );
    cleanups.push(async () => {
      try {
        await worker.close();
        for (const job of await queue.getJobs()) await job.remove();
      } finally {
        await queue.close();
      }
    });

    const first = await waitForDispatch(f, firstJob);
    if (!expired) f.change({ current: new Date() });
    const firstClaim = await f.claim(first.executionId);
    expect(firstClaim.accepted).toBe(true);
    const next = await f.submit('next');
    const separate = await waitForDispatch(
      f,
      await f.submit('separate', `${f.workspaceId}-independent`),
    );
    await until(async () => {
      const queued = await queue.getJob(`${next.jobId}-0`);
      return Boolean(queued && (await queued.isDelayed()));
    });
    expect(
      await prisma.jobAttempt.count({ where: { jobId: next.jobId } }),
    ).toBe(0);
    expect((await f.stored(first.executionId)).status).toBe('RUNNING');
    expect(f.counts().starts).toBe(2);
    if (!expired) f.change({ current: new Date() });
    const parallelClaim = await f.claim(separate.executionId);
    expect(parallelClaim.accepted).toBe(true);
    expect((await f.callback(separate, parallelClaim.run)).accepted).toBe(true);
    await f.terminal(separate, 'COMPLETED');
    const parallelRelease = await controls.consumed(separate.jobId);

    if (scenario === 'release-retry') await controls.stop();
    const key = `deepauto:conversation:${f.conversation}`;
    expect((await redis.get(key)) === first.executionId).toBe(true);
    const start = performance.now();
    const remaining = await redis.pttl(key);
    expect(remaining).toBeGreaterThan(0);
    if (expired) {
      const claim = (await f.stored(first.executionId)).callbackClaim;
      if (!claim) throw new Error('Missing callback deadline');
      f.change({
        current: new Date(
          claim.expiresAt.getTime() + codexSmokeReconciliationGraceMilliseconds,
        ),
      });
      await until(
        async () => (await f.stored(first.executionId)).status === 'TIMED_OUT',
        4000,
      );
      await f.terminal(first, 'TIMED_OUT', 'FAILED');
    } else {
      f.change({ current: new Date() });
      expect((await f.callback(first, firstClaim.run)).accepted).toBe(true);
      await f.terminal(first, 'COMPLETED');
    }
    if (scenario === 'release-retry') {
      await controls.delayReleaseOnce(first.jobId);
      expect((await redis.get(key)) === first.executionId).toBe(true);
      expect(
        await prisma.jobAttempt.count({ where: { jobId: next.jobId } }),
      ).toBe(0);
      expect(f.counts().starts).toBe(2);
      controls.start();
    }
    const second = await waitForDispatch(f, next);
    const firstRelease = await controls.consumed(first.jobId);
    const secondStart = f.startedAt.get(second.executionId);
    if (secondStart === undefined)
      throw new Error('Missing successor start time');
    expect(secondStart).toBeGreaterThanOrEqual(start);
    expect(secondStart - start).toBeLessThan(remaining);
    expect((await redis.get(key)) === second.executionId).toBe(true);
    expect(f.counts().starts).toBe(3);
    expect(f.startedAt.size).toBe(3);

    // Replay the old control job, never the business job. The same thread
    // must still be owned by the second execution after the delayed release.
    await controls.redeliver(first.jobId, firstRelease);
    expect((await redis.get(key)) === second.executionId).toBe(true);
    expect((await f.callback(first, firstClaim.run)).accepted).toBe(false);
    if (!expired) f.change({ current: new Date() });
    const secondClaim = await f.claim(second.executionId);
    expect(secondClaim.accepted).toBe(true);
    expect((await f.callback(second, secondClaim.run)).accepted).toBe(true);
    await f.terminal(second, 'COMPLETED');
    const finalRelease = await controls.consumed(second.jobId);
    expect(
      new Set([parallelRelease.id, firstRelease.id, finalRelease.id]).size,
    ).toBe(3);
    expect(await controls.queue.getCompletedCount()).toBe(3);
    expect(await redis.get(key)).toBeNull();
    expect(f.counts().starts).toBe(3);
  }, 30_000);
}

test('D03–D04 a bound execution refuses new Run identities, workspaces and late sessions', async () => {
  const f = await fixture('smoke');
  const target = await f.started();
  const { run } = await f.claim(target.executionId);
  const scope = (identity: typeof run) =>
    getActiveExecutionBootstrap(
      f.dependencies.prisma,
      target.executionId,
      f.current(),
      undefined,
      identity,
    );
  const otherRun = f.identity();
  expect((await f.claim(target.executionId, otherRun)).accepted).toBe(false);
  expect((await f.claim(target.executionId, run)).accepted).toBe(false);
  expect(await scope(otherRun)).toBeNull();
  expect(await scope({ ...run, smokeWorkspaceId: 'other' })).toBeNull();
  expect(await scope({ ...run, externalRunAttempt: 2 })).toBeNull();
  const stored = await f.stored(target.executionId);
  expect(stored.bootstrapUsedAt).toBeInstanceOf(Date);
  expect(stored.externalRunId).toBe(run.externalRunId);
  f.change({ current: new Date(f.t0.getTime() + 17 * 60_000) });
  expect(await scope(run)).toBeNull();
  expect((await f.callback(target, run)).accepted).toBe(false);
  expect((await f.stored(target.executionId)).callbackClaim?.usedAt).toBeNull();
});

for (const initialPilot of [true, false]) {
  test(`F02 one message keeps its first route across a pilot toggle from ${initialPilot}`, async () => {
    const f = await fixture('feishu');
    const { workspaceId } = f;
    const first = await f.receive('message', initialPilot);
    const repeated = await f.receive('message', !initialPilot);
    expect(first.created).toBe(true);
    expect(repeated.created).toBe(false);
    expect(first.kind).toBe('CHAT');
    expect(first.jobId).toBeUndefined();
    expect(repeated.kind).toBe(first.kind);
    expect(
      repeated.jobId === first.jobId &&
        repeated.invocationId === first.invocationId,
    ).toBe(true);
    expect(await f.respond()).toBe(initialPilot ? first.invocationId : null);
    const final = await f.receive('message', !initialPilot);
    expect(final.created).toBe(false);
    expect(final.invocationId).toBe(first.invocationId);
    expect(final.kind).toBe(initialPilot ? 'CODEX_FEISHU_QA' : 'CHAT');
    expect(Boolean(final.jobId)).toBe(initialPilot);
    expect(await prisma.invocation.count({ where: { workspaceId } })).toBe(1);
    expect(
      await prisma.job.count({ where: { invocation: { workspaceId } } }),
    ).toBe(initialPilot ? 1 : 0);
    expect(
      await prisma.outboxEvent.count({
        where: { job: { invocation: { workspaceId } }, kind: 'JOB_ENQUEUE' },
      }),
    ).toBe(initialPilot ? 1 : 0);
  });
}

function receiptPump(f: Fixture, unknown?: 'card' | 'reply') {
  const counts = { reactions: 0, cards: 0, updates: 0, replies: 0 };
  const targets: boolean[] = [];
  const answerMatches: boolean[] = [];
  const anchorMatches = (anchor: {
    messageId: string;
    chatId: string;
    tenantKey: string;
    appId: string;
  }) =>
    anchor.messageId === `${f.workspaceId}-synthetic` &&
    anchor.chatId === 'oc_Synthetic' &&
    anchor.tenantKey === f.scope.tenantKey &&
    anchor.appId === f.scope.appId;
  const poll = () =>
    startLarkChatRuntime(
      f.dependencies.prisma,
      {
        ...f.scope,
        appSecret: 'fixture',
        allowedGroupChatIds: ['oc_Synthetic'],
        repository: 'liaowenjie15/DeepAuto-Agent',
        codexReceipts: {},
        cipher: createLarkTokenCipher(Buffer.alloc(32, 5).toString('base64')),
      },
      {
        async react(anchor) {
          counts.reactions++;
          targets.push(anchorMatches(anchor));
        },
        async replyStatusCard(anchor) {
          counts.cards++;
          targets.push(anchorMatches(anchor));
          if (unknown === 'card')
            throw new Error('Synthetic acknowledgement lost');
          return 'fixture-card';
        },
        async updateStatusCard(anchor) {
          counts.updates++;
          targets.push(
            anchor.messageId === 'fixture-card' &&
              anchor.chatId === 'oc_Synthetic',
          );
        },
        async reply(anchor, text) {
          counts.replies++;
          targets.push(anchorMatches(anchor));
          answerMatches.push(text === 'Synthetic answer');
          if (unknown === 'reply')
            throw new Error('Synthetic acknowledgement lost');
          return 'fixture-reply';
        },
        async start() {
          throw new Error('No external ingress');
        },
        async replyCard() {
          throw new Error('Unexpected card');
        },
        close() {},
      },
    ).close();
  return { counts, targets, answerMatches, poll };
}

for (const mode of ['fast', 'slow', 'card', 'reply'] as const) {
  test(`F04 F05 Feishu delivery remains scoped and single after restart: ${mode}`, async () => {
    const f = await fixture('feishu');
    const pump = receiptPump(
      f,
      mode === 'card' || mode === 'reply' ? mode : undefined,
    );
    const target = await f.started();
    if (mode === 'slow') await pump.poll();
    const { run } = await f.claim(target.executionId);
    if (mode === 'slow') await pump.poll();
    expect((await f.callback(target, run)).accepted).toBe(true);
    const delivery = () =>
      prisma.larkMessage.findFirstOrThrow({
        where: {
          invocationId: target.invocationId,
          invocation: { workspaceId: f.workspaceId },
        },
        select: {
          acknowledgement: true,
          codexCardDelivery: true,
          codexCardStage: true,
          finalReply: true,
          finalReplyMessageId: true,
        },
      });
    expect((await delivery()).finalReply).toBe('PENDING');
    await pump.poll();
    await f.restart();
    await pump.poll();
    await pump.poll();
    const saved = await delivery();
    expect(saved.acknowledgement).toBe('SENT');
    expect(saved.codexCardDelivery).toBe(mode === 'card' ? 'UNKNOWN' : 'SENT');
    if (mode !== 'card') expect(saved.codexCardStage).toBe('COMPLETED');
    expect(saved.finalReply).toBe(mode === 'reply' ? 'UNKNOWN' : 'SENT');
    expect(Boolean(saved.finalReplyMessageId)).toBe(mode !== 'reply');
    expect(pump.targets.every(Boolean)).toBe(true);
    expect(pump.answerMatches).toEqual([true]);
    expect(f.reactions).toEqual([`${f.workspaceId}-synthetic`]);
    expect(pump.counts).toEqual({
      reactions: 0,
      cards: 1,
      updates: mode === 'slow' ? 2 : mode === 'card' ? 0 : 1,
      replies: 1,
    });
    expect(f.counts().starts).toBe(1);
  });
}

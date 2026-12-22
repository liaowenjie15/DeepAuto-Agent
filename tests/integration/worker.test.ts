import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  executeQueuedGitHubActionsJob,
  executeQueuedJob,
  releaseGitHubActionsExecutionConversation,
} from '../../apps/worker/src';
import { startGitHubActionsExecutionReconciler } from '../../apps/worker/src/github-actions-execution-reconciler';
import {
  codexSmokeCapabilityId,
  codexSmokeReconciliationGraceMilliseconds,
  codexSmokeRepositoryId,
  createExecutionCapabilitySnapshot,
  resolveExecutionCapability,
} from '../../packages/contracts/src';
import {
  AttemptStatus,
  beginJobAttempt,
  consumeExecutionBootstrapCapability,
  createExecutionBootstrapCapability,
  createOrGetInvocationJob,
  createPrismaClient,
  createRedisConnection,
  enqueueCodexSmoke,
  getTestEnvironment,
  JobStatus,
  releaseConversationClaim,
  startExecution,
  tryClaimConversation,
} from '../../packages/db/src';
import {
  type CliHarnessRequest,
  ExecutorStartError,
} from '../../packages/runner-manager/src';

import { testExecutionRouter } from '../fixtures/execution-router';

const environment = getTestEnvironment();
const prisma = createPrismaClient(environment.databaseUrl);
const redis = createRedisConnection(environment.redisUrl);
const testPrefix = `worker-integration-${crypto.randomUUID()}`;
const workspaceId = `${testPrefix}-workspace`;
const repositoryId = 'repository-1';
const codeScope = {
  configuredRepository: 'example/synthetic',
  codePermissionReader: { read: async () => 'write' as const },
};

function input(
  overrides: Partial<Parameters<typeof createOrGetInvocationJob>[1]> = {},
) {
  return {
    source: 'github' as const,
    workspaceId,
    actorId: `${testPrefix}-member`,
    githubCommentAuthorId: '42',
    conversationKey: `${testPrefix}-conversation`,
    anchor: 'comment' as const,
    instruction: 'Run the controlled CLI task',
    sourceEventId: `${testPrefix}-event-1`,
    receivedAt: new Date('2026-10-20T00:00:00.000Z'),
    idempotencyKey: `${testPrefix}-job-1`,
    repositoryId,
    ...overrides,
  };
}

function workerInput(jobId: string) {
  return {
    jobId,
    workerId: `${testPrefix}-worker`,
    workspaceDir: process.cwd(),
    command: ['controlled-cli'],
    timeoutMilliseconds: 1_000,
    requiredArtifacts: ['test_result'] as const,
  };
}

function completedHarnessResult(request: CliHarnessRequest) {
  return {
    status: 'completed' as const,
    events: [
      { type: 'started' as const, attemptId: request.attemptId },
      {
        type: 'artifact' as const,
        attemptId: request.attemptId,
        name: 'test_result' as const,
        value: 'controlled checks passed',
      },
      { type: 'completed' as const, attemptId: request.attemptId },
    ],
    artifacts: { test_result: 'controlled checks passed' },
  };
}

beforeEach(async () => {
  await prisma.job.deleteMany({
    where: { invocation: { workspaceId } },
  });
  await prisma.invocation.deleteMany({
    where: { workspaceId },
  });
  await prisma.workspace.upsert({
    where: { id: workspaceId },
    create: { id: workspaceId },
    update: {},
  });
  await prisma.workspaceMember.upsert({
    where: { id: input().actorId },
    create: { id: input().actorId, workspaceId, githubUserId: '42', githubLogin: 'synthetic' },
    update: { active: true },
  });
  await prisma.workspaceRepository.upsert({
    where: {
      workspaceId_providerRepositoryId: { workspaceId, providerRepositoryId: repositoryId },
    },
    create: { workspaceId, providerRepositoryId: repositoryId, enabled: true },
    update: { enabled: true },
  });
  await redis.del(`deepauto:conversation:${testPrefix}-conversation`);
});

afterAll(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

describe('worker execution integration', () => {
  test('settles a claimed Codex smoke job when its callback is lost and GitHub status stays unavailable', async () => {
    await prisma.workspaceRepository.upsert({
      where: {
        workspaceId_providerRepositoryId: {
          workspaceId,
          providerRepositoryId: codexSmokeRepositoryId,
        },
      },
      create: { workspaceId, providerRepositoryId: codexSmokeRepositoryId },
      update: { enabled: true },
    });
    const { job } = await enqueueCodexSmoke(prisma, workspaceId, 'lost-callback');
    const attempt = await beginJobAttempt(prisma, job.id);
    if (!attempt) throw new Error('Expected a running attempt');
    const startedAt = new Date();
    const callbackExpiresAt = new Date(startedAt.getTime() + 60_000);
    const bootstrap = createExecutionBootstrapCapability();
    const execution = await startExecution(
      prisma,
      {
        attemptId: attempt.id,
        callbackExpiresAt,
        bootstrapCapabilityHash: bootstrap.hash,
        bootstrapExpiresAt: callbackExpiresAt,
        capabilitySnapshot: createExecutionCapabilitySnapshot(
          resolveExecutionCapability(codexSmokeCapabilityId),
        ),
      },
      startedAt,
    );
    expect(
      await consumeExecutionBootstrapCapability(
        prisma,
        execution.id,
        bootstrap.value,
        BigInt(startedAt.getTime()),
        1,
        startedAt,
        { smokeWorkspaceId: workspaceId },
      ),
    ).toBe(true);
    expect(
      await tryClaimConversation(redis, job.conversationKey, execution.id),
    ).toBe(true);

    let current = callbackExpiresAt;
    let queryCount = 0;
    let queried!: () => void;
    let stalled!: () => void;
    let releaseLookup!: () => void;
    const statusQueried = new Promise<void>((resolve) => {
      queried = resolve;
    });
    const lookupStalled = new Promise<void>((resolve) => {
      stalled = resolve;
    });
    const unblockLookup = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const unavailable = async (request: { executionId: string }) => {
      if (request.executionId === execution.id) {
        queryCount += 1;
        queried();
        if (queryCount === 3) {
          stalled();
          await unblockLookup;
        }
      }
      throw new Error('Simulated GitHub status failure');
    };
    const reconciler = startGitHubActionsExecutionReconciler(
      {
        prisma,
        redis,
        now: () => current,
        router: testExecutionRouter({
          'repository.change-pr.v1': { getStatus: unavailable },
          'codex.smoke.v1': {
            getStatus: unavailable,
            start: async () => {
              throw new Error('Unexpected redispatch');
            },
            isConfiguredForRepository: () => true,
          },
        }),
      },
      60_000,
    );
    let pendingReconciliation: Promise<number> | undefined;
    try {
      await statusQueried;
      expect(
        await prisma.execution.findUniqueOrThrow({
          where: { id: execution.id },
          select: { status: true },
        }),
      ).toEqual({ status: 'RUNNING' });
      const cutoff =
        callbackExpiresAt.getTime() + codexSmokeReconciliationGraceMilliseconds;
      current = new Date(cutoff - 1);
      await reconciler.reconcileOnce();
      expect(queryCount).toBe(2);
      pendingReconciliation = reconciler.reconcileOnce();
      await lookupStalled;
      current = new Date(cutoff);
      await reconciler.reconcileOnce();
      expect(
        await prisma.execution.findUniqueOrThrow({
          where: { id: execution.id },
          include: { callbackClaim: true, attempt: { include: { job: true } } },
        }),
      ).toMatchObject({
        status: 'TIMED_OUT',
        failureCategory: 'TIMEOUT',
        retryable: false,
        reason:
          'Codex smoke timed out locally without a callback or confirmed terminal GitHub status.',
        finishedAt: current,
        callbackClaim: { usedAt: current },
        attempt: { status: 'FAILED', job: { status: 'FAILED' } },
      });
      const outbox = await prisma.outboxEvent.findMany({
        where: { jobId: job.id },
        orderBy: { kind: 'asc' },
        select: { kind: true },
      });
      expect(outbox).toEqual([
        { kind: 'JOB_ENQUEUE' },
        { kind: 'EXECUTION_CONVERSATION_RELEASE' },
      ]);
      expect(
        await tryClaimConversation(redis, job.conversationKey, testPrefix),
      ).toBe(true);
    } finally {
      reconciler.stop();
      releaseLookup();
      await pendingReconciliation;
      await releaseConversationClaim(redis, job.conversationKey, testPrefix);
      await releaseConversationClaim(redis, job.conversationKey, execution.id);
    }
  });

  test('runs a claimed Job through the Harness and persists its terminal callback', async () => {
    const created = await createOrGetInvocationJob(prisma, input());
    let observedRequest: CliHarnessRequest | undefined;

    const result = await executeQueuedJob(workerInput(created.job.id), {
      prisma,
      redis,
      now: () => new Date('2026-10-20T00:00:00.000Z'),
      runHarness: async (request) => {
        observedRequest = request;
        return completedHarnessResult(request);
      },
    });

    expect(result.status).toBe('completed');
    expect(observedRequest).toMatchObject({ jobId: created.job.id });
    expect(observedRequest?.attemptId).toBe(result.attemptId);
    expect(
      await prisma.job.findUniqueOrThrow({
        where: { id: created.job.id },
        select: { status: true, attempts: { select: { status: true } } },
      }),
    ).toEqual({
      status: JobStatus.COMPLETED,
      attempts: [{ status: AttemptStatus.COMPLETED }],
    });
    expect(
      await prisma.execution.findUniqueOrThrow({
        where: { id: result.executionId },
        select: {
          status: true,
          events: { orderBy: { sequence: 'asc' }, select: { type: true } },
          artifacts: { select: { name: true, value: true } },
        },
      }),
    ).toEqual({
      status: 'COMPLETED',
      events: [
        { type: 'STARTED' },
        { type: 'ARTIFACT' },
        { type: 'COMPLETED' },
      ],
      artifacts: [{ name: 'TEST_RESULT', value: 'controlled checks passed' }],
    });
    expect(
      await tryClaimConversation(
        redis,
        `${testPrefix}-conversation`,
        `${testPrefix}-next-worker`,
      ),
    ).toBe(true);
  });

  test('defers a queued Job while another worker owns its conversation', async () => {
    const created = await createOrGetInvocationJob(prisma, input());
    const occupant = `${testPrefix}-occupant`;
    await tryClaimConversation(redis, `${testPrefix}-conversation`, occupant);

    const result = await executeQueuedJob(workerInput(created.job.id), {
      prisma,
      redis,
    });

    expect(result).toEqual({ status: 'deferred' });
    expect(
      await prisma.job.findUniqueOrThrow({
        where: { id: created.job.id },
        select: { status: true, attempts: { select: { id: true } } },
      }),
    ).toEqual({ status: JobStatus.QUEUED, attempts: [] });
    expect(
      await releaseConversationClaim(
        redis,
        `${testPrefix}-conversation`,
        occupant,
      ),
    ).toBe(true);
  });

  test('processes three Jobs in conversation order after the first Job fails', async () => {
    const first = await createOrGetInvocationJob(prisma, input());
    const second = await createOrGetInvocationJob(
      prisma,
      input({
        sourceEventId: `${testPrefix}-event-2`,
        idempotencyKey: `${testPrefix}-job-2`,
      }),
    );
    const third = await createOrGetInvocationJob(
      prisma,
      input({
        sourceEventId: `${testPrefix}-event-3`,
        idempotencyKey: `${testPrefix}-job-3`,
      }),
    );

    await expect(
      executeQueuedJob(workerInput(third.job.id), { prisma, redis }),
    ).resolves.toEqual({ status: 'deferred' });

    await expect(
      executeQueuedJob(workerInput(first.job.id), {
        prisma,
        redis,
        runHarness: async (request) => ({
          status: 'failed',
          reason: 'controlled first Job failure',
          events: [
            { type: 'started', attemptId: request.attemptId },
            {
              type: 'failed',
              attemptId: request.attemptId,
              reason: 'controlled first Job failure',
            },
          ],
          artifacts: {},
        }),
      }),
    ).resolves.toMatchObject({ status: 'failed' });

    await expect(
      executeQueuedJob(workerInput(third.job.id), { prisma, redis }),
    ).resolves.toEqual({ status: 'deferred' });

    await expect(
      executeQueuedJob(workerInput(second.job.id), {
        prisma,
        redis,
        runHarness: completedHarnessResult,
      }),
    ).resolves.toMatchObject({ status: 'completed' });

    await expect(
      executeQueuedJob(workerInput(third.job.id), {
        prisma,
        redis,
        runHarness: completedHarnessResult,
      }),
    ).resolves.toMatchObject({ status: 'completed' });

    expect(
      await prisma.job.findMany({
        where: { id: { in: [first.job.id, second.job.id, third.job.id] } },
        orderBy: { createdAt: 'asc' },
        select: { status: true },
      }),
    ).toEqual([
      { status: JobStatus.FAILED },
      { status: JobStatus.COMPLETED },
      { status: JobStatus.COMPLETED },
    ]);
  });

  test('dispatches GitHub Actions asynchronously and holds the conversation until callback release', async () => {
    const created = await createOrGetInvocationJob(prisma, input());
    let dispatchedExecutionId: string | undefined;

    const result = await executeQueuedGitHubActionsJob(
      {
        jobId: created.job.id,
        workerId: `${testPrefix}-worker`,
        callbackTtlMilliseconds: 60_000,
      },
      {
        prisma,
        redis,
        now: () => new Date('2026-10-20T00:00:00.000Z'),
        ...codeScope,
        router: testExecutionRouter({
          'repository.change-pr.v1': {
            isConfiguredForRepository: () => true,
            start: async ({ executionId }) => {
              dispatchedExecutionId = executionId;
              return { executionRef: `github-actions:sandbox:${executionId}` };
            },
            getStatus: async ({ executionId }) => ({
              executionRef: `github-actions:sandbox:${executionId}`,
              state: 'queued',
              externalRunId: 123n,
            }),
          },
        }),
      },
    );

    expect(result).toMatchObject({
      status: 'dispatched',
      executionRef: `github-actions:sandbox:${result.executionId}`,
    });
    expect(dispatchedExecutionId).toBe(result.executionId);
    expect(
      await prisma.job.findUniqueOrThrow({
        where: { id: created.job.id },
        select: { status: true, attempts: { select: { status: true } } },
      }),
    ).toEqual({
      status: JobStatus.RUNNING,
      attempts: [{ status: AttemptStatus.RUNNING }],
    });
    expect(
      await tryClaimConversation(
        redis,
        `${testPrefix}-conversation`,
        `${testPrefix}-next-worker`,
      ),
    ).toBe(false);
    expect(
      await releaseGitHubActionsExecutionConversation(
        result.executionId ?? '',
        { prisma, redis },
      ),
    ).toBe(true);
    expect(
      await tryClaimConversation(
        redis,
        `${testPrefix}-conversation`,
        `${testPrefix}-next-worker`,
      ),
    ).toBe(true);
  });

  test('marks an execution failed and releases the conversation when dispatch fails', async () => {
    const created = await createOrGetInvocationJob(prisma, input());

    const result = await executeQueuedGitHubActionsJob(
      {
        jobId: created.job.id,
        workerId: `${testPrefix}-worker`,
      },
      {
        prisma,
        redis,
        ...codeScope,
        router: testExecutionRouter({
          'repository.change-pr.v1': {
            isConfiguredForRepository: () => true,
            start: async () => {
              throw new Error('simulated workflow dispatch failure');
            },
          },
        }),
      },
    );

    expect(result.status).toBe('failed');
    expect(
      await prisma.execution.findUniqueOrThrow({
        where: { id: result.executionId },
        select: { status: true, reason: true },
      }),
    ).toEqual({
      status: 'FAILED',
      reason: 'GitHub Actions rejected the execution dispatch.',
    });
    expect(
      await tryClaimConversation(
        redis,
        `${testPrefix}-conversation`,
        `${testPrefix}-next-worker`,
      ),
    ).toBe(true);
  });

  test('retries a retryable GitHub Actions dispatch failure at most twice', async () => {
    const created = await createOrGetInvocationJob(prisma, input());
    const retryableExecutor = {
      start: async () => {
        throw new ExecutorStartError(true, new Error('GitHub unavailable'));
      },
    };

    const first = await executeQueuedGitHubActionsJob(
      {
        jobId: created.job.id,
        workerId: `${testPrefix}-worker`,
      },
      {
        prisma,
        redis,
        ...codeScope,
        router: testExecutionRouter({
          'repository.change-pr.v1': {
            ...retryableExecutor,
            isConfiguredForRepository: () => true,
          },
        }),
      },
    );
    expect(first.status).toBe('retry_scheduled');
    expect(
      await prisma.job.findUniqueOrThrow({
        where: { id: created.job.id },
        select: { status: true, attempts: { select: { status: true } } },
      }),
    ).toEqual({
      status: JobStatus.QUEUED,
      attempts: [{ status: AttemptStatus.FAILED }],
    });

    const second = await executeQueuedGitHubActionsJob(
      {
        jobId: created.job.id,
        workerId: `${testPrefix}-worker`,
      },
      {
        prisma,
        redis,
        ...codeScope,
        router: testExecutionRouter({
          'repository.change-pr.v1': {
            ...retryableExecutor,
            isConfiguredForRepository: () => true,
          },
        }),
      },
    );
    expect(second.status).toBe('retry_scheduled');

    const third = await executeQueuedGitHubActionsJob(
      {
        jobId: created.job.id,
        workerId: `${testPrefix}-worker`,
      },
      {
        prisma,
        redis,
        ...codeScope,
        router: testExecutionRouter({
          'repository.change-pr.v1': {
            ...retryableExecutor,
            isConfiguredForRepository: () => true,
          },
        }),
      },
    );
    expect(third.status).toBe('failed');
    expect(
      await prisma.job.findUniqueOrThrow({
        where: { id: created.job.id },
        select: { status: true, attempts: { select: { status: true } } },
      }),
    ).toEqual({
      status: JobStatus.FAILED,
      attempts: [
        { status: AttemptStatus.FAILED },
        { status: AttemptStatus.FAILED },
        { status: AttemptStatus.FAILED },
      ],
    });
  });

  test('records a failed execution when the Harness throws before emitting a result', async () => {
    const created = await createOrGetInvocationJob(prisma, input());

    const result = await executeQueuedJob(workerInput(created.job.id), {
      prisma,
      redis,
      runHarness: async () => {
        throw new Error('simulated runner startup failure');
      },
    });

    expect(result.status).toBe('retry_scheduled');
    expect(
      await prisma.execution.findUniqueOrThrow({
        where: { id: result.executionId },
        select: {
          status: true,
          reason: true,
          events: { select: { id: true } },
        },
      }),
    ).toEqual({
      status: 'FAILED',
      reason: 'Execution validation failed.',
      events: [],
    });
    expect(
      await prisma.job.findUniqueOrThrow({
        where: { id: created.job.id },
        select: { status: true, attempts: { select: { status: true } } },
      }),
    ).toEqual({
      status: JobStatus.QUEUED,
      attempts: [{ status: AttemptStatus.FAILED }],
    });
  });
});

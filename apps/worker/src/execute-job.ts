import { randomUUID } from 'node:crypto';
import { resolveQueuedExecution } from '@deepauto/contracts';
import {
  acceptExecutionCallback,
  beginJobAttempt,
  createExecutionBootstrapCapability,
  type ExecutionStatus,
  getQueuedExecutionAuthority,
  getQueuedExecutionJob,
  isJobAtConversationHead,
  type PrismaClient,
  QueuedExecutionConflict,
  type QueuedExecutionJob,
  rejectQueuedJobForPolicy,
  releaseConversationClaim,
  renewConversationClaim,
  startExecution,
  startQueuedJobExecution,
  transferConversationClaim,
  tryClaimConversation,
} from '@deepauto/db';
import {
  type GitHubRepositoryPermissionReader,
  GitHubRequestError,
  hasGitHubCodePermission,
} from '@deepauto/github';
import {
  type CliHarnessRequest,
  type CliHarnessResult,
  ExecutorStartError,
  isRetryableExecutorStartError,
  normalizeCliHarnessResult,
  runCliHarness,
} from '@deepauto/runner-manager';
import type IORedis from 'ioredis';
import type { ExecutionRouter } from './execution-router';
import {
  matchesQueuedIdentity,
  type QueuedExecutionScope,
  queuedScopeFailure,
} from './queued-execution-policy';

const defaultCallbackTtlMilliseconds = 15 * 60 * 1000;
const maximumCallbackTtlMilliseconds = 60 * 60 * 1000;
const bootstrapCapabilityTtlMilliseconds = 5 * 60 * 1000;
const callbackDeliverySlackMilliseconds = 2 * 60 * 1000;
export const remoteExecutionLeaseMilliseconds =
  maximumCallbackTtlMilliseconds + callbackDeliverySlackMilliseconds;

const executionStatusByHarnessStatus = {
  completed: 'COMPLETED',
  failed: 'FAILED',
  cancelled: 'CANCELLED',
  timed_out: 'TIMED_OUT',
} as const satisfies Record<CliHarnessResult['status'], ExecutionStatus>;

export type RunHarness = (
  request: CliHarnessRequest,
) => Promise<CliHarnessResult>;

export type ExecuteQueuedJobInput = Omit<
  CliHarnessRequest,
  'attemptId' | 'jobId'
> & {
  jobId: string;
  workerId: string;
  callbackTtlMilliseconds?: number;
};

export type ExecuteQueuedJobDependencies = {
  prisma: PrismaClient;
  redis: IORedis;
  runHarness?: RunHarness;
  now?: () => Date;
};

export type QueuedJobExecutionResult = {
  status:
    | CliHarnessResult['status']
    | 'dispatched'
    | 'deferred'
    | 'retrying'
    | 'retry_scheduled'
    | 'skipped'
    | 'rejected';
  attemptId?: string;
  executionId?: string;
  executionRef?: string;
};

export type ExecuteQueuedGitHubActionsJobInput = Pick<
  ExecuteQueuedJobInput,
  'jobId' | 'workerId' | 'callbackTtlMilliseconds'
>;

export type ExecuteQueuedGitHubActionsJobDependencies = Omit<
  ExecuteQueuedJobDependencies,
  'runHarness'
> &
  QueuedExecutionScope & {
    router: ExecutionRouter;
    codePermissionReader?: GitHubRepositoryPermissionReader;
  };

export function toExecutionStatus(
  status: CliHarnessResult['status'],
): ExecutionStatus {
  return executionStatusByHarnessStatus[status];
}

function assertCallbackTtl(value: number): void {
  if (
    !Number.isInteger(value) ||
    value <= 0 ||
    value > maximumCallbackTtlMilliseconds
  ) {
    throw new Error('Worker callback TTL must be between 1ms and one hour');
  }
}

async function failExecutionBeforeDispatch(
  prisma: PrismaClient,
  execution: { id: string; callbackClaim: { id: string } | null },
  attemptId: string,
  reason: string,
  now: Date,
): Promise<{ accepted: boolean; retryScheduled?: true }> {
  return acceptExecutionCallback(prisma, {
    attemptId,
    callbackClaimId: execution.callbackClaim?.id ?? '',
    result: {
      status: 'FAILED',
      failureCategory: 'INFRASTRUCTURE_FAILED',
      safeSummary: reason,
      retryable: true,
      artifacts: [],
      finishedAt: now.toISOString(),
    },
    events: [],
    now,
  });
}

async function rejectQueuedGitHubActionsJob(
  job: Pick<QueuedExecutionJob, 'id' | 'currentAttemptNumber'>,
  reason: string,
  dependencies: Pick<ExecuteQueuedGitHubActionsJobDependencies, 'prisma'>,
): Promise<QueuedJobExecutionResult> {
  const rejected = await rejectQueuedJobForPolicy(dependencies.prisma, {
    jobId: job.id,
    expectedAttemptNumber: job.currentAttemptNumber,
    reason,
  });
  return { status: rejected ? 'rejected' : 'skipped' };
}

export async function executeQueuedJob(
  input: ExecuteQueuedJobInput,
  dependencies: ExecuteQueuedJobDependencies,
): Promise<QueuedJobExecutionResult> {
  const callbackTtlMilliseconds =
    input.callbackTtlMilliseconds ?? defaultCallbackTtlMilliseconds;
  assertCallbackTtl(callbackTtlMilliseconds);

  const job = await dependencies.prisma.job.findUnique({
    where: { id: input.jobId },
    select: { conversationKey: true },
  });
  if (!job) return { status: 'skipped' };
  const ownsConversation = await tryClaimConversation(
    dependencies.redis,
    job.conversationKey,
    input.workerId,
  );
  if (!ownsConversation) return { status: 'deferred' };

  try {
    if (
      !(await isJobAtConversationHead(
        dependencies.prisma,
        input.jobId,
        job.conversationKey,
      ))
    ) {
      return { status: 'deferred' };
    }

    const attempt = await beginJobAttempt(dependencies.prisma, input.jobId);
    if (!attempt) return { status: 'skipped' };

    const now = dependencies.now ?? (() => new Date());
    const execution = await startExecution(
      dependencies.prisma,
      {
        attemptId: attempt.id,
        callbackExpiresAt: new Date(now().getTime() + callbackTtlMilliseconds),
      },
      now(),
    );
    const {
      callbackTtlMilliseconds: _,
      jobId,
      workerId,
      ...harnessRequest
    } = input;
    const runHarness = dependencies.runHarness ?? runCliHarness;
    let result: CliHarnessResult;

    try {
      result = await runHarness({
        ...harnessRequest,
        attemptId: attempt.id,
        jobId,
      });
    } catch {
      result = {
        status: 'failed',
        events: [],
        artifacts: {},
        reason: 'CLI harness failed before producing an execution result',
      };
    }

    const callback = await acceptExecutionCallback(dependencies.prisma, {
      attemptId: attempt.id,
      callbackClaimId: execution.callbackClaim?.id ?? '',
      result: normalizeCliHarnessResult(result, { finishedAt: now() }),
      events: result.events,
      now: now(),
    });
    if (!callback.accepted) {
      return {
        status: 'rejected',
        attemptId: attempt.id,
        executionId: execution.id,
      };
    }

    return {
      status: callback.retryScheduled ? 'retry_scheduled' : result.status,
      attemptId: attempt.id,
      executionId: execution.id,
    };
  } finally {
    await releaseConversationClaim(
      dependencies.redis,
      job.conversationKey,
      input.workerId,
    );
  }
}

export async function executeQueuedGitHubActionsJob(
  input: ExecuteQueuedGitHubActionsJobInput,
  dependencies: ExecuteQueuedGitHubActionsJobDependencies,
): Promise<QueuedJobExecutionResult> {
  const callbackTtlMilliseconds =
    input.callbackTtlMilliseconds ?? defaultCallbackTtlMilliseconds;
  assertCallbackTtl(callbackTtlMilliseconds);
  if (typeof input.jobId !== 'string' || !input.jobId)
    return { status: 'skipped' };
  const job = await getQueuedExecutionJob(dependencies.prisma, input.jobId);
  if (!job || job.status !== 'QUEUED' || job.cancelledAt !== null)
    return { status: 'skipped' };
  const reject = (reason: string) =>
    rejectQueuedGitHubActionsJob(job, reason, dependencies);
  const scopeFailure = queuedScopeFailure(job, dependencies);
  if (scopeFailure) return reject(scopeFailure);

  // Concurrent deliveries can share a workerId. Scope the temporary owner to
  // this acquisition so an expired claim cannot release a later delivery.
  const owner = `${input.workerId}:${randomUUID()}`;
  const ownsConversation = await tryClaimConversation(
    dependencies.redis,
    job.conversationKey,
    owner,
    callbackTtlMilliseconds,
  );
  if (!ownsConversation) return { status: 'deferred' };

  let conversationOwner = owner;
  let releaseConversation = true;
  try {
    if (
      !(await isJobAtConversationHead(
        dependencies.prisma,
        input.jobId,
        job.conversationKey,
      ))
    ) {
      return { status: 'deferred' };
    }

    const plan = resolveQueuedExecution(job, job.invocation.source);
    if (!plan.ok) return await reject(plan.reason);
    const { profile, executor } = dependencies.router.forQueuedJob(plan);
    const repositoryId = job.invocation.repositoryId;
    if (!repositoryId || !executor.isConfiguredForRepository(repositoryId))
      return await reject('REPOSITORY_MISMATCH');
    if (!matchesQueuedIdentity(job, profile, dependencies))
      return await reject('INVALID_EXECUTION_IDENTITY');
    const authority = await getQueuedExecutionAuthority(
      dependencies.prisma,
      job,
    );
    if (!authority) return await reject('EXECUTION_AUTHORITY_DENIED');
    if (
      profile.identity === 'code' &&
      !(await hasGitHubCodePermission(dependencies.codePermissionReader, {
        repository: dependencies.configuredRepository,
        repositoryId,
        githubUserId: authority.githubUserId,
        githubLogin: authority.githubLogin,
      }))
    )
      return await reject('REPOSITORY_PERMISSION_DENIED');

    const now = dependencies.now ?? (() => new Date());
    const bootstrapCapability = createExecutionBootstrapCapability();
    const leaseMilliseconds =
      profile.deadline === 'codex-question'
        ? bootstrapCapabilityTtlMilliseconds +
          plan.snapshot.policy.maximumDurationMinutes * 60_000 +
          callbackDeliverySlackMilliseconds
        : remoteExecutionLeaseMilliseconds;
    const current = now();
    const callbackExpiresAt = new Date(current.getTime() + leaseMilliseconds);
    let execution: Awaited<ReturnType<typeof startQueuedJobExecution>>;
    try {
      execution = await startQueuedJobExecution(
        dependencies.prisma,
        input.jobId,
        {
          callbackExpiresAt,
          bootstrapCapabilityHash: bootstrapCapability.hash,
          bootstrapExpiresAt: new Date(
            current.getTime() + bootstrapCapabilityTtlMilliseconds,
          ),
          expectedJob: job,
          authority,
          capabilitySnapshot: plan.snapshot,
        },
        current,
      );
    } catch (error) {
      if (!(error instanceof QueuedExecutionConflict)) throw error;
      return await reject('QUEUED_EXECUTION_BINDING_CHANGED');
    }
    if (!execution) return { status: 'skipped' };
    const attemptId = execution.attemptId;
    const lockTransferred = await transferConversationClaim(
      dependencies.redis,
      job.conversationKey,
      owner,
      execution.id,
      leaseMilliseconds,
    ).catch(() => false);
    if (!lockTransferred) {
      const callback = await failExecutionBeforeDispatch(
        dependencies.prisma,
        execution,
        attemptId,
        'Worker lost the conversation claim before GitHub Actions dispatch',
        now(),
      );
      return {
        status: callback.retryScheduled
          ? 'retry_scheduled'
          : callback.accepted
            ? 'failed'
            : 'rejected',
        attemptId,
        executionId: execution.id,
      };
    }

    conversationOwner = execution.id;
    try {
      const started = await executor.start({
        executionId: execution.id,
        bootstrapCapability: bootstrapCapability.value,
      });
      releaseConversation = false;
      return {
        status: 'dispatched',
        attemptId,
        executionId: execution.id,
        executionRef: started.executionRef,
      };
    } catch (error) {
      const githubRejection =
        error instanceof ExecutorStartError &&
        error.cause instanceof GitHubRequestError &&
        [400, 401, 403, 404, 422].includes(error.cause.status);
      if (
        profile.dispatchFailure === 'await-bootstrap' ||
        (profile.dispatchFailure === 'feishu-rejection' && !githubRejection)
      ) {
        // Dispatch may have succeeded despite a lost response. Retain the
        // execution/lease for bootstrap or expiry; never issue another run.
        releaseConversation = false;
        return {
          status: 'dispatched',
          attemptId,
          executionId: execution.id,
        };
      }
      const retryable =
        profile.dispatchFailure === 'code-policy' &&
        isRetryableExecutorStartError(error);
      const callback = await acceptExecutionCallback(dependencies.prisma, {
        attemptId,
        callbackClaimId: execution.callbackClaim?.id ?? '',
        result: {
          status: 'FAILED',
          failureCategory: retryable
            ? 'INFRASTRUCTURE_FAILED'
            : 'POLICY_REJECTED',
          safeSummary: retryable
            ? 'The execution environment was unavailable and will retry.'
            : 'GitHub Actions rejected the execution dispatch.',
          retryable,
          artifacts: [],
          finishedAt: now().toISOString(),
        },
        events: [],
        now: now(),
      });
      const accepted = callback.accepted;
      const retryScheduled = callback.retryScheduled;
      return {
        status: retryScheduled
          ? 'retry_scheduled'
          : accepted
            ? 'failed'
            : 'rejected',
        attemptId,
        executionId: execution.id,
      };
    }
  } finally {
    if (releaseConversation) {
      await releaseConversationClaim(
        dependencies.redis,
        job.conversationKey,
        conversationOwner,
      );
    }
  }
}

export async function releaseGitHubActionsExecutionConversation(
  executionId: string,
  dependencies: Pick<ExecuteQueuedJobDependencies, 'prisma' | 'redis'>,
): Promise<boolean> {
  const execution = await dependencies.prisma.execution.findUnique({
    where: { id: executionId },
    select: {
      attempt: { select: { job: { select: { conversationKey: true } } } },
    },
  });
  if (!execution) return false;

  return releaseConversationClaim(
    dependencies.redis,
    execution.attempt.job.conversationKey,
    executionId,
  );
}

export async function renewGitHubActionsExecutionConversation(
  conversationKey: string,
  executionId: string,
  dependencies: Pick<ExecuteQueuedGitHubActionsJobDependencies, 'redis'>,
): Promise<boolean> {
  return renewConversationClaim(
    dependencies.redis,
    conversationKey,
    executionId,
    remoteExecutionLeaseMilliseconds,
  );
}

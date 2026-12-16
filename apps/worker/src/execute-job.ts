import {
  allowsExecutionCapabilitySource,
  codexFeishuOfficeCapabilityId,
  codexSmokeCapabilityId,
  codexSmokeReferenceFromSourceEvent,
  createExecutionCapabilitySnapshot,
  executionCapabilitySnapshotSchema,
  isCurrentRepositoryAnalysisBudget,
  isFeishuCodexCapability,
  resolveExecutionCapability,
} from '@deepauto/contracts';
import {
  acceptExecutionCallback,
  beginJobAttempt,
  createExecutionBootstrapCapability,
  type ExecutionStatus,
  isJobAtConversationHead,
  type PrismaClient,
  rejectQueuedJobForPolicy,
  releaseConversationClaim,
  renewConversationClaim,
  startExecution,
  startQueuedJobExecution,
  transferConversationClaim,
  tryClaimConversation,
} from '@deepauto/db';
import { GitHubRequestError } from '@deepauto/github';
import {
  type CliHarnessRequest,
  type CliHarnessResult,
  ExecutorStartError,
  type GitHubActionsExecutor,
  isRetryableExecutorStartError,
  normalizeCliHarnessResult,
  runCliHarness,
} from '@deepauto/runner-manager';
import type IORedis from 'ioredis';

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
> & {
  githubActionsExecutor: Pick<
    GitHubActionsExecutor,
    'start' | 'getStatus' | 'isConfiguredForRepository'
  >;
  analysisEnabled?: boolean;
  analysisExecutor?: Pick<
    GitHubActionsExecutor,
    'start' | 'getStatus' | 'isConfiguredForRepository'
  >;
  larkTrust?: {
    appId: string;
    tenantKey: string;
    workspaceId: string;
    allowedGroupChatIds?: readonly string[];
  };
  smokeWorkspaceId?: string;
  smokeExecutor?: Pick<
    GitHubActionsExecutor,
    'start' | 'getStatus' | 'isConfiguredForRepository'
  >;
  feishuCodexExecutor?: Pick<
    GitHubActionsExecutor,
    'start' | 'getStatus' | 'isConfiguredForRepository'
  >;
  feishuOfficeExecutor?: ExecuteQueuedGitHubActionsJobDependencies['feishuCodexExecutor'];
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
  jobId: string,
  reason: string,
  dependencies: Pick<ExecuteQueuedGitHubActionsJobDependencies, 'prisma'>,
): Promise<QueuedJobExecutionResult> {
  await rejectQueuedJobForPolicy(dependencies.prisma, { jobId, reason });
  return { status: 'rejected' };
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
  const job = await dependencies.prisma.job.findUnique({
    where: { id: input.jobId },
    select: {
      conversationKey: true,
      capabilityId: true,
      capabilityPolicyHash: true,
      capabilityPolicy: true,
      repositoryAnalysis: true,
      invocation: {
        select: {
          source: true,
          actorId: true,
          repositoryId: true,
          workspaceId: true,
          sourceEventId: true,
          larkMessage: {
            select: {
              appId: true,
              tenantKey: true,
              senderOpenId: true,
              kind: true,
              chatId: true,
              chatType: true,
            },
          },
        },
      },
    },
  });
  if (!job) return { status: 'skipped' };
  const isAnalysis = job.capabilityId === 'repository.analyze.v1';
  const isSmoke = job.capabilityId === codexSmokeCapabilityId;
  const isFeishuCodex = isFeishuCodexCapability(job.capabilityId);
  const isOffice = job.capabilityId === codexFeishuOfficeCapabilityId;
  const selectedExecutor = isSmoke
    ? dependencies.smokeExecutor
    : isFeishuCodex
      ? isOffice
        ? dependencies.feishuOfficeExecutor
        : dependencies.feishuCodexExecutor
      : isAnalysis
        ? dependencies.analysisExecutor
        : job.capabilityId === 'repository.change-pr.v1'
          ? dependencies.githubActionsExecutor
          : undefined;
  if (
    !selectedExecutor ||
    (isAnalysis && !dependencies.analysisEnabled) ||
    (isSmoke &&
      (job.invocation.workspaceId !== dependencies.smokeWorkspaceId ||
        !codexSmokeReferenceFromSourceEvent(
          job.invocation.workspaceId,
          job.invocation.sourceEventId,
        )))
  ) {
    return rejectQueuedGitHubActionsJob(
      input.jobId,
      isAnalysis
        ? 'Repository analysis is disabled.'
        : 'The execution capability is unavailable for this job.',
      dependencies,
    );
  }

  const ownsConversation = await tryClaimConversation(
    dependencies.redis,
    job.conversationKey,
    input.workerId,
    callbackTtlMilliseconds,
  );
  if (!ownsConversation) return { status: 'deferred' };

  let conversationOwner = input.workerId;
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

    const repositoryId = job.invocation.repositoryId;
    if (
      !repositoryId ||
      !selectedExecutor.isConfiguredForRepository(repositoryId)
    ) {
      return rejectQueuedGitHubActionsJob(
        input.jobId,
        'The invocation repository is not configured for GitHub Actions execution.',
        dependencies,
      );
    }

    const workspaceRepository =
      await dependencies.prisma.workspaceRepository.findFirst({
        where: {
          workspaceId: job.invocation.workspaceId,
          providerRepositoryId: repositoryId,
          enabled: true,
        },
        select: { id: true },
      });
    if (!workspaceRepository) {
      return rejectQueuedGitHubActionsJob(
        input.jobId,
        'The invocation repository is not authorized for execution.',
        dependencies,
      );
    }

    const parsedCapabilitySnapshot =
      executionCapabilitySnapshotSchema.safeParse({
        id: job.capabilityId,
        policyHash: job.capabilityPolicyHash,
        policy: job.capabilityPolicy,
      });
    if (!parsedCapabilitySnapshot.success) {
      return rejectQueuedGitHubActionsJob(
        input.jobId,
        'The execution capability policy snapshot is invalid.',
        dependencies,
      );
    }
    if (
      isFeishuCodex &&
      parsedCapabilitySnapshot.data.policyHash !==
        createExecutionCapabilitySnapshot(
          resolveExecutionCapability(job.capabilityId ?? undefined),
        ).policyHash
    ) {
      return rejectQueuedGitHubActionsJob(
        input.jobId,
        'The Feishu Codex capability policy is unavailable.',
        dependencies,
      );
    }
    if (
      !allowsExecutionCapabilitySource(
        parsedCapabilitySnapshot.data.policy,
        job.invocation.source.toLowerCase(),
      )
    ) {
      return rejectQueuedGitHubActionsJob(
        input.jobId,
        'The execution capability does not allow this source.',
        dependencies,
      );
    }
    if (job.invocation.source === 'FEISHU') {
      const trust = dependencies.larkTrust;
      const anchor = job.invocation.larkMessage;
      if (
        !trust ||
        !anchor ||
        trust.workspaceId !== job.invocation.workspaceId ||
        trust.appId !== anchor.appId ||
        trust.tenantKey !== anchor.tenantKey ||
        (anchor.kind === 'CODEX_FEISHU_QA') !== (isFeishuCodex && !isOffice) ||
        (anchor.kind === 'CODEX_FEISHU_OFFICE') !== isOffice ||
        (isFeishuCodex &&
          anchor.chatType === 'GROUP' &&
          !trust.allowedGroupChatIds?.includes(anchor.chatId))
      ) {
        return rejectQueuedGitHubActionsJob(
          input.jobId,
          'The Feishu invocation identity is unavailable.',
          dependencies,
        );
      }
      const member = await dependencies.prisma.workspaceMember.findFirst({
        where: {
          id: job.invocation.actorId,
          workspaceId: trust.workspaceId,
          larkOpenId: anchor.senderOpenId,
          ...(isAnalysis || isFeishuCodex
            ? {}
            : {
                githubUserId: { not: null },
                role: { in: ['OPERATOR' as const, 'ADMIN' as const] },
              }),
          active: true,
        },
        select: { id: true },
      });
      if (!member) {
        return rejectQueuedGitHubActionsJob(
          input.jobId,
          'The Feishu member is not authorized for this execution.',
          dependencies,
        );
      }
    }

    if (
      isAnalysis &&
      (!job.repositoryAnalysis ||
        !isCurrentRepositoryAnalysisBudget(job.repositoryAnalysis.budget) ||
        parsedCapabilitySnapshot.data.policyHash !==
          createExecutionCapabilitySnapshot(
            resolveExecutionCapability('repository.analyze.v1'),
          ).policyHash)
    ) {
      return rejectQueuedGitHubActionsJob(
        input.jobId,
        'Analysis policy is no longer admitted.',
        dependencies,
      );
    }
    const now = dependencies.now ?? (() => new Date());
    const bootstrapCapability = createExecutionBootstrapCapability();
    const leaseMilliseconds =
      isSmoke || isFeishuCodex
        ? bootstrapCapabilityTtlMilliseconds +
          parsedCapabilitySnapshot.data.policy.maximumDurationMinutes * 60_000 +
          callbackDeliverySlackMilliseconds
        : remoteExecutionLeaseMilliseconds;
    const current = now();
    const callbackExpiresAt = new Date(current.getTime() + leaseMilliseconds);
    const execution = await startQueuedJobExecution(
      dependencies.prisma,
      input.jobId,
      {
        callbackExpiresAt,
        bootstrapCapabilityHash: bootstrapCapability.hash,
        bootstrapExpiresAt: new Date(
          current.getTime() + bootstrapCapabilityTtlMilliseconds,
        ),
        capabilitySnapshot: parsedCapabilitySnapshot.data,
      },
      current,
    );
    if (!execution) return { status: 'skipped' };
    const attemptId = execution.attemptId;
    const lockTransferred = await transferConversationClaim(
      dependencies.redis,
      job.conversationKey,
      input.workerId,
      execution.id,
      leaseMilliseconds,
    );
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
      const started = await selectedExecutor.start({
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
      if (isAnalysis || isSmoke || (isFeishuCodex && !githubRejection)) {
        // Dispatch may have succeeded despite a lost response. Retain the
        // execution/lease for bootstrap or expiry; never issue another run.
        releaseConversation = false;
        return {
          status: 'dispatched',
          attemptId,
          executionId: execution.id,
        };
      }
      const retryable = isRetryableExecutorStartError(error);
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

import { createHash, randomBytes } from 'node:crypto';
import {
  type CodexSmokeCallback,
  codexSmokeCallbackSchema,
  codexSmokeCapabilityId,
  codexSmokeExpectedAnswer,
  codexSmokeInstruction,
  codexSmokeReconciliationGraceMilliseconds,
  codexSmokeReferenceFromSourceEvent,
  codexSmokeRepositoryId,
  codexSmokeRunAttempt,
  type ExecutionCapabilitySnapshot,
  type ExecutionEvent,
  type ExecutionResult,
  executionCapabilitySnapshotSchema,
  executionResultSchema,
} from '@deepauto/contracts';
import {
  AttemptStatus,
  ExecutionArtifactName,
  ExecutionCancellationRequestStatus,
  ExecutionEventType,
  ExecutionFailureCategory,
  ExecutionLogProvider,
  ExecutionStatus,
  JobStatus,
  type Prisma,
  type PrismaClient,
} from './generated/prisma/client';
import type { LarkTokenCipher } from './lark-token-cipher';

export type StartExecutionInput = {
  attemptId: string;
  callbackExpiresAt: Date;
  bootstrapCapabilityHash?: string;
  bootstrapExpiresAt?: Date;
  capabilitySnapshot?: ExecutionCapabilitySnapshot;
};

type TerminalExecutionStatus = Exclude<ExecutionStatus, 'RUNNING'>;

export type ExecutionCallbackInput = {
  attemptId: string;
  callbackClaimId: string;
  events: ExecutionEvent[];
  now?: Date;
} & (
  | { result: ExecutionResult; status?: never; reason?: never }
  | { result?: never; status: TerminalExecutionStatus; reason?: string }
);

export type ExecutionCallbackResult = {
  accepted: boolean;
  retryScheduled?: true;
};

type CallbackAcceptanceOptions = {
  executionId?: string;
  externalRunId?: bigint;
  externalRunAttempt?: number | null;
  capabilityWhere?: Prisma.ExecutionWhereInput;
  answerText?: string;
  expiredClaimCutoff?: Date;
  expiredBootstrap?: boolean;
};

export type ExecutionRunIdentity = {
  externalRunId: bigint;
  externalRunAttempt: number;
  smokeWorkspaceId?: string;
};

type BootstrapScope = 'repository.analyze.v1' | { smokeWorkspaceId: string };

export const codeExecutionCapabilityWhere: Prisma.ExecutionWhereInput = {
  OR: [
    { capabilityId: 'repository.change-pr.v1' },
    {
      capabilityId: null,
      attempt: {
        job: { invocation: { source: { in: ['FEISHU', 'GITHUB'] } } },
      },
    },
  ],
};

function executionWorkflowScope(scope?: BootstrapScope) {
  if (scope === 'repository.analyze.v1') return { capabilityId: scope };
  if (!scope) return codeExecutionCapabilityWhere;
  return {
    capabilityId: codexSmokeCapabilityId,
    attempt: {
      job: {
        capabilityId: codexSmokeCapabilityId,
        planConfirmation: { is: null },
        invocation: {
          source: 'INTERNAL' as const,
          workspaceId: scope.smokeWorkspaceId,
          repositoryId: codexSmokeRepositoryId,
        },
      },
    },
  } satisfies Prisma.ExecutionWhereInput;
}

function runWorkflowScope(run?: ExecutionRunIdentity) {
  return executionWorkflowScope(
    run?.smokeWorkspaceId === undefined
      ? undefined
      : { smokeWorkspaceId: run.smokeWorkspaceId },
  );
}

export type ExpiredExecutionCallback = {
  executionId: string;
  attemptId: string;
  externalRunId: bigint;
  externalRunAttempt: number | null;
  capabilityId: string | null;
  callbackExpiresAt: Date;
};

export type ActiveBoundExecution = {
  executionId: string;
  conversationKey: string;
  jobId: string;
  actorId: string;
};

export type ExecutionBootstrap = {
  executionId: string;
  attemptId: string;
  instruction: string;
  smokeReference?: string;
  planBase?: { ref: string; sha: string };
};

export type ExecutionBootstrapCapability = {
  value: string;
  hash: string;
};

export function createExecutionBootstrapCapability(): ExecutionBootstrapCapability {
  const value = randomBytes(32).toString('base64url');
  return { value, hash: hashExecutionBootstrapCapability(value) };
}

export function hashExecutionBootstrapCapability(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function recordExecutionExternalRun(
  prisma: PrismaClient,
  executionId: string,
  externalRunId: bigint,
): Promise<boolean> {
  const bound = await prisma.execution.updateMany({
    where: {
      id: executionId,
      AND: [codeExecutionCapabilityWhere],
      status: 'RUNNING',
      OR: [{ externalRunId: null }, { externalRunId }],
    },
    data: { externalRunId },
  });
  return bound.count === 1;
}

export async function bindExecutionToExternalRun(
  prisma: PrismaClient,
  executionId: string,
  externalRunId: bigint,
  externalRunAttempt: number,
): Promise<boolean> {
  const execution = await prisma.execution.findFirst({
    where: {
      id: executionId,
      ...codeExecutionCapabilityWhere,
      status: 'RUNNING',
      externalRunId,
      externalRunAttempt,
    },
    select: { id: true },
  });
  return execution !== null;
}

export async function consumeExecutionBootstrapCapability(
  prisma: PrismaClient,
  executionId: string,
  capability: string,
  externalRunId: bigint,
  externalRunAttempt: number,
  now = new Date(),
  scope?: BootstrapScope,
): Promise<boolean> {
  const smoke = scope !== undefined && scope !== 'repository.analyze.v1';
  if (smoke && externalRunAttempt !== codexSmokeRunAttempt) return false;
  const capabilityHash = hashExecutionBootstrapCapability(capability);
  const where = executionWorkflowScope(scope);
  const activeClaim = {
    status: 'RUNNING' as const,
    callbackClaim: { usedAt: null, expiresAt: { gt: now } },
    cancellationRequest: { is: null },
    AND: [
      where,
      {
        attempt: {
          status: AttemptStatus.RUNNING,
          job: { status: JobStatus.RUNNING, cancelledAt: null },
        },
      },
    ],
  };
  return prisma.$transaction(async (transaction) => {
    const consumed = await transaction.execution.updateMany({
      where: {
        id: executionId,
        ...activeClaim,
        externalRunId: null,
        bootstrapCapabilityHash: capabilityHash,
        bootstrapUsedAt: null,
        bootstrapExpiresAt: { gt: now },
      },
      data: {
        externalRunId,
        externalRunAttempt,
        bootstrapCapabilityHash: null,
        bootstrapUsedAt: now,
      },
    });
    if (consumed.count === 1) return true;

    const execution = await transaction.execution.findFirst({
      where: {
        id: executionId,
        ...activeClaim,
        externalRunId,
        externalRunAttempt,
      },
      select: { id: true },
    });
    return execution !== null;
  });
}

export type ExecutionCallbackByExecutionIdInput =
  | (Omit<
      Extract<ExecutionCallbackInput, { result: ExecutionResult }>,
      'callbackClaimId'
    > & {
      executionId: string;
    })
  | (Omit<
      Extract<ExecutionCallbackInput, { status: TerminalExecutionStatus }>,
      'attemptId' | 'callbackClaimId'
    > & {
      executionId: string;
    });

const terminalEventTypes = new Set(['completed', 'failed']);

const artifactNames = {
  diff: ExecutionArtifactName.DIFF,
  test_result: ExecutionArtifactName.TEST_RESULT,
  commit_sha: ExecutionArtifactName.COMMIT_SHA,
  pull_request: ExecutionArtifactName.PULL_REQUEST,
  prompt_layers: ExecutionArtifactName.PROMPT_LAYERS,
  workspace: ExecutionArtifactName.WORKSPACE,
} as const;

const eventTypes = {
  started: ExecutionEventType.STARTED,
  progress: ExecutionEventType.PROGRESS,
  artifact: ExecutionEventType.ARTIFACT,
  completed: ExecutionEventType.COMPLETED,
  failed: ExecutionEventType.FAILED,
} as const;

const failureCategories = {
  VALIDATION_FAILED: ExecutionFailureCategory.VALIDATION_FAILED,
  POLICY_REJECTED: ExecutionFailureCategory.POLICY_REJECTED,
  CANCELLED: ExecutionFailureCategory.CANCELLED,
  TIMEOUT: ExecutionFailureCategory.TIMEOUT,
  INFRASTRUCTURE_FAILED: ExecutionFailureCategory.INFRASTRUCTURE_FAILED,
  CALLBACK_REJECTED: ExecutionFailureCategory.CALLBACK_REJECTED,
} as const;

const logProviders = {
  github_actions: ExecutionLogProvider.GITHUB_ACTIONS,
  local_sandbox: ExecutionLogProvider.LOCAL_SANDBOX,
} as const;

const maximumAutomaticRetries = 2;
const initialRetryBackoffMilliseconds = 5_000;

function assertCallbackEvents(
  attemptId: string,
  result: ExecutionResult,
  events: ExecutionEvent[],
): void {
  if (events.length === 0) {
    if (result.status !== 'COMPLETED') return;
    throw new Error('A completed callback must begin with a started event');
  }
  if (events[0]?.type !== 'started') {
    throw new Error('Execution callback must begin with a started event');
  }

  const artifactNamesSeen = new Set<string>();
  let terminalSeen = false;
  let terminalType: ExecutionEvent['type'] | undefined;

  for (const event of events) {
    if (event.attemptId !== attemptId) {
      throw new Error('Execution callback event does not match the attempt');
    }
    if (terminalSeen) {
      throw new Error(
        'Execution callback cannot contain events after terminal',
      );
    }
    if (event.type === 'artifact') {
      if (artifactNamesSeen.has(event.name)) {
        throw new Error('Execution callback cannot repeat an artifact name');
      }
      artifactNamesSeen.add(event.name);
    }
    if (terminalEventTypes.has(event.type)) {
      terminalSeen = true;
      terminalType = event.type;
    }
  }

  if (result.status === 'COMPLETED' && terminalType !== 'completed') {
    throw new Error('A completed execution requires a completed event');
  }
  if (
    (result.status === 'CANCELLED' || result.status === 'TIMED_OUT') &&
    terminalSeen
  ) {
    throw new Error(
      'Cancelled or timed out executions cannot report a terminal CLI event',
    );
  }
}

function shouldScheduleRetry(result: ExecutionResult, attemptNumber: number) {
  return result.retryable && attemptNumber <= maximumAutomaticRetries;
}

function retryAvailableAt(attemptNumber: number, now: Date): Date {
  return new Date(
    now.getTime() + initialRetryBackoffMilliseconds * 2 ** (attemptNumber - 1),
  );
}

function resultFromLegacyCallback(
  input: ExecutionCallbackInput,
): ExecutionResult {
  if (input.result) return input.result;

  const artifacts = input.events.flatMap((event) =>
    event.type === 'artifact'
      ? [{ name: event.name, reference: event.value }]
      : [],
  );
  const status = input.status;
  const failureCategory =
    status === 'CANCELLED'
      ? 'CANCELLED'
      : status === 'TIMED_OUT'
        ? 'TIMEOUT'
        : status === 'FAILED'
          ? 'VALIDATION_FAILED'
          : undefined;
  return {
    status,
    failureCategory,
    safeSummary:
      status === 'COMPLETED'
        ? 'Execution completed successfully.'
        : status === 'CANCELLED'
          ? 'Execution was cancelled.'
          : status === 'TIMED_OUT'
            ? 'Execution exceeded its deadline and will retry.'
            : 'Execution validation failed.',
    retryable: status === 'TIMED_OUT',
    artifacts,
    finishedAt: (input.now ?? new Date()).toISOString(),
  };
}

function attemptStatusForExecution(
  status: ExecutionStatus,
):
  | typeof AttemptStatus.COMPLETED
  | typeof AttemptStatus.FAILED
  | typeof AttemptStatus.CANCELLED {
  if (status === 'COMPLETED') return AttemptStatus.COMPLETED;
  if (status === 'CANCELLED') return AttemptStatus.CANCELLED;
  return AttemptStatus.FAILED;
}

function jobStatusForExecution(
  status: ExecutionStatus,
):
  | typeof JobStatus.COMPLETED
  | typeof JobStatus.FAILED
  | typeof JobStatus.CANCELLED {
  if (status === 'COMPLETED') return JobStatus.COMPLETED;
  if (status === 'CANCELLED') return JobStatus.CANCELLED;
  return JobStatus.FAILED;
}

export async function startExecution(
  prisma: PrismaClient,
  input: StartExecutionInput,
  now = new Date(),
) {
  if (input.callbackExpiresAt <= now) {
    throw new Error('Execution callback claim expiry must be in the future');
  }
  if (
    (input.bootstrapCapabilityHash === undefined) !==
    (input.bootstrapExpiresAt === undefined)
  ) {
    throw new Error(
      'Execution bootstrap capability hash and expiry must be provided together',
    );
  }
  if (input.bootstrapExpiresAt && input.bootstrapExpiresAt <= now) {
    throw new Error(
      'Execution bootstrap capability expiry must be in the future',
    );
  }
  const capabilitySnapshot = input.capabilitySnapshot
    ? executionCapabilitySnapshotSchema.parse(input.capabilitySnapshot)
    : undefined;

  return prisma.$transaction(async (transaction) => {
    const attempt = await transaction.jobAttempt.findFirst({
      where: {
        id: input.attemptId,
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
      select: { id: true },
    });

    if (!attempt) {
      throw new Error('Execution must belong to an active Job attempt');
    }

    return transaction.execution.create({
      data: {
        attemptId: attempt.id,
        bootstrapCapabilityHash: input.bootstrapCapabilityHash,
        bootstrapExpiresAt: input.bootstrapExpiresAt,
        capabilityId: capabilitySnapshot?.id,
        capabilityPolicyHash: capabilitySnapshot?.policyHash,
        capabilityPolicy: capabilitySnapshot?.policy as
          | Prisma.InputJsonValue
          | undefined,
        callbackClaim: { create: { expiresAt: input.callbackExpiresAt } },
      },
      include: { callbackClaim: true },
    });
  });
}

export async function getActiveExecutionBootstrap(
  prisma: PrismaClient,
  executionId: string,
  now = new Date(),
  cipher?: LarkTokenCipher,
  run?: ExecutionRunIdentity,
): Promise<ExecutionBootstrap | null> {
  const execution = await prisma.execution.findFirst({
    where: {
      id: executionId,
      AND: [runWorkflowScope(run)],
      status: 'RUNNING',
      externalRunId: run?.externalRunId,
      externalRunAttempt: run?.externalRunAttempt,
      callbackClaim: { usedAt: null, expiresAt: { gt: now } },
      cancellationRequest: { is: null },
      attempt: {
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
    },
    select: {
      id: true,
      attemptId: true,
      attempt: {
        select: {
          job: {
            select: {
              id: true,
              invocation: {
                select: {
                  instruction: true,
                  workspaceId: true,
                  sourceEventId: true,
                },
              },
              planConfirmation: {
                select: {
                  executionInstructionEncrypted: true,
                  plan: { select: { baseRef: true, baseSha: true } },
                },
              },
            },
          },
        },
      },
    },
  });

  if (!execution) return null;
  const job = execution.attempt.job;
  if (run?.smokeWorkspaceId !== undefined) {
    const smokeReference = codexSmokeReferenceFromSourceEvent(
      run.smokeWorkspaceId,
      job.invocation.sourceEventId,
    );
    if (!smokeReference) return null;
    return {
      executionId: execution.id,
      attemptId: execution.attemptId,
      instruction: codexSmokeInstruction(smokeReference),
      smokeReference,
    };
  }
  if (job.planConfirmation && !cipher) return null;

  return {
    executionId: execution.id,
    attemptId: execution.attemptId,
    instruction: job.planConfirmation
      ? cipher!.decrypt(
          job.planConfirmation.executionInstructionEncrypted,
          `plan-execution:${job.invocation.workspaceId}:${job.id}`,
        )
      : job.invocation.instruction,
    ...(job.planConfirmation
      ? {
          planBase: {
            ref: job.planConfirmation.plan.baseRef,
            sha: job.planConfirmation.plan.baseSha,
          },
        }
      : {}),
  };
}

class ExecutionBootstrapClaimed extends Error {}

export async function reconcileExpiredExecutionBootstraps(
  prisma: PrismaClient,
  now = new Date(),
): Promise<string[]> {
  const expired = await prisma.execution.findMany({
    where: {
      status: 'RUNNING',
      externalRunId: null,
      bootstrapUsedAt: null,
      bootstrapExpiresAt: { lte: now },
      callbackClaim: { usedAt: null },
      attempt: {
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
    },
    select: {
      id: true,
      attemptId: true,
      callbackClaim: { select: { id: true } },
    },
    take: 100,
  });
  const reconciled: string[] = [];
  for (const execution of expired) {
    if (!execution.callbackClaim) continue;
    try {
      const result = await acceptExecutionCallbackWithOptions(
        prisma,
        {
          attemptId: execution.attemptId,
          callbackClaimId: execution.callbackClaim.id,
          result: {
            status: 'TIMED_OUT',
            failureCategory: 'TIMEOUT',
            safeSummary:
              'GitHub Actions did not complete secure bootstrap in time.',
            retryable: true,
            artifacts: [],
            finishedAt: now.toISOString(),
          },
          events: [],
          now,
        },
        { executionId: execution.id, expiredBootstrap: true },
      );
      if (result.accepted) reconciled.push(execution.id);
    } catch (error) {
      if (!(error instanceof ExecutionBootstrapClaimed)) throw error;
    }
  }
  return reconciled;
}

export async function acceptExecutionCallbackByExecutionId(
  prisma: PrismaClient,
  input: ExecutionCallbackByExecutionIdInput,
  run?: Omit<ExecutionRunIdentity, 'smokeWorkspaceId'>,
): Promise<ExecutionCallbackResult> {
  return acceptWorkflowCallback(
    prisma,
    input,
    run && {
      externalRunId: run.externalRunId,
      externalRunAttempt: run.externalRunAttempt,
    },
  );
}

export async function acceptCodexSmokeCallback(
  prisma: PrismaClient,
  input: CodexSmokeCallback & { executionId: string; now?: Date },
  run: ExecutionRunIdentity & { smokeWorkspaceId: string },
): Promise<ExecutionCallbackResult> {
  if (run.externalRunAttempt !== codexSmokeRunAttempt)
    return { accepted: false };
  const callback = codexSmokeCallbackSchema.parse({
    attemptId: input.attemptId,
    result: input.result,
  });
  const now = input.now ?? new Date();
  const failureSummaries = {
    INSTALL_CLI: 'Codex smoke failed to install the CLI.',
    MODEL_SESSION: 'Codex smoke failed to prepare its model session.',
    EXECUTE_CLI: 'Codex smoke CLI execution failed.',
    VALIDATE_ANSWER:
      'Codex smoke CLI did not return the expected answer and reference.',
  };
  const completed = callback.result.status === 'COMPLETED';
  const safeSummary =
    callback.result.status === 'COMPLETED'
      ? 'Codex smoke question was answered.'
      : failureSummaries[callback.result.failureStage];
  return acceptWorkflowCallback(
    prisma,
    {
      executionId: input.executionId,
      attemptId: callback.attemptId,
      now,
      result: {
        status: callback.result.status,
        failureCategory: completed ? undefined : 'VALIDATION_FAILED',
        safeSummary,
        retryable: false,
        artifacts: [],
        finishedAt: now.toISOString(),
      },
      events: [
        { attemptId: callback.attemptId, type: 'started' },
        completed
          ? { attemptId: callback.attemptId, type: 'completed' }
          : {
              attemptId: callback.attemptId,
              type: 'failed',
              reason: safeSummary,
            },
      ],
    },
    run,
    callback.result.status === 'COMPLETED'
      ? callback.result.answerText
      : undefined,
  );
}

async function acceptWorkflowCallback(
  prisma: PrismaClient,
  input: ExecutionCallbackByExecutionIdInput,
  run?: ExecutionRunIdentity,
  answerText?: string,
): Promise<ExecutionCallbackResult> {
  const now = input.now ?? new Date();
  const capabilityWhere = runWorkflowScope(run);
  const execution = await prisma.execution.findFirst({
    where: {
      id: input.executionId,
      AND: [capabilityWhere],
      status: 'RUNNING',
      externalRunId: run?.externalRunId,
      externalRunAttempt: run?.externalRunAttempt,
      callbackClaim: { usedAt: null, expiresAt: { gt: now } },
      attempt: {
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
    },
    select: {
      attemptId: true,
      callbackClaim: { select: { id: true } },
      attempt: {
        select: {
          job: { select: { invocation: { select: { sourceEventId: true } } } },
        },
      },
    },
  });

  if (
    !execution?.callbackClaim ||
    ('attemptId' in input && execution.attemptId !== input.attemptId)
  ) {
    return { accepted: false };
  }

  if (run?.smokeWorkspaceId !== undefined) {
    const reference = codexSmokeReferenceFromSourceEvent(
      run.smokeWorkspaceId,
      execution.attempt.job.invocation.sourceEventId,
    );
    if (
      !reference ||
      (input.result?.status === 'COMPLETED' &&
        answerText !== codexSmokeExpectedAnswer(reference))
    )
      return { accepted: false };
  }

  const options = {
    executionId: input.executionId,
    externalRunId: run?.externalRunId,
    externalRunAttempt: run?.externalRunAttempt,
    capabilityWhere,
    answerText,
  };
  if ('result' in input && input.result) {
    return acceptExecutionCallbackWithOptions(
      prisma,
      {
        attemptId: input.attemptId,
        callbackClaimId: execution.callbackClaim.id,
        result: input.result,
        events: input.events,
        now,
      },
      options,
    );
  }

  return acceptExecutionCallbackWithOptions(
    prisma,
    {
      attemptId: execution.attemptId,
      callbackClaimId: execution.callbackClaim.id,
      status: input.status,
      reason: input.reason,
      events: input.events,
      now,
    },
    options,
  );
}

export async function acceptExecutionCallback(
  prisma: PrismaClient,
  input: ExecutionCallbackInput,
): Promise<ExecutionCallbackResult> {
  return acceptExecutionCallbackWithOptions(prisma, input);
}

async function acceptExecutionCallbackWithOptions(
  prisma: PrismaClient,
  input: ExecutionCallbackInput,
  options: CallbackAcceptanceOptions = {},
): Promise<ExecutionCallbackResult> {
  const now = input.now ?? new Date();
  const result = executionResultSchema.parse(resultFromLegacyCallback(input));
  assertCallbackEvents(input.attemptId, result, input.events);
  const claimExpiry = options.expiredBootstrap
    ? undefined
    : options.expiredClaimCutoff
      ? { lte: options.expiredClaimCutoff }
      : { gt: now };
  const expiredBootstrapWhere = {
    externalRunId: null,
    bootstrapUsedAt: null,
    bootstrapExpiresAt: { lte: now },
  };

  return prisma.$transaction(async (transaction) => {
    const execution = await transaction.execution.findFirst({
      where: {
        id: options.executionId,
        attemptId: input.attemptId,
        AND: [
          options.capabilityWhere ??
            (result.status === 'COMPLETED' ? codeExecutionCapabilityWhere : {}),
        ],
        status: 'RUNNING',
        externalRunId: options.externalRunId,
        externalRunAttempt: options.externalRunAttempt,
        ...(options.expiredBootstrap ? expiredBootstrapWhere : {}),
        callbackClaim: {
          id: input.callbackClaimId,
          usedAt: null,
          expiresAt: claimExpiry,
        },
      },
      select: {
        id: true,
        attemptId: true,
        externalRunId: true,
        cancellationRequest: { select: { id: true } },
        capabilityId: true,
      },
    });

    if (!execution) return { accepted: false };

    const attempt = await transaction.jobAttempt.findUniqueOrThrow({
      where: { id: execution.attemptId },
      select: { jobId: true, number: true },
    });
    const retryScheduled =
      !execution.cancellationRequest &&
      (execution.capabilityId === null ||
        execution.capabilityId === 'repository.change-pr.v1') &&
      shouldScheduleRetry(result, attempt.number);
    const jobStatus = retryScheduled
      ? JobStatus.QUEUED
      : jobStatusForExecution(result.status);
    const attemptStatus = attemptStatusForExecution(result.status);
    const updatedJob = await transaction.job.updateMany({
      where: {
        id: attempt.jobId,
        status: JobStatus.RUNNING,
        currentAttemptNumber: attempt.number,
      },
      data: {
        status: jobStatus,
        cancelledAt: result.status === 'CANCELLED' ? now : undefined,
      },
    });
    if (updatedJob.count !== 1) return { accepted: false };

    if (options.expiredBootstrap) {
      const expired = await transaction.execution.updateMany({
        where: {
          id: execution.id,
          status: 'RUNNING',
          ...expiredBootstrapWhere,
        },
        data: { bootstrapCapabilityHash: null, bootstrapUsedAt: now },
      });
      if (expired.count !== 1) throw new ExecutionBootstrapClaimed();
    }

    const consumedClaim = await transaction.executionCallbackClaim.updateMany({
      where: {
        id: input.callbackClaimId,
        executionId: execution.id,
        usedAt: null,
        expiresAt: claimExpiry,
      },
      data: { usedAt: now },
    });
    if (consumedClaim.count !== 1) {
      throw new Error('A claimed execution callback is no longer available');
    }

    const updatedAttempt = await transaction.jobAttempt.updateMany({
      where: { id: execution.attemptId, status: AttemptStatus.RUNNING },
      data: { status: attemptStatus, finishedAt: now },
    });
    if (updatedAttempt.count !== 1) {
      throw new Error('A claimed Job attempt is no longer running');
    }

    await transaction.execution.update({
      where: { id: execution.id },
      data: {
        status: result.status,
        reason: result.safeSummary,
        answerText: options.answerText,
        failureCategory: result.failureCategory
          ? failureCategories[result.failureCategory]
          : null,
        retryable:
          result.retryable && execution.capabilityId !== codexSmokeCapabilityId,
        logProvider: result.logReference
          ? logProviders[result.logReference.provider]
          : null,
        logReference: result.logReference?.reference ?? null,
        logExpiresAt: result.logReference?.expiresAt
          ? new Date(result.logReference.expiresAt)
          : null,
        testSummary: result.testSummary as Prisma.InputJsonValue | undefined,
        codeTaskChecks: result.checks as Prisma.InputJsonValue | undefined,
        codeTaskTestAssessment: result.testAssessment as
          | Prisma.InputJsonValue
          | undefined,
        reportedAt: new Date(result.finishedAt),
        finishedAt: now,
      },
    });
    await transaction.executionCancellationRequest.updateMany({
      where: { executionId: execution.id },
      data: {
        status:
          result.status === 'CANCELLED'
            ? ExecutionCancellationRequestStatus.COMPLETED
            : ExecutionCancellationRequestStatus.SUPERSEDED,
      },
    });
    await transaction.executionEvent.createMany({
      data: input.events.map((event, index) => ({
        executionId: execution.id,
        sequence: index + 1,
        type: eventTypes[event.type],
        payload: event as Prisma.InputJsonValue,
      })),
    });
    if (result.artifacts.length > 0) {
      await transaction.executionArtifact.createMany({
        data: result.artifacts.map((artifact) => ({
          executionId: execution.id,
          name: artifactNames[artifact.name],
          value: artifact.reference,
        })),
      });
    }

    if (retryScheduled) {
      await transaction.outboxEvent.create({
        data: {
          jobId: attempt.jobId,
          kind: 'JOB_ENQUEUE',
          queueSequence: attempt.number + 1,
          dedupeKey: `job:${attempt.jobId}:retry:${attempt.number + 1}`,
          availableAt: retryAvailableAt(attempt.number, now),
        },
      });
    }

    await transaction.outboxEvent.create({
      data: {
        jobId: attempt.jobId,
        kind: 'EXECUTION_CONVERSATION_RELEASE',
        queueSequence: attempt.number,
        dedupeKey: `execution:${execution.id}:conversation-release`,
      },
    });

    return retryScheduled
      ? { accepted: true, retryScheduled: true }
      : { accepted: true };
  });
}

export async function getExpiredBoundExecutionCallbacks(
  prisma: PrismaClient,
  now = new Date(),
  capabilityId?: typeof codexSmokeCapabilityId,
): Promise<ExpiredExecutionCallback[]> {
  const executions = await prisma.execution.findMany({
    where: {
      status: 'RUNNING',
      externalRunId: { not: null },
      capabilityId,
      callbackClaim: { usedAt: null, expiresAt: { lte: now } },
      attempt: {
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
    },
    select: {
      id: true,
      attemptId: true,
      externalRunId: true,
      externalRunAttempt: true,
      capabilityId: true,
      callbackClaim: { select: { expiresAt: true } },
    },
    take: 100,
  });
  return executions.flatMap((execution) =>
    execution.externalRunId && execution.callbackClaim
      ? [
          {
            executionId: execution.id,
            attemptId: execution.attemptId,
            externalRunId: execution.externalRunId,
            externalRunAttempt: execution.externalRunAttempt,
            capabilityId: execution.capabilityId,
            callbackExpiresAt: execution.callbackClaim.expiresAt,
          },
        ]
      : [],
  );
}

export async function getActiveBoundExecutions(
  prisma: PrismaClient,
): Promise<ActiveBoundExecution[]> {
  const executions = await prisma.execution.findMany({
    where: {
      status: ExecutionStatus.RUNNING,
      externalRunId: { not: null },
    },
    select: {
      id: true,
      attempt: {
        select: {
          jobId: true,
          job: {
            select: {
              conversationKey: true,
              invocation: { select: { actorId: true } },
            },
          },
        },
      },
    },
  });
  return executions.map((execution) => ({
    executionId: execution.id,
    conversationKey: execution.attempt.job.conversationKey,
    jobId: execution.attempt.jobId,
    actorId: execution.attempt.job.invocation.actorId,
  }));
}

export async function acceptExpiredExecutionCallback(
  prisma: PrismaClient,
  execution: ExpiredExecutionCallback,
  result: ExecutionResult,
  now = new Date(),
  expiredClaimCutoff = now,
): Promise<ExecutionCallbackResult> {
  const callbackClaim = await prisma.executionCallbackClaim.findFirst({
    where: {
      executionId: execution.executionId,
      usedAt: null,
      expiresAt: { lte: expiredClaimCutoff },
    },
    select: { id: true },
  });
  if (!callbackClaim) return { accepted: false };

  return acceptExecutionCallbackWithOptions(
    prisma,
    {
      attemptId: execution.attemptId,
      callbackClaimId: callbackClaim.id,
      result,
      events: [],
      now,
    },
    {
      executionId: execution.executionId,
      externalRunId: execution.externalRunId,
      externalRunAttempt: execution.externalRunAttempt,
      capabilityWhere: { capabilityId: execution.capabilityId },
      expiredClaimCutoff,
    },
  );
}

export async function settleOverdueCodexSmokeExecutions(
  prisma: PrismaClient,
  now = new Date(),
): Promise<string[]> {
  const cutoff = new Date(
    now.getTime() - codexSmokeReconciliationGraceMilliseconds,
  );
  const executions = await getExpiredBoundExecutionCallbacks(
    prisma,
    cutoff,
    codexSmokeCapabilityId,
  );
  const settled: string[] = [];
  for (const execution of executions) {
    const result = await acceptExpiredExecutionCallback(
      prisma,
      execution,
      {
        status: 'TIMED_OUT',
        failureCategory: 'TIMEOUT',
        safeSummary:
          'Codex smoke timed out locally without a callback or confirmed terminal GitHub status.',
        retryable: true,
        artifacts: [],
        finishedAt: now.toISOString(),
      },
      now,
      cutoff,
    );
    if (result.accepted) settled.push(execution.executionId);
  }
  return settled;
}

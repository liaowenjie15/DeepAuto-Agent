import { createHash, randomBytes } from 'node:crypto';
import {
  type CodexFeishuCallback,
  type CodexSmokeCallback,
  codexFeishuCallbackSchema,
  codexFeishuCapabilityId,
  codexFeishuOfficeCapabilityId,
  codexFeishuPilotTextSchema,
  codexFeishuRunAttempt,
  codexSmokeCallbackSchema,
  codexSmokeCapabilityId,
  codexSmokeExpectedAnswer,
  codexSmokeInstruction,
  codexSmokeReferenceFromSourceEvent,
  codexSmokeRepositoryId,
  codexSmokeRunAttempt,
  type ExecutionCapabilitySnapshot,
  type ExecutionEvent,
  type ExecutionResult,
  executionCapabilitySnapshotSchema,
  executionReconciliationGraceMilliseconds,
  executionResultSchema,
  isFeishuCodexCapability,
} from '@deepauto/contracts';
import {
  type ExecutionBinding,
  executionBindingSelect,
  observedExecutionWhere,
  recordMissingExecutionResult,
} from './execution-binding';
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
import { beginJobAttemptInTransaction } from './job-lifecycle';
import type { LarkTokenCipher } from './lark-token-cipher';
import {
  type QueuedExecutionPreflight,
  verifyClaimedExecution,
} from './queued-execution';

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
  expiredCallback?: {
    binding: ExecutionBinding;
    expiresAt: Date;
    cutoff: Date;
  };
  bootstrapFailure?:
    | { kind: 'expired' }
    | { kind: 'dispatch'; capabilityHash: string };
  rejectCancellation?: boolean;
  officeDeliveryInvocationId?: string;
};

export type ExecutionRunIdentity = {
  externalRunId: bigint;
  externalRunAttempt: number;
  codeRepositoryId?: string;
  smokeWorkspaceId?: string;
  feishu?: FeishuExecutionScope;
};

export type FeishuExecutionScope = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
  office?: { memberId: string; groupChatId: string };
};

type BootstrapScope =
  | 'repository.analyze.v1'
  | { analysisRepositoryId: string }
  | { codeRepositoryId: string }
  | { smokeWorkspaceId: string }
  | { feishu: FeishuExecutionScope };

export const codeExecutionCapabilityWhere: Prisma.ExecutionWhereInput = {
  AND: [
    {
      attempt: {
        job: {
          OR: [
            { capabilityId: null },
            { capabilityId: 'repository.change-pr.v1' },
          ],
          repositoryAnalysis: { is: null },
          invocation: {
            source: { in: ['FEISHU', 'GITHUB'] },
            githubAutomationRequest: { is: null },
          },
          NOT: {
            invocation: {
              larkMessage: {
                is: {
                  kind: {
                    in: [
                      'CODEX_FEISHU_QA',
                      'CODEX_FEISHU_OFFICE',
                      'REPOSITORY_ANALYSIS',
                      'GITHUB_AUTOMATION',
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
  ],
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

// Only historical code may reach the null-ID compatibility path. The router
// additionally requires a current Attempt, code anchor, policy and Run binding.
export const executionBindingWhere: Prisma.ExecutionWhereInput = {
  OR: [{ capabilityId: { not: null } }, codeExecutionCapabilityWhere],
};

function executionWorkflowScope(
  scope?: BootstrapScope,
): Prisma.ExecutionWhereInput {
  // An independent startExecution may also back a short-lived artifact
  // transfer. Only the verified analysis route supplies the repository scope.
  if (scope === 'repository.analyze.v1')
    return {
      capabilityId: scope,
      attempt: {
        job: { capabilityId: scope, invocation: { source: 'FEISHU' } },
      },
    };
  if (!scope) return codeExecutionCapabilityWhere;
  if ('analysisRepositoryId' in scope)
    return {
      capabilityId: 'repository.analyze.v1',
      attempt: {
        job: {
          capabilityId: 'repository.analyze.v1',
          planConfirmation: { is: null },
          repositoryAnalysis: {
            is: { repositoryId: scope.analysisRepositoryId },
          },
          invocation: {
            source: 'FEISHU',
            anchor: 'MESSAGE',
            repositoryId: scope.analysisRepositoryId,
            larkMessage: { is: { kind: 'REPOSITORY_ANALYSIS' } },
          },
        },
      },
    };
  if ('codeRepositoryId' in scope)
    return {
      AND: [
        codeExecutionCapabilityWhere,
        {
          attempt: {
            job: {
              invocation: { repositoryId: scope.codeRepositoryId },
              OR: [
                {
                  planConfirmation: { is: null },
                  invocation: {
                    source: 'GITHUB',
                    anchor: { in: ['ISSUE', 'PULL_REQUEST', 'COMMENT'] },
                    larkMessage: { is: null },
                  },
                },
                {
                  planConfirmation: { is: null },
                  invocation: {
                    source: 'FEISHU',
                    anchor: 'MESSAGE',
                    larkMessage: { is: { kind: 'CHAT' } },
                  },
                },
                {
                  planConfirmation: { isNot: null },
                  invocation: {
                    source: 'FEISHU',
                    anchor: 'MESSAGE',
                    larkMessage: { is: { kind: 'PLAN_EXECUTION' } },
                  },
                },
              ],
            },
          },
        },
      ],
    };
  if ('feishu' in scope) {
    const office = scope.feishu.office;
    const capabilityId = office
      ? codexFeishuOfficeCapabilityId
      : codexFeishuCapabilityId;
    return {
      capabilityId,
      cancellationRequest: { is: null },
      attempt: {
        job: {
          capabilityId,
          repositoryAnalysis: { is: null },
          planConfirmation: { is: null },
          invocation: {
            source: 'FEISHU',
            workspaceId: scope.feishu.workspaceId,
            actorId: office?.memberId,
            repositoryId: codexSmokeRepositoryId,
            larkMessage: {
              is: {
                kind: office ? 'CODEX_FEISHU_OFFICE' : 'CODEX_FEISHU_QA',
                ...(office
                  ? {
                      OR: [
                        { chatType: 'P2P' },
                        { chatType: 'GROUP', chatId: office.groupChatId },
                      ],
                    }
                  : {}),
                appId: scope.feishu.appId,
                tenantKey: scope.feishu.tenantKey,
              },
            },
          },
        },
      },
    } satisfies Prisma.ExecutionWhereInput;
  }
  return {
    capabilityId: codexSmokeCapabilityId,
    attempt: {
      job: {
        capabilityId: codexSmokeCapabilityId,
        repositoryAnalysis: { is: null },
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

export function runWorkflowScope(
  run?: ExecutionRunIdentity,
): Prisma.ExecutionWhereInput {
  return executionWorkflowScope(
    run?.feishu
      ? { feishu: run.feishu }
      : run?.smokeWorkspaceId !== undefined
        ? { smokeWorkspaceId: run.smokeWorkspaceId }
        : run?.codeRepositoryId !== undefined
          ? { codeRepositoryId: run.codeRepositoryId }
          : undefined,
  );
}

export type ExpiredExecutionCallback = {
  binding: ExecutionBinding;
  executionId: string;
  attemptId: string;
  externalRunId: bigint;
  externalRunAttempt: number | null;
  capabilityId: string | null;
  callbackExpiresAt: Date;
};

export type ActiveBoundExecution = {
  attemptNumber: number;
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
  const feishu = typeof scope === 'object' && 'feishu' in scope;
  const smoke = typeof scope === 'object' && 'smokeWorkspaceId' in scope;
  if (
    (smoke && externalRunAttempt !== codexSmokeRunAttempt) ||
    (feishu && externalRunAttempt !== codexFeishuRunAttempt)
  )
    return false;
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
    const unclaimed = {
      id: executionId,
      ...activeClaim,
      ...(!scope || (typeof scope === 'object' && 'codeRepositoryId' in scope)
        ? { capabilityId: 'repository.change-pr.v1' }
        : {}),
      externalRunId: null,
      bootstrapCapabilityHash: capabilityHash,
      bootstrapUsedAt: null,
      bootstrapExpiresAt: { gt: now },
    };
    if (feishu) {
      const candidate = await transaction.execution.findFirst({
        where: unclaimed,
        select: {
          attempt: {
            select: {
              job: {
                select: {
                  invocation: {
                    select: {
                      actorId: true,
                      larkMessage: { select: { senderOpenId: true } },
                    },
                  },
                },
              },
            },
          },
        },
      });
      if (
        !candidate ||
        !(await canAccessFeishuExecution(
          transaction,
          scope.feishu,
          candidate.attempt.job.invocation,
        ))
      )
        return false;
    }
    const consumed = await transaction.execution.updateMany({
      where: unclaimed,
      data: {
        externalRunId,
        externalRunAttempt,
        bootstrapCapabilityHash: null,
        bootstrapUsedAt: now,
      },
    });
    if (consumed.count === 1) return true;
    // Question bootstraps are single-use even when the same Run repeats the request.
    if (smoke || feishu) return false;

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

function executionStartData(
  input: Omit<StartExecutionInput, 'attemptId'>,
  now: Date,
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
  return {
    bootstrapCapabilityHash: input.bootstrapCapabilityHash,
    bootstrapExpiresAt: input.bootstrapExpiresAt,
    capabilityId: capabilitySnapshot?.id,
    capabilityPolicyHash: capabilitySnapshot?.policyHash,
    capabilityPolicy: capabilitySnapshot?.policy as
      | Prisma.InputJsonValue
      | undefined,
    callbackClaim: { create: { expiresAt: input.callbackExpiresAt } },
  };
}

export async function startQueuedJobExecution(
  prisma: PrismaClient,
  jobId: string,
  input: QueuedExecutionPreflight & {
    callbackExpiresAt: Date;
    bootstrapCapabilityHash: string;
    bootstrapExpiresAt: Date;
  },
  now = new Date(),
) {
  return prisma.$transaction(async (transaction) => {
    const attempt = await beginJobAttemptInTransaction(transaction, jobId);
    if (!attempt) return null;
    // A mismatch after the conditional update must roll the Attempt back too.
    const capabilitySnapshot = await verifyClaimedExecution(
      transaction,
      jobId,
      attempt.number,
      input,
    );
    const data = executionStartData({ ...input, capabilitySnapshot }, now);
    return transaction.execution.create({
      data: { ...data, attemptId: attempt.id },
      include: { callbackClaim: true },
    });
  });
}

export async function startExecution(
  prisma: PrismaClient,
  input: StartExecutionInput,
  now = new Date(),
) {
  const data = executionStartData(input, now);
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
      data: { ...data, attemptId: attempt.id },
      include: { callbackClaim: true },
    });
  });
}

async function canAccessFeishuExecution(
  prisma: Pick<
    Prisma.TransactionClient,
    'workspaceMember' | 'workspaceRepository'
  >,
  scope: FeishuExecutionScope,
  invocation: { actorId: string; larkMessage: { senderOpenId: string } | null },
): Promise<boolean> {
  if (!invocation.larkMessage) return false;
  const [member, repository] = await Promise.all([
    prisma.workspaceMember.findFirst({
      where: {
        id: invocation.actorId,
        workspaceId: scope.workspaceId,
        larkOpenId: invocation.larkMessage.senderOpenId,
        active: true,
      },
      select: { id: true },
    }),
    prisma.workspaceRepository.findFirst({
      where: {
        workspaceId: scope.workspaceId,
        providerRepositoryId: codexSmokeRepositoryId,
        enabled: true,
      },
      select: { id: true },
    }),
  ]);
  return Boolean(member && repository);
}

export async function getActiveExecutionBootstrap(
  prisma: PrismaClient,
  executionId: string,
  now = new Date(),
  cipher?: LarkTokenCipher,
  run?: ExecutionRunIdentity,
  codeRepositoryId?: string,
): Promise<ExecutionBootstrap | null> {
  if (run?.feishu && run.externalRunAttempt !== codexFeishuRunAttempt)
    return null;
  const execution = await prisma.execution.findFirst({
    where: {
      id: executionId,
      AND: [
        !run && codeRepositoryId !== undefined
          ? executionWorkflowScope({ codeRepositoryId })
          : runWorkflowScope(run),
      ],
      status: 'RUNNING',
      externalRunId: run?.externalRunId,
      externalRunAttempt: run?.externalRunAttempt,
      bootstrapUsedAt: run?.feishu ? { not: null } : undefined,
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
                  actorId: true,
                  larkMessage: { select: { senderOpenId: true } },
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
  if (run?.feishu) {
    const text = codexFeishuPilotTextSchema.safeParse(
      job.invocation.instruction,
    );
    if (
      !text.success ||
      !(await canAccessFeishuExecution(prisma, run.feishu, job.invocation))
    )
      return null;
    return {
      executionId: execution.id,
      attemptId: execution.attemptId,
      instruction: text.data,
    };
  }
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

// The dispatcher can only retire its own still-unclaimed bootstrap. Runner
// results follow the separate callback path and may already own this attempt.
export async function settleExecutionDispatchFailure(
  prisma: PrismaClient,
  input: {
    executionId: string;
    attemptId: string;
    callbackClaimId: string;
    bootstrapCapabilityHash: string;
    failure: 'lease-lost' | 'transient' | 'rejected';
    now: Date;
  },
): Promise<ExecutionCallbackResult> {
  if (
    !input.executionId ||
    !input.attemptId ||
    !input.callbackClaimId ||
    !input.bootstrapCapabilityHash
  )
    return { accepted: false };
  const retryable =
    input.failure === 'lease-lost' || input.failure === 'transient';
  try {
    return await acceptExecutionCallbackWithOptions(
      prisma,
      {
        attemptId: input.attemptId,
        callbackClaimId: input.callbackClaimId,
        result: {
          status: 'FAILED',
          failureCategory: retryable
            ? 'INFRASTRUCTURE_FAILED'
            : 'POLICY_REJECTED',
          safeSummary:
            input.failure === 'lease-lost'
              ? 'Worker lost the conversation claim before GitHub Actions dispatch'
              : retryable
                ? 'The execution environment was unavailable and will retry.'
                : 'GitHub Actions rejected the execution dispatch.',
          retryable,
          artifacts: [],
          finishedAt: input.now.toISOString(),
        },
        events: [],
        now: input.now,
      },
      {
        executionId: input.executionId,
        bootstrapFailure: {
          kind: 'dispatch',
          capabilityHash: input.bootstrapCapabilityHash,
        },
      },
    );
  } catch (error) {
    if (error instanceof ExecutionBootstrapClaimed) return { accepted: false };
    throw error;
  }
}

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
        { executionId: execution.id, bootstrapFailure: { kind: 'expired' } },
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
  run?: Pick<
    ExecutionRunIdentity,
    'externalRunId' | 'externalRunAttempt' | 'codeRepositoryId'
  >,
): Promise<ExecutionCallbackResult> {
  return acceptWorkflowCallback(
    prisma,
    input,
    run && {
      externalRunId: run.externalRunId,
      externalRunAttempt: run.externalRunAttempt,
      codeRepositoryId: run.codeRepositoryId,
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
  return acceptCodexQuestionCallback(
    prisma,
    input,
    run,
    callback,
    'Codex smoke',
  );
}

export async function acceptCodexFeishuCallback(
  prisma: PrismaClient,
  input: CodexFeishuCallback & { executionId: string; now?: Date },
  run: ExecutionRunIdentity & { feishu: FeishuExecutionScope },
): Promise<ExecutionCallbackResult> {
  if (run.feishu.office || run.externalRunAttempt !== codexFeishuRunAttempt)
    return { accepted: false };
  const callback = codexFeishuCallbackSchema.parse({
    attemptId: input.attemptId,
    result: input.result,
  });
  return acceptCodexQuestionCallback(
    prisma,
    input,
    run,
    callback,
    'Feishu Codex',
  );
}

export function acceptCodexFeishuOfficeCallback(
  prisma: PrismaClient,
  input: {
    executionId: string;
    attemptId: string;
    now?: Date;
    result: CodexFeishuCallback['result'];
    receiptText?: string;
    officeDeliveryInvocationId?: string;
  },
  run: ExecutionRunIdentity,
) {
  if (!run.feishu?.office || run.externalRunAttempt !== codexFeishuRunAttempt)
    return Promise.resolve({ accepted: false as const });
  return acceptCodexQuestionCallback(
    prisma,
    input,
    run,
    input,
    'Feishu Office',
  );
}

function acceptCodexQuestionCallback(
  prisma: PrismaClient,
  input: {
    executionId: string;
    now?: Date;
    receiptText?: string;
    officeDeliveryInvocationId?: string;
  },
  run: ExecutionRunIdentity,
  callback: CodexSmokeCallback | CodexFeishuCallback,
  label: 'Codex smoke' | 'Feishu Codex' | 'Feishu Office',
): Promise<ExecutionCallbackResult> {
  const now = input.now ?? new Date();
  const failureSummaries = {
    INSTALL_CLI: `${label} failed to install the CLI.`,
    MODEL_SESSION: `${label} failed to prepare its model session.`,
    EXECUTE_CLI: `${label} CLI execution failed.`,
    VALIDATE_ANSWER:
      label === 'Codex smoke'
        ? 'Codex smoke CLI did not return the expected answer and reference.'
        : 'Feishu Codex CLI did not return a deliverable answer.',
  };
  const completed = callback.result.status === 'COMPLETED';
  const safeSummary =
    callback.result.status === 'COMPLETED'
      ? label === 'Feishu Office'
        ? 'Feishu Office execution completed.'
        : `${label} question was answered.`
      : callback.result.status === 'TIMED_OUT'
        ? label === 'Feishu Office'
          ? 'Feishu Office CLI execution timed out.'
          : 'Feishu Codex CLI execution timed out.'
        : failureSummaries[callback.result.failureStage];
  return acceptWorkflowCallback(
    prisma,
    {
      executionId: input.executionId,
      attemptId: callback.attemptId,
      now,
      result: {
        status: callback.result.status,
        failureCategory: completed
          ? undefined
          : callback.result.status === 'TIMED_OUT'
            ? 'TIMEOUT'
            : 'VALIDATION_FAILED',
        safeSummary,
        retryable: callback.result.status === 'TIMED_OUT',
        artifacts: [],
        finishedAt: now.toISOString(),
      },
      events:
        callback.result.status === 'TIMED_OUT'
          ? []
          : [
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
    input.receiptText ??
      (callback.result.status === 'COMPLETED'
        ? callback.result.answerText
        : undefined),
    input.officeDeliveryInvocationId,
  );
}

async function acceptWorkflowCallback(
  prisma: PrismaClient,
  input: ExecutionCallbackByExecutionIdInput,
  run?: ExecutionRunIdentity,
  answerText?: string,
  officeDeliveryInvocationId?: string,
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
      bootstrapUsedAt: run?.feishu ? { not: null } : undefined,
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
    rejectCancellation: Boolean(run?.feishu),
    officeDeliveryInvocationId,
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
  const { bootstrapFailure } = options;
  const claimExpiry =
    bootstrapFailure?.kind === 'expired'
      ? undefined
      : options.expiredCallback
        ? {
            equals: options.expiredCallback.expiresAt,
            lte: options.expiredCallback.cutoff,
          }
        : { gt: now };
  const unclaimedBootstrap = bootstrapFailure
    ? {
        externalRunId: null,
        bootstrapUsedAt: null,
        ...(bootstrapFailure.kind === 'expired'
          ? { bootstrapExpiresAt: { lte: now } }
          : {
              externalRunAttempt: null,
              bootstrapCapabilityHash: bootstrapFailure.capabilityHash,
            }),
      }
    : undefined;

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
        ...unclaimedBootstrap,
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
        capabilityId: true,
      },
    });

    if (!execution) return { accepted: false };

    const attempt = await transaction.jobAttempt.findUniqueOrThrow({
      where: { id: execution.attemptId },
      select: { jobId: true, number: true },
    });
    // TIMEOUT is retryable in the wire schema. After a bound callback is
    // lost, however, we cannot prove the first run had no side effects.
    const retryable =
      result.retryable &&
      !options.expiredCallback &&
      execution.capabilityId !== codexSmokeCapabilityId &&
      !isFeishuCodexCapability(execution.capabilityId);
    const mayRetry =
      retryable &&
      (execution.capabilityId === null ||
        execution.capabilityId === 'repository.change-pr.v1') &&
      attempt.number <= maximumAutomaticRetries;
    let cancellationRequested = false;
    if (options.rejectCancellation || mayRetry) {
      // Cancellation takes the Job row lock before writing its intent.
      // A code failure eligible for retry must not use a pre-lock observation.
      const activeJobs = await transaction.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Job" WHERE "id" = ${attempt.jobId}
          AND "status" = 'RUNNING' AND "currentAttemptNumber" = ${attempt.number}
        FOR UPDATE
      `;
      if (!activeJobs.length) return { accepted: false };
      cancellationRequested = Boolean(
        await transaction.executionCancellationRequest.findUnique({
          where: { executionId: execution.id },
          select: { id: true },
        }),
      );
      if (options.rejectCancellation && cancellationRequested)
        return { accepted: false };
    }
    if (
      options.rejectCancellation &&
      execution.capabilityId === codexFeishuOfficeCapabilityId
    ) {
      const runningWrite = await transaction.larkToolOperation.findFirst({
        where: { state: 'CLAIMED', invocation: { job: { id: attempt.jobId } } },
        select: { id: true },
      });
      if (runningWrite) return { accepted: false };
    }
    const retryScheduled = mayRetry && !cancellationRequested;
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

    if (options.officeDeliveryInvocationId) {
      const delivery = await transaction.larkMessage.updateMany({
        where: {
          invocationId: options.officeDeliveryInvocationId,
          kind: 'CODEX_FEISHU_OFFICE',
          invocation: { job: { id: attempt.jobId } },
          finalReply: 'PENDING',
        },
        data: { finalReply: 'CLAIMED', finalReplyAt: now },
      });
      if (delivery.count !== 1)
        throw new Error('Office delivery claim is unavailable');
    }

    if (unclaimedBootstrap) {
      // Compete on the same Execution row as consumeExecutionBootstrapCapability.
      // A concurrent bootstrap invalidates this predicate and rolls back the
      // Job transition before the claim, retry or release can be committed.
      const retired = await transaction.execution.updateMany({
        where: {
          id: execution.id,
          attemptId: input.attemptId,
          status: 'RUNNING',
          ...unclaimedBootstrap,
        },
        data: { bootstrapCapabilityHash: null, bootstrapUsedAt: now },
      });
      if (retired.count !== 1) throw new ExecutionBootstrapClaimed();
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
        retryable,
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
    if (options.expiredCallback) {
      await recordMissingExecutionResult(
        transaction,
        options.expiredCallback.binding,
        result.status,
        now,
      );
    }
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
  capabilityId?: Prisma.ExecutionWhereInput['capabilityId'],
): Promise<ExpiredExecutionCallback[]> {
  return findExpiredBoundCallbacks(prisma, now, { capabilityId });
}

async function findExpiredBoundCallbacks(
  prisma: PrismaClient,
  now: Date,
  scope: Prisma.ExecutionWhereInput,
): Promise<ExpiredExecutionCallback[]> {
  const executions = await prisma.execution.findMany({
    where: {
      status: 'RUNNING',
      externalRunId: { not: null },
      AND: [executionBindingWhere, scope],
      callbackClaim: { usedAt: null, expiresAt: { lte: now } },
      attempt: {
        status: AttemptStatus.RUNNING,
        job: { status: JobStatus.RUNNING, cancelledAt: null },
      },
    },
    select: {
      ...executionBindingSelect,
      callbackClaim: { select: { expiresAt: true } },
    },
    orderBy: [{ callbackClaim: { expiresAt: 'asc' } }, { id: 'asc' }],
    take: 100,
  });
  return executions.flatMap(({ callbackClaim, ...binding }) => {
    if (
      !binding.externalRunId ||
      !callbackClaim ||
      binding.attempt.number !== binding.attempt.job.currentAttemptNumber
    )
      return [];
    return [
      {
        binding,
        executionId: binding.id,
        attemptId: binding.attemptId,
        externalRunId: binding.externalRunId,
        externalRunAttempt: binding.externalRunAttempt,
        capabilityId: binding.capabilityId,
        callbackExpiresAt: callbackClaim.expiresAt,
      },
    ];
  });
}

export async function getActiveBoundExecutions(
  prisma: PrismaClient,
  now = new Date(),
): Promise<ActiveBoundExecution[]> {
  const executions = await prisma.execution.findMany({
    where: {
      status: ExecutionStatus.RUNNING,
      externalRunId: { not: null },
      // Renew only while a callback or a read-only recovery is still possible.
      // In particular, never renew an overdue run waiting for a later batch.
      callbackClaim: {
        usedAt: null,
        expiresAt: { gt: reconciliationCutoff(now) },
      },
      attempt: {
        status: 'RUNNING',
        job: { status: 'RUNNING', cancelledAt: null },
      },
    },
    select: {
      id: true,
      attempt: {
        select: {
          jobId: true,
          number: true,
          job: {
            select: {
              currentAttemptNumber: true,
              conversationKey: true,
              invocation: { select: { actorId: true } },
            },
          },
        },
      },
    },
  });
  return executions.flatMap(({ id, attempt }) =>
    attempt.number === attempt.job.currentAttemptNumber
      ? [
          {
            executionId: id,
            attemptNumber: attempt.number,
            conversationKey: attempt.job.conversationKey,
            jobId: attempt.jobId,
            actorId: attempt.job.invocation.actorId,
          },
        ]
      : [],
  );
}

export async function acceptExpiredExecutionCallback(
  prisma: PrismaClient,
  execution: ExpiredExecutionCallback,
  result: ExecutionResult,
  now = new Date(),
  expiredClaimCutoff = now,
): Promise<ExecutionCallbackResult> {
  if (result.status === 'COMPLETED') return { accepted: false };
  const callbackClaim = await prisma.executionCallbackClaim.findFirst({
    where: {
      executionId: execution.executionId,
      usedAt: null,
      expiresAt: {
        equals: execution.callbackExpiresAt,
        lte: expiredClaimCutoff,
      },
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
      capabilityWhere: observedExecutionWhere(execution.binding),
      expiredCallback: {
        binding: execution.binding,
        expiresAt: execution.callbackExpiresAt,
        cutoff: expiredClaimCutoff,
      },
    },
  );
}

const questionScope: Prisma.ExecutionWhereInput = {
  capabilityId: {
    in: [
      codexSmokeCapabilityId,
      codexFeishuCapabilityId,
      codexFeishuOfficeCapabilityId,
    ],
  },
};

export function settleOverdueCodexQuestionExecutions(
  prisma: PrismaClient,
  now = new Date(),
): Promise<string[]> {
  return settleOverdueExecutions(prisma, now, questionScope);
}

export function settleOverdueBoundExecutions(
  prisma: PrismaClient,
  now = new Date(),
): Promise<string[]> {
  return settleOverdueExecutions(prisma, now, {
    OR: [
      questionScope,
      codeExecutionCapabilityWhere,
      {
        capabilityId: 'repository.analyze.v1',
        attempt: {
          job: {
            capabilityId: 'repository.analyze.v1',
            planConfirmation: { is: null },
            repositoryAnalysis: {
              is: {
                finishedAt: null,
                resultStatus: null,
                reportEncrypted: null,
              },
            },
            invocation: {
              source: 'FEISHU',
              anchor: 'MESSAGE',
              githubAutomationRequest: { is: null },
              larkMessage: { is: { kind: 'REPOSITORY_ANALYSIS' } },
            },
          },
        },
      },
    ],
  });
}

function reconciliationCutoff(now: Date): Date {
  return new Date(now.getTime() - executionReconciliationGraceMilliseconds);
}

async function settleOverdueExecutions(
  prisma: PrismaClient,
  now: Date,
  scope: Prisma.ExecutionWhereInput,
): Promise<string[]> {
  const cutoff = reconciliationCutoff(now);
  const executions = await findExpiredBoundCallbacks(prisma, cutoff, scope);
  const settled: string[] = [];
  for (const execution of executions) {
    const result = await acceptExpiredExecutionCallback(
      prisma,
      execution,
      {
        status: 'TIMED_OUT',
        failureCategory: 'TIMEOUT',
        safeSummary:
          execution.capabilityId === codexSmokeCapabilityId
            ? 'Codex smoke timed out locally without a callback or confirmed terminal GitHub status.'
            : isFeishuCodexCapability(execution.capabilityId)
              ? 'Feishu Codex timed out locally without a callback or confirmed terminal GitHub status.'
              : execution.capabilityId === 'repository.analyze.v1'
                ? 'Repository analysis timed out locally without a callback or confirmed terminal GitHub status.'
                : 'Code task timed out locally without a callback or confirmed terminal GitHub status.',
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

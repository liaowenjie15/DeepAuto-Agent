import { isDeepStrictEqual } from 'node:util';
import {
  claimExecutionCancellationDispatch,
  type ExecutionBinding,
  ExecutionStatus,
  failExecutionCancellation,
  getExecutionCancellationControl,
  getExecutionConversationReleaseControl,
  type PrismaClient,
  recordExecutionCancellationAttempt,
  recordExecutionCancellationReconciliationFailure,
  recordExternalExecutionTerminalStatus,
} from '@deepauto/db';
import { isRetryableGitHubRequestError } from '@deepauto/github';
import type { ExecutorExecutionStatus } from '@deepauto/runner-manager';
import type IORedis from 'ioredis';
import { releaseGitHubActionsExecutionConversation } from './execute-job';
import type { ExecutionRouter } from './execution-router';

const defaultMaximumReconciliationAttempts = 5;

export type ExecutionCancellationControlInput = {
  outboxEventId: string;
  maximumReconciliationAttempts?: number;
};

export type ExecutionCancellationControlDependencies = {
  prisma: PrismaClient;
  redis: IORedis;
  router: Pick<ExecutionRouter, 'forControl'>;
  now?: () => Date;
};

export type ExecutionCancellationControlResult = {
  status: 'retry' | 'completed' | 'failed' | 'skipped';
};

function assertMaximumReconciliationAttempts(value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      'Maximum reconciliation attempts must be a positive integer',
    );
  }
}

function terminalStatusForExecutorState(
  state: ExecutorExecutionStatus['state'],
):
  | typeof ExecutionStatus.COMPLETED
  | typeof ExecutionStatus.FAILED
  | typeof ExecutionStatus.CANCELLED
  | typeof ExecutionStatus.TIMED_OUT
  | undefined {
  if (state === 'completed') return ExecutionStatus.COMPLETED;
  if (state === 'failed') return ExecutionStatus.FAILED;
  if (state === 'cancelled') return ExecutionStatus.CANCELLED;
  if (state === 'timed_out') return ExecutionStatus.TIMED_OUT;
  return undefined;
}

async function finalizeExternalTerminalState(
  binding: ExecutionBinding,
  status: Exclude<ReturnType<typeof terminalStatusForExecutorState>, undefined>,
  dependencies: ExecutionCancellationControlDependencies,
  now: Date,
): Promise<ExecutionCancellationControlResult> {
  const accepted = await recordExternalExecutionTerminalStatus(
    dependencies.prisma,
    {
      executionId: binding.id,
      binding,
      status,
      reason: `GitHub Actions status reconciliation observed ${status}`,
      now,
    },
  );
  return { status: accepted ? 'completed' : 'skipped' };
}

async function processExecutionConversationReleaseControl(
  input: ExecutionCancellationControlInput,
  dependencies: ExecutionCancellationControlDependencies,
): Promise<ExecutionCancellationControlResult | null> {
  const control = await getExecutionConversationReleaseControl(
    dependencies.prisma,
    input.outboxEventId,
  );
  if (!control) return null;

  try {
    await releaseGitHubActionsExecutionConversation(
      control.executionId,
      dependencies,
    );
    return { status: 'completed' };
  } catch {
    return { status: 'retry' };
  }
}

async function failAfterExhaustedReconciliation(
  cancellationRequestId: string,
  executionId: string,
  dependencies: ExecutionCancellationControlDependencies,
  now: Date,
): Promise<ExecutionCancellationControlResult> {
  await recordExecutionCancellationReconciliationFailure(dependencies.prisma, {
    cancellationRequestId,
    executionId,
    reason:
      'GitHub Actions cancellation reconciliation exceeded its attempt limit',
    now,
  });
  return { status: 'failed' };
}

async function handleExecutionControlError(
  control: NonNullable<
    Awaited<ReturnType<typeof getExecutionCancellationControl>>
  >,
  current: ExecutorExecutionStatus | undefined,
  error: unknown,
  maximumReconciliationAttempts: number,
  dependencies: ExecutionCancellationControlDependencies,
  now: Date,
): Promise<ExecutionCancellationControlResult> {
  const reason = isRetryableGitHubRequestError(error)
    ? 'GITHUB_CONTROL_TEMPORARILY_UNAVAILABLE'
    : 'GITHUB_CONTROL_REJECTED';
  const recorded = await recordExecutionCancellationAttempt(
    dependencies.prisma,
    {
      cancellationRequestId: control.cancellationRequestId,
      executionId: control.executionId,
      expected: control,
      status: control.status,
      externalRunId: current?.externalRunId,
      externalUrl: current?.externalUrl,
      lastError: reason,
      now,
    },
  );
  if (!recorded) return { status: 'skipped' };

  if (!isRetryableGitHubRequestError(error)) {
    await failExecutionCancellation(dependencies.prisma, {
      cancellationRequestId: control.cancellationRequestId,
      executionId: control.executionId,
      reason,
      now,
    });
    return { status: 'failed' };
  }
  if (control.attemptCount + 1 >= maximumReconciliationAttempts) {
    return failAfterExhaustedReconciliation(
      control.cancellationRequestId,
      control.executionId,
      dependencies,
      now,
    );
  }
  return { status: 'retry' };
}

export async function processExecutionCancellationControl(
  input: ExecutionCancellationControlInput,
  dependencies: ExecutionCancellationControlDependencies,
): Promise<ExecutionCancellationControlResult> {
  if (!input.outboxEventId || typeof input.outboxEventId !== 'string')
    return { status: 'skipped' };
  const maximumReconciliationAttempts =
    input.maximumReconciliationAttempts ?? defaultMaximumReconciliationAttempts;
  assertMaximumReconciliationAttempts(maximumReconciliationAttempts);

  const control = await getExecutionCancellationControl(
    dependencies.prisma,
    input.outboxEventId,
  );
  if (!control) return { status: 'skipped' };

  const now = dependencies.now?.() ?? new Date();
  // No Run is discoverable from an outbox ID. The cancellation intent blocks
  // bootstrap, and the independent unclaimed-execution sweep owns expiry.
  if (control.externalRunId === null) return { status: 'skipped' };
  const route = dependencies.router.forControl(control.binding);
  if (!route) {
    await failExecutionCancellation(dependencies.prisma, {
      cancellationRequestId: control.cancellationRequestId,
      executionId: control.executionId,
      reason: 'INVALID_EXECUTION_BINDING',
      now,
    });
    return { status: 'failed' };
  }
  const request = {
    executionId: control.executionId,
    externalRunId: control.externalRunId,
    externalRunAttempt: control.binding.externalRunAttempt ?? undefined,
  };
  let current: ExecutorExecutionStatus;
  try {
    current = await route.executor.getStatus(request);
    if (current.externalRunId !== control.externalRunId)
      throw new Error('INVALID_RUN_IDENTITY');
  } catch (error) {
    return handleExecutionControlError(
      control,
      undefined,
      error,
      maximumReconciliationAttempts,
      dependencies,
      now,
    );
  }

  const terminalStatus = terminalStatusForExecutorState(current.state);
  if (terminalStatus) {
    const recorded = await recordExecutionCancellationAttempt(
      dependencies.prisma,
      {
        cancellationRequestId: control.cancellationRequestId,
        executionId: control.executionId,
        expected: control,
        status: control.status,
        externalRunId: current.externalRunId,
        externalUrl: current.externalUrl,
        lastError: null,
        now,
      },
    );
    if (!recorded) return { status: 'skipped' };
    return finalizeExternalTerminalState(
      control.binding,
      terminalStatus,
      dependencies,
      now,
    );
  }

  if (
    control.status === 'DISPATCHED' ||
    (current.state !== 'queued' && current.state !== 'running')
  ) {
    const recorded = await recordExecutionCancellationAttempt(
      dependencies.prisma,
      {
        cancellationRequestId: control.cancellationRequestId,
        executionId: control.executionId,
        expected: control,
        status: control.status,
        externalRunId: current.externalRunId,
        externalUrl: current.externalUrl,
        lastError: null,
        now,
      },
    );
    if (!recorded) return { status: 'skipped' };
    if (control.attemptCount + 1 >= maximumReconciliationAttempts) {
      return failAfterExhaustedReconciliation(
        control.cancellationRequestId,
        control.executionId,
        dependencies,
        now,
      );
    }
    return { status: 'retry' };
  }

  // A callback or a competing consumer may have settled this Attempt during
  // the provider lookup. Never reuse a stale request to cancel its successor.
  const active = await getExecutionCancellationControl(
    dependencies.prisma,
    input.outboxEventId,
  );
  if (
    !active ||
    active.status !== 'REQUESTED' ||
    active.attemptCount !== control.attemptCount ||
    active.cancellationRequestId !== control.cancellationRequestId ||
    !isDeepStrictEqual(active.binding, control.binding)
  )
    return { status: 'skipped' };

  // The adapter rechecks the Run before it can cancel. Claim the side effect
  // after that last read, with no transaction held during either HTTP call.
  const expected = { ...control };
  let claiming = false;
  let superseded = false;
  let cancellation: ExecutorExecutionStatus;
  try {
    cancellation = await route.executor.cancel(request, async () => {
      claiming = true;
      const claimed = await claimExecutionCancellationDispatch(
        dependencies.prisma,
        control,
        now,
      );
      claiming = false;
      if (claimed) expected.status = 'DISPATCHED';
      else superseded = true;
      return claimed;
    });
    if (superseded) return { status: 'skipped' };
    if (cancellation.externalRunId !== control.externalRunId)
      throw new Error('INVALID_RUN_IDENTITY');
  } catch (error) {
    if (claiming) throw error;
    return handleExecutionControlError(
      expected,
      current,
      error,
      maximumReconciliationAttempts,
      dependencies,
      now,
    );
  }

  const cancellationTerminalStatus = terminalStatusForExecutorState(
    cancellation.state,
  );
  const recorded = await recordExecutionCancellationAttempt(
    dependencies.prisma,
    {
      cancellationRequestId: control.cancellationRequestId,
      executionId: control.executionId,
      expected,
      status: cancellation.state === 'cancelling' ? 'DISPATCHED' : 'REQUESTED',
      externalRunId: cancellation.externalRunId ?? current.externalRunId,
      externalUrl: cancellation.externalUrl ?? current.externalUrl,
      lastError: null,
      now,
    },
  );
  if (!recorded) return { status: 'skipped' };
  if (cancellationTerminalStatus) {
    return finalizeExternalTerminalState(
      control.binding,
      cancellationTerminalStatus,
      dependencies,
      now,
    );
  }
  if (control.attemptCount + 1 >= maximumReconciliationAttempts) {
    return failAfterExhaustedReconciliation(
      control.cancellationRequestId,
      control.executionId,
      dependencies,
      now,
    );
  }
  return { status: 'retry' };
}

export async function processExecutionControl(
  input: ExecutionCancellationControlInput,
  dependencies: ExecutionCancellationControlDependencies,
): Promise<ExecutionCancellationControlResult> {
  if (!input.outboxEventId || typeof input.outboxEventId !== 'string')
    return { status: 'skipped' };
  const releaseResult = await processExecutionConversationReleaseControl(
    input,
    dependencies,
  );
  if (releaseResult) return releaseResult;
  return processExecutionCancellationControl(input, dependencies);
}

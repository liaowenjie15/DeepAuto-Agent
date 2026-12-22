import { isDeepStrictEqual } from 'node:util';
import {
  type CancellationQueuePosition,
  cancellationDispatchMode,
  claimExecutionCancellationDispatch,
  confirmExecutionCancellationDispatch,
  type ExecutionBinding,
  type ExecutionCancellationControl,
  ExecutionStatus,
  failExecutionCancellation,
  getExecutionCancellationControl,
  getExecutionConversationReleaseControl,
  type PrismaClient,
  recordCancellationObservation,
  recordExternalExecutionTerminalStatus,
} from '@deepauto/db';
import { isRetryableGitHubRequestError } from '@deepauto/github';
import type { ExecutorExecutionStatus } from '@deepauto/runner-manager';
import type IORedis from 'ioredis';
import { releaseGitHubActionsExecutionConversation } from './execute-job';
import type { ExecutionRouter } from './execution-router';

const defaultMaximumReconciliationAttempts = 5;

class CancellationSuperseded extends Error {}

export type ExecutionCancellationControlInput = {
  outboxEventId: string;
  maximumReconciliationAttempts?: number;
};

export type ExecutionCancellationControlDependencies = {
  prisma: PrismaClient;
  redis: IORedis;
  router: Pick<ExecutionRouter, 'forControl'>;
  controlLease?: CancellationQueuePosition & {
    isCurrent: () => Promise<boolean>;
  };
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

async function recordObservation(
  control: ExecutionCancellationControl,
  current: ExecutorExecutionStatus | undefined,
  maximumReconciliationAttempts: number,
  dependencies: ExecutionCancellationControlDependencies,
  now: Date,
  options: {
    outcome?: 'ACKNOWLEDGED' | 'SEND_STARTED' | 'ABORTED';
    error?:
      | 'GITHUB_CONTROL_TEMPORARILY_UNAVAILABLE'
      | 'GITHUB_CONTROL_REJECTED';
  } = {},
): Promise<ExecutionCancellationControlResult> {
  const terminal =
    !options.error && current
      ? terminalStatusForExecutorState(current.state)
      : undefined;
  const result = await recordCancellationObservation(dependencies.prisma, {
    cancellationRequestId: control.cancellationRequestId,
    executionId: control.executionId,
    expected: control,
    status: control.status,
    externalRunId: current?.externalRunId,
    externalUrl: current?.externalUrl,
    lastError: options.error ?? null,
    outcome: options.outcome,
    rejected: options.error === 'GITHUB_CONTROL_REJECTED',
    maximumReconciliationAttempts: terminal
      ? undefined
      : maximumReconciliationAttempts,
    now,
  });
  if (result !== 'recorded') return { status: result };
  if (terminal)
    return finalizeExternalTerminalState(
      control.binding,
      terminal,
      dependencies,
      now,
    );
  return { status: 'retry' };
}

async function handleExecutionControlError(
  control: ExecutionCancellationControl,
  current: ExecutorExecutionStatus | undefined,
  error: unknown,
  maximumReconciliationAttempts: number,
  dependencies: ExecutionCancellationControlDependencies,
  now: Date,
  ownsDispatch = false,
): Promise<ExecutionCancellationControlResult> {
  if (
    dependencies.controlLease &&
    !(await dependencies.controlLease.isCurrent())
  )
    return { status: 'skipped' };
  return recordObservation(
    control,
    current,
    maximumReconciliationAttempts,
    dependencies,
    now,
    {
      error: isRetryableGitHubRequestError(error)
        ? 'GITHUB_CONTROL_TEMPORARILY_UNAVAILABLE'
        : 'GITHUB_CONTROL_REJECTED',
      outcome: ownsDispatch
        ? control.dispatchPhase === 'SEND_STARTED'
          ? 'SEND_STARTED'
          : 'ABORTED'
        : undefined,
    },
  );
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
  const { controlLease } = dependencies;
  const mode = cancellationDispatchMode(control, controlLease);
  if (mode === 'skip' || (controlLease && !(await controlLease.isCurrent())))
    return { status: 'skipped' };
  const observingReservation =
    control.dispatchPhase === 'RESERVED' && mode === 'observe';
  const route = dependencies.router.forControl(control.binding);
  if (!route) {
    if (observingReservation) return { status: 'skipped' };
    const failed = await failExecutionCancellation(
      dependencies.prisma,
      control,
      'INVALID_EXECUTION_BINDING',
      now,
    );
    return { status: failed ? 'failed' : 'skipped' };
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
    // A duplicate reader cannot fail the sender's in-flight reservation.
    if (observingReservation) return { status: 'skipped' };
    return handleExecutionControlError(
      control,
      undefined,
      error,
      maximumReconciliationAttempts,
      dependencies,
      now,
    );
  }

  if (
    mode === 'observe' ||
    (current.state !== 'queued' && current.state !== 'running')
  ) {
    // Leave the last slot to the active sender. An observer must not exhaust
    // a live intent while the sender is waiting for authorization.
    if (
      observingReservation &&
      !terminalStatusForExecutorState(current.state) &&
      control.attemptCount + 1 >= maximumReconciliationAttempts
    )
      return { status: 'skipped' };
    return recordObservation(
      control,
      current,
      maximumReconciliationAttempts,
      dependencies,
      now,
    );
  }

  // A callback or a competing consumer may have settled this Attempt during
  // the provider lookup. Never reuse a stale request to cancel its successor.
  const active = await getExecutionCancellationControl(
    dependencies.prisma,
    input.outboxEventId,
  );
  if (
    !active ||
    active.status !== control.status ||
    cancellationDispatchMode(active, controlLease) !== mode ||
    (mode === 'claim' && active.attemptCount !== control.attemptCount) ||
    active.cancellationRequestId !== control.cancellationRequestId ||
    active.requestedByActorId !== control.requestedByActorId ||
    !isDeepStrictEqual(active.binding, control.binding)
  )
    return { status: 'skipped' };

  // Reserve a single sender after the adapter checks the latest Run. The
  // controller must revalidate the reservation after write authorization
  // and its own remote read, immediately before it sends the cancellation.
  let expected = control;
  let ownsDispatch = false;
  let checkingOwnership = false;
  let cancellation: ExecutorExecutionStatus;
  try {
    cancellation = await route.executor.cancel(
      request,
      async () => {
        checkingOwnership = true;
        if (controlLease && !(await controlLease.isCurrent()))
          throw new CancellationSuperseded();
        const claimed = await claimExecutionCancellationDispatch(
          dependencies.prisma,
          control,
          now,
          controlLease,
        );
        checkingOwnership = false;
        if (!claimed) throw new CancellationSuperseded();
        expected = claimed;
        ownsDispatch = true;
        return true;
      },
      async () => {
        checkingOwnership = true;
        if (
          !ownsDispatch ||
          (controlLease && !(await controlLease.isCurrent()))
        )
          throw new CancellationSuperseded();
        const active = await confirmExecutionCancellationDispatch(
          dependencies.prisma,
          expected,
          controlLease,
        );
        checkingOwnership = false;
        if (!active) throw new CancellationSuperseded();
        expected = { ...expected, dispatchPhase: 'SEND_STARTED' };
      },
    );
    if (cancellation.externalRunId !== control.externalRunId)
      throw new Error('INVALID_RUN_IDENTITY');
  } catch (error) {
    if (error instanceof CancellationSuperseded) return { status: 'skipped' };
    if (checkingOwnership) throw error;
    return handleExecutionControlError(
      expected,
      current,
      error,
      maximumReconciliationAttempts,
      dependencies,
      now,
      ownsDispatch,
    );
  }

  return recordObservation(
    expected,
    {
      ...cancellation,
      externalUrl: cancellation.externalUrl ?? current.externalUrl,
    },
    maximumReconciliationAttempts,
    dependencies,
    now,
    { outcome: ownsDispatch ? 'ACKNOWLEDGED' : undefined },
  );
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

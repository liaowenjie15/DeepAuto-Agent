import { createHash } from 'node:crypto';
import {
  codexFeishuNativeCapabilityId,
  isFeishuQuestionCapability,
} from '@deepauto/contracts';
import {
  type ExecutionBinding,
  executionBindingSelect,
  observedExecutionWhere,
  recordMissingExecutionResult,
} from './execution-binding';
import { executionBindingWhere } from './execution-service';
import {
  AttemptStatus,
  type ExecutionCancellationDispatchPhase,
  ExecutionCancellationRequestStatus,
  ExecutionStatus,
  JobStatus,
  OutboxEventKind,
  type PrismaClient,
} from './generated/prisma/client';
import { settleCodeTask } from './lark-code-supplement';
import { settleLarkCodexSupplements } from './lark-codex-supplement';
import { settleNativeDelivery } from './lark-native';

export type ExternalExecutionTerminalStatus =
  | typeof ExecutionStatus.COMPLETED
  | typeof ExecutionStatus.FAILED
  | typeof ExecutionStatus.CANCELLED
  | typeof ExecutionStatus.TIMED_OUT;

export type ExecutionCancellationControl = {
  binding: ExecutionBinding;
  outboxEventId: string;
  cancellationRequestId: string;
  requestedByActorId: string;
  executionId: string;
  attemptCount: number;
  dispatchPhase: ExecutionCancellationDispatchPhase | null;
  dispatchBindingHash: string | null;
  dispatchStallCount: number | null;
  externalRunId: bigint | null;
  externalUrl: string | null;
  status:
    | typeof ExecutionCancellationRequestStatus.REQUESTED
    | typeof ExecutionCancellationRequestStatus.DISPATCHED;
};

export type CancellationQueuePosition = {
  queue: string;
  stalledCount: number;
};

export type ExecutionConversationReleaseControl = {
  executionId: string;
  conversationKey: string;
};

export type RecordExecutionCancellationAttemptInput = {
  cancellationRequestId: string;
  executionId: string;
  expected?: ExecutionCancellationControl;
  status?:
    | typeof ExecutionCancellationRequestStatus.REQUESTED
    | typeof ExecutionCancellationRequestStatus.DISPATCHED;
  externalRunId?: bigint;
  externalUrl?: string;
  lastError?: string | null;
  now?: Date;
};

export async function getExecutionCancellationControl(
  prisma: PrismaClient,
  outboxEventId: string,
): Promise<ExecutionCancellationControl | null> {
  const outboxEvent = await prisma.outboxEvent.findFirst({
    where: { id: outboxEventId, kind: OutboxEventKind.EXECUTION_CANCEL },
    select: { jobId: true, queueSequence: true },
  });
  if (!outboxEvent) return null;

  const cancellationRequest =
    await prisma.executionCancellationRequest.findFirst({
      where: {
        status: {
          in: [
            ExecutionCancellationRequestStatus.REQUESTED,
            ExecutionCancellationRequestStatus.DISPATCHED,
          ],
        },
        execution: {
          status: ExecutionStatus.RUNNING,
          AND: [executionBindingWhere],
          attempt: {
            jobId: outboxEvent.jobId,
            number: outboxEvent.queueSequence,
            status: AttemptStatus.RUNNING,
            job: {
              status: JobStatus.RUNNING,
              cancelledAt: null,
              currentAttemptNumber: outboxEvent.queueSequence,
            },
          },
        },
      },
      select: {
        id: true,
        requestedByActorId: true,
        executionId: true,
        attemptCount: true,
        dispatchPhase: true,
        dispatchBindingHash: true,
        dispatchStallCount: true,
        status: true,
        execution: { select: { ...executionBindingSelect, externalUrl: true } },
      },
    });
  if (!cancellationRequest) return null;
  if (
    cancellationRequest.status !==
      ExecutionCancellationRequestStatus.REQUESTED &&
    cancellationRequest.status !== ExecutionCancellationRequestStatus.DISPATCHED
  ) {
    return null;
  }

  const { externalUrl, ...binding } = cancellationRequest.execution;
  return {
    binding,
    outboxEventId,
    cancellationRequestId: cancellationRequest.id,
    requestedByActorId: cancellationRequest.requestedByActorId,
    executionId: cancellationRequest.executionId,
    attemptCount: cancellationRequest.attemptCount,
    dispatchPhase: cancellationRequest.dispatchPhase,
    dispatchBindingHash: cancellationRequest.dispatchBindingHash,
    dispatchStallCount: cancellationRequest.dispatchStallCount,
    externalRunId: cancellationRequest.execution.externalRunId,
    externalUrl,
    status: cancellationRequest.status,
  };
}

export async function getExecutionConversationReleaseControl(
  prisma: PrismaClient,
  outboxEventId: string,
): Promise<ExecutionConversationReleaseControl | null> {
  const outboxEvent = await prisma.outboxEvent.findFirst({
    where: {
      id: outboxEventId,
      kind: OutboxEventKind.EXECUTION_CONVERSATION_RELEASE,
    },
    select: { jobId: true, queueSequence: true },
  });
  if (!outboxEvent) return null;

  const attempt = await prisma.jobAttempt.findFirst({
    where: {
      jobId: outboxEvent.jobId,
      number: outboxEvent.queueSequence,
      execution: {
        status: {
          in: [
            ExecutionStatus.COMPLETED,
            ExecutionStatus.FAILED,
            ExecutionStatus.CANCELLED,
            ExecutionStatus.TIMED_OUT,
          ],
        },
      },
    },
    select: {
      execution: { select: { id: true } },
      job: { select: { conversationKey: true } },
    },
  });
  if (!attempt?.execution) return null;

  return {
    executionId: attempt.execution.id,
    conversationKey: attempt.job.conversationKey,
  };
}

// Bind a reservation to the server-loaded target and the queue, never to a
// BullMQ lock token. Observation counts, URLs and timestamps can change while
// the provider authorizes the write. JSON policy key order has no meaning.
function dispatchBindingHash(
  control: ExecutionCancellationControl,
  position?: CancellationQueuePosition,
) {
  const snapshot = [
    control.outboxEventId,
    control.cancellationRequestId,
    control.requestedByActorId,
    position?.queue ?? null,
    control.binding,
  ];
  const canonical = JSON.stringify(snapshot, (_key, value) => {
    if (typeof value === 'bigint') return value.toString();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    }
    return value;
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function dispatchWhere(control: ExecutionCancellationControl) {
  return {
    id: control.cancellationRequestId,
    executionId: control.executionId,
    requestedByActorId: control.requestedByActorId,
    status: control.status,
    dispatchPhase: control.dispatchPhase,
    dispatchBindingHash: control.dispatchBindingHash,
    dispatchStallCount: control.dispatchStallCount,
  };
}

// A legacy DISPATCHED request has no proof that a POST was never attempted.
// For new reservations check the original binding even before a read: an
// observation for a different attempt cannot settle this cancellation.
export function cancellationDispatchMode(
  control: ExecutionCancellationControl,
  position?: CancellationQueuePosition,
): 'claim' | 'recover' | 'observe' | 'skip' {
  if (
    position &&
    (!position.queue ||
      !Number.isSafeInteger(position.stalledCount) ||
      position.stalledCount < 0 ||
      position.stalledCount > 2_147_483_647)
  )
    return 'skip';
  if (control.dispatchPhase === null) {
    if (
      control.dispatchBindingHash !== null ||
      control.dispatchStallCount !== null
    )
      return 'skip';
    return control.status === 'REQUESTED' ? 'claim' : 'observe';
  }
  const queued = control.dispatchStallCount !== null;
  if (
    control.status !== 'DISPATCHED' ||
    (queued && !position) ||
    control.dispatchBindingHash !==
      dispatchBindingHash(control, queued ? position : undefined)
  )
    return 'skip';

  // Regular redeliveries and reconciliation delays do not increase the
  // BullMQ stall counter. Only a recovered, still-unsent reservation can move.
  if (position && control.dispatchStallCount !== null) {
    if (position.stalledCount < control.dispatchStallCount) return 'skip';
    if (
      control.dispatchPhase === 'RESERVED' &&
      position.stalledCount > control.dispatchStallCount
    )
      return 'recover';
  }
  return 'observe';
}

export async function claimExecutionCancellationDispatch(
  prisma: PrismaClient,
  control: ExecutionCancellationControl,
  now: Date,
  position?: CancellationQueuePosition,
): Promise<ExecutionCancellationControl | null> {
  const mode = cancellationDispatchMode(control, position);
  if (
    !control.externalRunId ||
    control.binding.externalRunId !== control.externalRunId ||
    control.binding.id !== control.executionId ||
    !control.binding.externalRunAttempt ||
    (mode !== 'claim' && mode !== 'recover')
  )
    return null;

  const reservation = {
    status: 'DISPATCHED' as const,
    dispatchPhase: 'RESERVED' as const,
    dispatchBindingHash: dispatchBindingHash(control, position),
    dispatchStallCount: position?.stalledCount ?? null,
  };
  const claimed = await prisma.executionCancellationRequest.updateMany({
    where: {
      ...dispatchWhere(control),
      attemptCount:
        control.status === 'REQUESTED' ? control.attemptCount : undefined,
      execution: {
        ...observedExecutionWhere(control.binding),
        callbackClaim: { usedAt: null },
      },
    },
    data: { ...reservation, lastAttemptAt: now },
  });
  return claimed.count === 1 ? { ...control, ...reservation } : null;
}

// The last local check consumes the right to send, even if the worker dies
// before receiving a response. A concurrent takeover must win the same row.
// Lock the Job first, as for callbacks. No HTTP takes place in this transaction.
export async function confirmExecutionCancellationDispatch(
  prisma: PrismaClient,
  control: ExecutionCancellationControl,
  position?: CancellationQueuePosition,
): Promise<boolean> {
  const { binding } = control;
  if (
    control.status !== 'DISPATCHED' ||
    control.dispatchPhase !== 'RESERVED' ||
    control.dispatchStallCount !== (position?.stalledCount ?? null) ||
    control.dispatchBindingHash !== dispatchBindingHash(control, position) ||
    !control.externalRunId ||
    binding.externalRunId !== control.externalRunId ||
    binding.id !== control.executionId ||
    !binding.externalRunAttempt
  )
    return false;
  return prisma.$transaction(async (tx) => {
    const current = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Job"
      WHERE "id" = ${binding.attempt.job.id}
        AND "currentAttemptNumber" = ${binding.attempt.number}
        AND "status" = 'RUNNING' AND "cancelledAt" IS NULL
      FOR UPDATE
    `;
    if (current.length !== 1) return false;
    const where = {
      ...dispatchWhere(control),
      execution: {
        ...observedExecutionWhere(binding),
        callbackClaim: { usedAt: null },
      },
    };
    const request = await tx.executionCancellationRequest.findFirst({
      where,
      select: { id: true },
    });
    if (!request) return false;
    const consumed = await tx.executionCancellationRequest.updateMany({
      where,
      data: { dispatchPhase: 'SEND_STARTED' },
    });
    return consumed.count === 1;
  });
}

type CancellationObservation = RecordExecutionCancellationAttemptInput & {
  outcome?: 'ACKNOWLEDGED' | 'SEND_STARTED' | 'ABORTED';
  // Rejections stop immediately. Only non-terminal, retryable observations
  // have a budget, and only their exhaustion produces an audit event.
  rejected?: boolean;
  maximumReconciliationAttempts?: number;
};

class StaleCancellationObservation extends Error {}

type CancellationObservationResult = 'recorded' | 'failed' | 'skipped';

export async function recordExecutionCancellationAttempt(
  prisma: PrismaClient,
  input: RecordExecutionCancellationAttemptInput,
): Promise<boolean> {
  return (await recordCancellationObservation(prisma, input)) !== 'skipped';
}

export async function recordCancellationObservation(
  prisma: PrismaClient,
  input: CancellationObservation,
): Promise<CancellationObservationResult> {
  const { expected, outcome, maximumReconciliationAttempts: limit } = input;
  if (
    expected &&
    (expected.cancellationRequestId !== input.cancellationRequestId ||
      expected.executionId !== input.executionId ||
      expected.binding.id !== input.executionId ||
      (input.status !== undefined && input.status !== expected.status) ||
      (input.externalRunId !== undefined &&
        input.externalRunId !== expected.externalRunId))
  )
    return 'skipped';
  if (
    outcome &&
    (expected?.status !== 'DISPATCHED' ||
      expected.dispatchPhase !==
        (outcome === 'ABORTED' ? 'RESERVED' : 'SEND_STARTED'))
  )
    return 'skipped';
  if ((limit !== undefined || input.rejected) && !expected) return 'skipped';

  const now = input.now ?? new Date();
  try {
    return await prisma.$transaction<CancellationObservationResult>(
      async (transaction) => {
        if (input.externalRunId !== undefined) {
          const execution = await transaction.execution.updateMany({
            where: {
              id: input.executionId,
              status: ExecutionStatus.RUNNING,
              AND: expected
                ? [observedExecutionWhere(expected.binding)]
                : undefined,
              OR: [
                { externalRunId: null },
                { externalRunId: input.externalRunId },
              ],
            },
            data: {
              externalRunId: input.externalRunId,
              externalUrl: input.externalUrl,
            },
          });
          if (execution.count !== 1) return 'skipped';
        }

        // Observers compete on their observed count. The one sender records a
        // result against its reservation, even if a reader advanced the count.
        const [updated] =
          await transaction.executionCancellationRequest.updateManyAndReturn({
            where: expected
              ? {
                  ...dispatchWhere(expected),
                  attemptCount: outcome ? undefined : expected.attemptCount,
                  execution: observedExecutionWhere(expected.binding),
                }
              : {
                  id: input.cancellationRequestId,
                  executionId: input.executionId,
                  dispatchPhase: null,
                  // A legacy observation cannot reopen an uncertain send.
                  status:
                    input.status === 'REQUESTED'
                      ? 'REQUESTED'
                      : { in: ['REQUESTED', 'DISPATCHED'] },
                },
            data: {
              status: input.rejected ? 'FAILED' : input.status,
              dispatchPhase: outcome,
              attemptCount: { increment: 1 },
              lastAttemptAt: now,
              lastError: input.lastError,
            },
            select: { id: true, attemptCount: true, requestedByActorId: true },
          });
        if (!updated) throw new StaleCancellationObservation();
        if (input.rejected) return 'failed';
        if (!expected || limit === undefined || updated.attemptCount < limit)
          return 'recorded';

        // This transaction still holds the exact request row locked by the
        // conditional update. Never publish the last count without the failure
        // and its audit, or let a delayed failure affect a later reservation.
        const reason =
          'GitHub Actions cancellation reconciliation exceeded its attempt limit';
        await transaction.executionCancellationRequest.update({
          where: { id: updated.id, executionId: input.executionId },
          data: { status: 'FAILED', lastError: reason },
        });
        const { attempt } = expected.binding;
        await transaction.auditEvent.create({
          data: {
            workspaceId: attempt.job.invocation.workspaceId,
            actorId: updated.requestedByActorId,
            jobId: attempt.jobId,
            attemptId: attempt.id,
            action: 'execution_cancellation_reconciliation_exhausted',
            metadata: {
              executionId: input.executionId,
              attemptCount: updated.attemptCount,
              reason,
            },
          },
        });
        return 'failed';
      },
    );
  } catch (error) {
    // Also roll back the execution URL update made by the stale observer.
    if (error instanceof StaleCancellationObservation) return 'skipped';
    throw error;
  }
}

export async function failExecutionCancellation(
  prisma: PrismaClient,
  control: ExecutionCancellationControl,
  reason: string,
  now: Date,
): Promise<boolean> {
  const failed = await prisma.executionCancellationRequest.updateMany({
    where: {
      ...dispatchWhere(control),
      attemptCount: control.attemptCount,
      execution: observedExecutionWhere(control.binding),
    },
    data: {
      status: ExecutionCancellationRequestStatus.FAILED,
      lastError: reason,
      lastAttemptAt: now,
    },
  });
  return failed.count === 1;
}

export async function recordExternalExecutionTerminalStatus(
  prisma: PrismaClient,
  input: {
    executionId: string;
    status: ExternalExecutionTerminalStatus;
    binding?: ExecutionBinding;
    reason: string;
    now?: Date;
  },
): Promise<boolean> {
  // A green workflow is never proof of a valid result. Leave the claim
  // available for its callback or for the independent expiry reconciler.
  if (input.status === ExecutionStatus.COMPLETED) return false;
  const cancelled = input.status === ExecutionStatus.CANCELLED;
  const now = input.now ?? new Date();
  return prisma.$transaction(async (transaction) => {
    const execution = await transaction.execution.findFirst({
      where: {
        id: input.executionId,
        status: ExecutionStatus.RUNNING,
        callbackClaim: { usedAt: null },
        AND: input.binding
          ? [observedExecutionWhere(input.binding)]
          : undefined,
      },
      select: {
        id: true,
        attemptId: true,
        capabilityId: true,
        codeBindingId: true,
      },
    });
    if (!execution) return false;

    const attempt = await transaction.jobAttempt.findUniqueOrThrow({
      where: { id: execution.attemptId },
      select: { jobId: true, number: true },
    });
    const job = await transaction.job.updateMany({
      where: {
        id: attempt.jobId,
        status: JobStatus.RUNNING,
        currentAttemptNumber: attempt.number,
      },
      data: {
        status: cancelled ? JobStatus.CANCELLED : JobStatus.FAILED,
        cancelledAt: cancelled ? now : undefined,
      },
    });
    if (job.count !== 1) return false;

    if (execution.codeBindingId)
      await settleCodeTask(transaction, execution.id);
    if (
      execution.capabilityId === codexFeishuNativeCapabilityId &&
      !(await settleNativeDelivery(transaction, attempt.jobId, now))
    )
      throw new Error('NATIVE_CONTROL_LOST');
    if (isFeishuQuestionCapability(execution.capabilityId))
      await settleLarkCodexSupplements(transaction, execution.id, 'reconciled');

    const updatedAttempt = await transaction.jobAttempt.updateMany({
      where: { id: execution.attemptId, status: AttemptStatus.RUNNING },
      data: {
        status: cancelled ? AttemptStatus.CANCELLED : AttemptStatus.FAILED,
        finishedAt: now,
      },
    });
    if (updatedAttempt.count !== 1) {
      throw new Error('A claimed Job attempt is no longer running');
    }

    await transaction.execution.update({
      where: { id: execution.id },
      data: { status: input.status, reason: input.reason, finishedAt: now },
    });
    const consumed = await transaction.executionCallbackClaim.updateMany({
      where: { executionId: execution.id, usedAt: null },
      data: { usedAt: now },
    });
    if (consumed.count !== 1)
      throw new Error('A claimed execution callback is no longer available');
    if (input.binding) {
      await recordMissingExecutionResult(
        transaction,
        input.binding,
        input.status,
        now,
      );
    }
    await transaction.executionCancellationRequest.updateMany({
      where: { executionId: execution.id },
      data: {
        status:
          input.status === ExecutionStatus.CANCELLED
            ? ExecutionCancellationRequestStatus.COMPLETED
            : ExecutionCancellationRequestStatus.SUPERSEDED,
      },
    });
    await transaction.outboxEvent.create({
      data: {
        jobId: attempt.jobId,
        kind: OutboxEventKind.EXECUTION_CONVERSATION_RELEASE,
        queueSequence: attempt.number,
        dedupeKey: `execution:${execution.id}:conversation-release`,
      },
    });
    return true;
  });
}

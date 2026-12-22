import type { ExecutionControlQueueData } from '@deepauto/db';
import { DelayedError, type Processor } from 'bullmq';
import {
  type ExecutionCancellationControlDependencies,
  type ExecutionCancellationControlResult,
  processExecutionControl,
} from './execution-control';

const defaultReconciliationDelayMilliseconds = 5_000;
// Same lease as the default BullMQ Worker used by the control runtime.
const controlLeaseMilliseconds = 30_000;

type ProcessExecutionControl = typeof processExecutionControl;

export type ExecutionControlQueueProcessorOptions = {
  reconciliationDelayMilliseconds?: number;
  maximumReconciliationAttempts?: number;
  now?: () => number;
};

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

export function createExecutionControlQueueProcessor(
  options: ExecutionControlQueueProcessorOptions,
  dependencies: ExecutionCancellationControlDependencies,
  process = processExecutionControl as ProcessExecutionControl,
): Processor<
  ExecutionControlQueueData,
  ExecutionCancellationControlResult,
  'execution-control'
> {
  const reconciliationDelayMilliseconds =
    options.reconciliationDelayMilliseconds ??
    defaultReconciliationDelayMilliseconds;
  assertPositiveInteger(
    reconciliationDelayMilliseconds,
    'Reconciliation delay',
  );
  const now = options.now ?? Date.now;

  return async (job, token) => {
    const { outboxEventId } = job.data;
    const result = await process(
      {
        outboxEventId,
        maximumReconciliationAttempts: options.maximumReconciliationAttempts,
      },
      {
        ...dependencies,
        // Only the worker may attest a stall recovery. Never accept owner
        // information from the payload or persist the queue's lock token.
        controlLease: {
          queue: job.queueQualifiedName,
          stalledCount: job.stalledCounter,
          isCurrent: async () =>
            !!token &&
            token !== '0' &&
            job.id === `execution-control-${outboxEventId}` &&
            job.name === 'execution-control' &&
            (await job.extendLock(token, controlLeaseMilliseconds)) === 1,
        },
      },
    );
    if (result.status !== 'retry') return result;

    await job.moveToDelayed(now() + reconciliationDelayMilliseconds, token);
    throw new DelayedError(
      'GitHub Actions execution control is awaiting reconciliation',
    );
  };
}

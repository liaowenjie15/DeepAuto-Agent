import { expect, test } from 'bun:test';
import { DelayedError } from 'bullmq';
import { createExecutionControlQueueProcessor } from '../../src/execution-control-queue-processor';

test('delays an unresolved cancellation control event for reconciliation', async () => {
  const movedTo: Array<{ timestamp: number; token: string | undefined }> = [];
  const processor = createExecutionControlQueueProcessor(
    { reconciliationDelayMilliseconds: 500, now: () => 1_000 },
    {} as never,
    async () => ({ status: 'retry' }),
  );
  const job = {
    data: { outboxEventId: 'outbox-1' },
    moveToDelayed: async (timestamp: number, token?: string) => {
      movedTo.push({ timestamp, token });
    },
  };

  await expect(processor(job as never, 'worker-token')).rejects.toBeInstanceOf(
    DelayedError,
  );
  expect(movedTo).toEqual([{ timestamp: 1_500, token: 'worker-token' }]);
});

test('does not delay a terminal control result', async () => {
  let moved = false;
  const result = { status: 'completed' as const };
  const processor = createExecutionControlQueueProcessor(
    {},
    {} as never,
    async () => result,
  );
  const job = {
    data: { outboxEventId: 'outbox-1' },
    moveToDelayed: async () => {
      moved = true;
    },
  };

  await expect(processor(job as never)).resolves.toEqual(result);
  expect(moved).toBe(false);
});

test('P2-PR-07 only the live BullMQ delivery can attest a recovered lease', async () => {
  const lease = crypto.randomUUID();
  let held = true;
  let renewals = 0;
  const job = {
    name: 'execution-control',
    id: 'execution-control-event',
    queueQualifiedName: 'bull:control',
    stalledCounter: 1,
    data: { outboxEventId: 'event', stalledCount: 99, queue: 'other' },
    async extendLock(value: string, duration: number) {
      renewals++;
      expect(duration).toBe(30_000);
      return held && value === lease ? 1 : 0;
    },
  };
  const processor = createExecutionControlQueueProcessor(
    {},
    {} as never,
    async (input, { controlLease }) => {
      expect(input).toEqual({
        outboxEventId: 'event',
        maximumReconciliationAttempts: undefined,
      });
      expect(controlLease?.queue).toBe('bull:control');
      expect(controlLease?.stalledCount).toBe(1);
      return {
        status: (await controlLease?.isCurrent()) ? 'completed' : 'skipped',
      };
    },
  );
  expect((await processor(job as never, lease)).status).toBe('completed');
  held = false;
  expect((await processor(job as never, lease)).status).toBe('skipped');
  held = true;
  expect((await processor(job as never)).status).toBe('skipped');
  job.id = 'execution-control-other';
  expect((await processor(job as never, lease)).status).toBe('skipped');
  expect(renewals).toBe(2);
});

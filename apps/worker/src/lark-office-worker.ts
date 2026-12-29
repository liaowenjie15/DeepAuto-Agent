import { createHash, randomUUID } from 'node:crypto';
import { officeRunLimits as limits } from '@deepauto/contracts';
import {
  claimOfficeRun,
  failOfficeRun,
  heartbeatOfficeRun,
  listOfficeWakes,
  liveOfficeLeases,
  OfficeAuditUnavailable,
  OfficeBudgetExhausted,
  type OfficeFailure,
  type OfficeLease,
  OfficeLeaseLost,
  type OfficeWake,
  type PrismaClient,
  sweepOfficeRuns,
} from '@deepauto/db';
import type { FeishuClient } from '@deepauto/lark';
import { Queue, Worker } from 'bullmq';
import type IORedis from 'ioredis';
import { z } from 'zod';
import type { LarkChatConfiguration } from './lark-chat-agent';
import {
  OfficeModelFailure,
  OfficeModelUncertain,
  OfficeRateLimit,
} from './lark-office-agent';
import { executeOfficeRead } from './lark-office-runtime';
import {
  OfficeAuthorizationUnavailable,
  OfficeIdentityChanged,
  type OfficeServices,
} from './lark-office-search';

const wakeSchema = z.strictObject({
  messageId: z.string().min(1).max(128),
  generation: z.number().int().min(1).max(3),
});
type Active = { lease: OfficeLease; abort: AbortController };

function reason(error: unknown, signal: AbortSignal): OfficeFailure {
  if (error instanceof OfficeRateLimit) return 'TRANSIENT';
  if (error instanceof OfficeModelFailure) return 'MODEL';
  if (error instanceof OfficeModelUncertain) return 'UNCERTAIN';
  if (error instanceof OfficeAuthorizationUnavailable) return 'AUTHORIZATION';
  if (error instanceof OfficeAuditUnavailable) return 'AUDIT';
  if (error instanceof OfficeIdentityChanged) return 'IDENTITY';
  if (error instanceof OfficeBudgetExhausted) return 'BUDGET';
  if (error instanceof OfficeLeaseLost) return 'LOST';
  if (signal.aborted && signal.reason === 'control') return 'AUTH_CHANGED';
  if (
    signal.aborted ||
    (error instanceof Error && error.name === 'TimeoutError')
  )
    return 'TIMEOUT';
  return 'UNAVAILABLE';
}

export async function processOfficeWake(
  db: PrismaClient,
  config: LarkChatConfiguration,
  services: OfficeServices,
  client: Pick<FeishuClient, 'reply'>,
  wake: OfficeWake,
  active = new Map<string, Active>(),
) {
  const leaseOwner = randomUUID();
  const run = await claimOfficeRun(db, config, wake, leaseOwner);
  if (!run) return;
  const { request } = run;
  const abort = new AbortController();
  const signal = AbortSignal.any([
    abort.signal,
    AbortSignal.timeout(
      Math.max(0, request.lease.deadlineAt.getTime() - Date.now()),
    ),
  ]);
  active.set(leaseOwner, { lease: request.lease, abort });
  let renewing = false;
  const timer = setInterval(async () => {
    if (renewing || signal.aborted) return;
    renewing = true;
    try {
      if (!(await heartbeatOfficeRun(db, request))) abort.abort('control');
    } catch {
      abort.abort('ownership');
    } finally {
      renewing = false;
    }
  }, limits.heartbeatMs);
  try {
    await executeOfficeRead(db, config, services, client, run, signal);
  } catch (error) {
    // 续约无法确认或进程关闭时，移交给租约扫描，原执行者不再写回。
    if (!['shutdown', 'ownership'].includes(signal.reason))
      await failOfficeRun(
        db,
        request,
        reason(error, signal),
        error instanceof OfficeRateLimit ? error.retryAfter : undefined,
      );
    throw error;
  } finally {
    clearInterval(timer);
    active.delete(leaseOwner);
  }
}

export function startLarkOfficeWorker(
  db: PrismaClient,
  config: LarkChatConfiguration,
  services: OfficeServices,
  client: FeishuClient,
  connection: IORedis,
) {
  const suffix = createHash('sha256')
    .update(
      JSON.stringify([config.workspaceId, config.appId, config.tenantKey]),
    )
    .digest('hex')
    .slice(0, 24);
  const name = `deepauto-office-${suffix}`;
  const queue = new Queue<OfficeWake>(name, { connection });
  const active = new Map<string, Active>();
  let closed = false;
  const warn = (stage: string) => console.warn('办公任务处理异常', stage);
  const worker = new Worker<OfficeWake>(
    name,
    async (job) => {
      const wake = wakeSchema.safeParse(job.data);
      if (
        closed ||
        !wake.success ||
        job.id !== `${wake.data.messageId}-${wake.data.generation}`
      )
        return;
      try {
        await processOfficeWake(
          db,
          config,
          services,
          client,
          wake.data,
          active,
        );
      } catch {
        // BullMQ 异常内容会落入 Redis。业务失败已单独结算，只上报固定类别。
        throw new Error('Office execution stopped');
      }
    },
    { connection, concurrency: limits.workerConcurrency, maxStalledCount: 0 },
  );
  worker.on('error', () => warn('consumer'));
  queue.on('error', () => warn('publisher'));
  function repeat(interval: number, label: string, fn: () => Promise<void>) {
    let running: Promise<void> | undefined;
    const tick = () => {
      if (closed || running) return;
      running = fn()
        .catch(() => warn(label))
        .finally(() => {
          running = undefined;
        });
    };
    const timer = setInterval(tick, interval);
    tick();
    return {
      tick,
      stop() {
        clearInterval(timer);
        return running;
      },
    };
  }
  const publish = repeat(limits.rescanMs, 'wakeup', async () => {
    const wakes = await listOfficeWakes(db, config);
    if (wakes.length)
      await queue.addBulk(
        wakes.map((data) => ({
          name: 'office',
          data,
          opts: {
            jobId: `${data.messageId}-${data.generation}`,
            attempts: 1,
            removeOnComplete: true,
            removeOnFail: true,
          },
        })),
      );
  });
  const sweep = repeat(limits.rescanMs, 'sweep', () =>
    sweepOfficeRuns(db, config),
  );
  const controls = repeat(limits.controlMs, 'control', async () => {
    const entries = [...active.values()];
    if (!entries.length) return;
    try {
      const live = await liveOfficeLeases(
        db,
        config,
        entries.map((a) => a.lease),
      );
      for (const { lease, abort } of entries)
        if (!live.has(lease.leaseOwner)) abort.abort('control');
    } catch (error) {
      for (const a of entries) a.abort.abort('ownership');
      throw error;
    }
  });
  return {
    wake: publish.tick,
    async close() {
      if (closed) return;
      closed = true;
      const pending = [publish.stop(), sweep.stop(), controls.stop()];
      const drain = setTimeout(() => {
        for (const a of active.values()) a.abort.abort('shutdown');
      }, 3_000);
      try {
        await Promise.all([worker.close(), ...pending]);
      } finally {
        clearTimeout(drain);
        await queue.close();
      }
    },
  };
}

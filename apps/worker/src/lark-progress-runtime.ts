import {
  claimLarkNotification,
  createNextLarkNotification,
  executionBindingSelect,
  executionBindingWhere,
  finishLarkNotification,
  type LarkProgressScope,
  markStaleLarkNotificationsUnknown,
  observedExecutionWhere,
  type PrismaClient,
} from '@deepauto/db';
import type { FeishuClient } from '@deepauto/lark';
import type { ExecutionRouter } from './execution-router';

export function startLarkProgressRuntime(
  prisma: PrismaClient,
  scope: LarkProgressScope,
  client: FeishuClient,
  router: Pick<ExecutionRouter, 'forBoundExecution'>,
) {
  let stopped = false;
  let active: Promise<void> | undefined;
  const startedAt = new Date();
  async function tick() {
    if (stopped || active) return;
    active = (async () => {
      await markStaleLarkNotificationsUnknown(
        prisma,
        scope,
        new Date(Date.now() - 10 * 60_000),
      );
      // A restarted process must observe the real bound run before asserting it
      // is active. This read never retries a task or changes its terminal result.
      const executions = await prisma.execution.findMany({
        where: {
          status: 'RUNNING',
          externalRunId: { not: null },
          AND: [executionBindingWhere],
          attempt: {
            job: {
              invocation: {
                workspaceId: scope.workspaceId,
                source: 'FEISHU',
                larkMessage: { appId: scope.appId, tenantKey: scope.tenantKey },
              },
            },
          },
          OR: [
            { remoteObservedAt: null },
            {
              remoteObservedAt: {
                lt: new Date(
                  Math.max(startedAt.getTime(), Date.now() - 60_000),
                ),
              },
            },
          ],
        },
        orderBy: [
          { remoteObservedAt: { sort: 'asc', nulls: 'first' } },
          { id: 'asc' },
        ],
        take: 5,
        select: executionBindingSelect,
      });
      for (const execution of executions) {
        let remoteActive = false;
        try {
          const route = router.forBoundExecution(execution);
          if (!route || !execution.externalRunId)
            throw new Error('INVALID_EXECUTION_BINDING');
          const status = await route.executor.getStatus({
            executionId: execution.id,
            externalRunId: execution.externalRunId,
            externalRunAttempt: execution.externalRunAttempt ?? undefined,
          });
          remoteActive =
            status.externalRunId === execution.externalRunId &&
            ['queued', 'running', 'cancelling'].includes(status.state);
        } catch {
          /* No claim of activity when reconciliation fails. */
        }
        await prisma.execution.updateMany({
          where: observedExecutionWhere(execution),
          data: { remoteObservedAt: new Date(), remoteActive },
        });
      }
      await createNextLarkNotification(prisma, scope);
      const notification = await claimLarkNotification(prisma, scope);
      if (!notification) return;
      let providerMessageId: string | undefined;
      try {
        providerMessageId = await client.reply(
          notification.anchor,
          notification.text,
          `lark-progress:${notification.id}`,
        );
      } catch {
        // A timeout may have been accepted by the provider. Do not replay.
      } finally {
        await finishLarkNotification(prisma, scope, {
          id: notification.id,
          providerMessageId,
        });
      }
    })();
    try {
      await active;
    } finally {
      active = undefined;
    }
  }
  const timer = setInterval(() => {
    void tick().catch(() => undefined);
  }, 5_000);
  void tick().catch(() => undefined);
  return {
    async close() {
      stopped = true;
      clearInterval(timer);
      await active?.catch(() => undefined);
    },
  };
}

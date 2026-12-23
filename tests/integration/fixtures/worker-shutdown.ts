import { runWorker } from '../../../apps/worker/src/main';
import { startWorkerRuntime } from '../../../apps/worker/src/worker-bootstrap';
import {
  createPrismaClient,
  getTestEnvironment,
  type PrismaClient,
} from '../../../packages/db/src';
import { observeOfflineWebSocket } from '../../../packages/lark/tests/helpers/offline-websocket';

// Only the synthetic terminal Job's release is eligible. No dispatch,
// reconciliation of unrelated executions or review publication is permitted.
const environment = getTestEnvironment();
const workspaceId = process.env.LARK_WORKSPACE_ID;
if (!workspaceId || !/^local-actions-[0-9a-f-]{36}-\d+$/.test(workspaceId))
  throw new Error('Missing isolated Worker fixture');

observeOfflineWebSocket();
runWorker((configuration) => {
  if (
    configuration.DEEPAUTO_EXECUTION_QUEUE_NAME !== `${workspaceId}-execute` ||
    configuration.DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME !==
      `${workspaceId}-control`
  )
    throw new Error('Unexpected Worker queues');

  let polledMessages = false;
  const prisma = createPrismaClient(environment.databaseUrl).$extends({
    query: {
      larkMessage: {
        async findMany({ args, query }) {
          polledMessages = true;
          args.where = {
            AND: [args.where ?? {}, { invocation: { workspaceId } }],
          };
          return query(args);
        },
      },
      outboxEvent: {
        async findMany({ args, query }) {
          args.where = {
            AND: [
              args.where ?? {},
              {
                kind: 'EXECUTION_CONVERSATION_RELEASE',
                job: { status: 'COMPLETED', invocation: { workspaceId } },
              },
            ],
          };
          return query(args);
        },
      },
      execution: {
        async findMany() {
          return [];
        },
      },
      prReviewExecution: {
        async findFirst() {
          return null;
        },
        async findMany() {
          return [];
        },
      },
    },
  }) as unknown as PrismaClient;
  const runtime = startWorkerRuntime(configuration, { prisma });
  return {
    async close() {
      console.log('closing');
      await runtime.close();
      if (!polledMessages) throw new Error('Missing Feishu delivery lifecycle');
      console.log('closed');
    },
  };
});

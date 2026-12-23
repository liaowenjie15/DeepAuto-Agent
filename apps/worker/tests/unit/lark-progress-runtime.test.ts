import { expect, mock, test } from 'bun:test';
import { startLarkProgressRuntime } from '../../src/lark-progress-runtime';

test('notification timeouts persist UNKNOWN without consuming finalReply or repeating task execution', async () => {
  const updates: unknown[] = [];
  const tx = {
    $queryRaw: mock(async () => [{ id: 'notification' }]),
    larkNotification: {
      count: mock(async () => 0),
      findUniqueOrThrow: mock(async () => ({
        id: 'notification',
        kind: 'CHAT_WAITING',
        version: '1',
        message: {
          id: 'message',
          publicTaskId: 'T_public',
          appId: 'app',
          tenantKey: 'tenant',
          chatId: 'chat',
          messageId: 'provider-message',
          senderOpenId: 'ou-self',
          chatType: 'P2P',
          processingState: 'CLAIMED',
          invocation: {
            actorId: 'member',
            conversationKey: 'conversation',
            job: null,
          },
        },
      })),
      update: mock(async () => undefined),
    },
    larkMessage: {
      findUniqueOrThrow: mock(async () => ({
        publicTaskId: 'T_public',
        processingState: 'CLAIMED',
        createdAt: new Date(),
        cancelledAt: null,
        invocation: { job: null },
      })),
    },
    workspaceMember: { findFirst: mock(async () => ({ id: 'member' })) },
    larkProgressPreference: { findUnique: mock(async () => null) },
  };
  const prisma = {
    execution: { findMany: mock(async () => []) },
    larkNotification: {
      updateMany: mock(async (input: unknown) => {
        updates.push(input);
        return { count: 1 };
      }),
    },
    $transaction: mock(
      async (operation: (input: unknown) => Promise<unknown>) => operation(tx),
    ),
  };
  const client = {
    reply: mock(async () => {
      throw new Error('timeout');
    }),
    close: mock(),
  };
  const executor = { getStatus: mock() };
  const router = { forBoundExecution: mock(() => ({ executor })) };
  const runtime = startLarkProgressRuntime(
    prisma as never,
    {
      appId: 'app',
      tenantKey: 'tenant',
      workspaceId: 'workspace',
      allowedGroupChatIds: [],
      enabled: false,
    },
    client as never,
    router as never,
  );
  await runtime.close();
  expect(client.reply).toHaveBeenCalledTimes(1);
  expect(updates).toContainEqual(
    expect.objectContaining({
      data: expect.objectContaining({ state: 'UNKNOWN' }),
    }),
  );
  expect(client.close).not.toHaveBeenCalled();
  expect(router.forBoundExecution).not.toHaveBeenCalled();
  expect(executor.getStatus).not.toHaveBeenCalled();
});

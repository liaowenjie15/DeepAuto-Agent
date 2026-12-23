import { expect, mock, test } from 'bun:test';
import {
  type LarkTaskControlRuntimeDependencies,
  startLarkTaskControlRuntime,
} from '../../src/lark-task-control-runtime';

const configuration = {
  appId: 'test-app',
  tenantKey: 'test-tenant',
  workspaceId: 'workspace',
  repository: 'deepauto/test',
  repositoryId: '42',
  allowedGroupChatIds: [],
  cipher: {
    encrypt: (value: string) => value,
    decrypt: (value: string) => value,
  },
};

function dependencies(): LarkTaskControlRuntimeDependencies {
  return {
    claimNextLarkTaskControl: mock(async () => null),
    processLarkTaskControl: mock(async () => undefined),
    claimLarkDelivery: mock(async () => null),
    finishLarkDelivery: mock(async () => undefined),
    markStaleLarkDeliveriesUnknown: mock(async () => undefined),
    markStaleLarkMessagesUnknown: mock(async () => 0),
  };
}

test('a blocked query lane does not block the independent cancellation lane', async () => {
  const deps = dependencies();
  let releaseQuery!: () => void;
  const queryBlocked = new Promise<void>((resolve) => {
    releaseQuery = resolve;
  });
  let cancelled!: () => void;
  const cancelProcessed = new Promise<void>((resolve) => {
    cancelled = resolve;
  });
  deps.claimNextLarkTaskControl = mock(async (_prisma, input) => {
    if (input.lane === 'query') await queryBlocked;
    return input.lane;
  });
  deps.processLarkTaskControl = mock(async (_prisma, _configuration, id) => {
    if (id === 'cancel') cancelled();
  });
  const client = { close: mock() };
  const runtime = startLarkTaskControlRuntime(
    {
      larkMessage: { findMany: mock(async () => []) },
    } as never,
    configuration,
    client as never,
    deps,
  );
  try {
    await cancelProcessed;
    expect(deps.processLarkTaskControl).toHaveBeenCalledWith(
      expect.anything(),
      configuration,
      'cancel',
    );
  } finally {
    releaseQuery();
    await runtime.close();
  }
  expect(client.close).not.toHaveBeenCalled();
});

test('a delivery failure becomes UNKNOWN without repeating the persisted cancellation', async () => {
  const deps = dependencies();
  const anchor = {
    appId: 'test-app',
    tenantKey: 'test-tenant',
    chatId: 'chat',
    messageId: 'message',
  };
  deps.claimLarkDelivery = mock(async () => anchor);
  const client = {
    reply: mock(async () => {
      throw new Error('provider response unknown');
    }),
    close: mock(),
  };
  const prisma = {
    larkMessage: {
      findMany: mock(
        async (query: { where: { taskControl: { action: unknown } } }) =>
          query.where.taskControl.action === 'cancel'
            ? [
                {
                  invocationId: 'invocation',
                  senderOpenId: 'ou-self',
                  invocation: { actorId: 'actor' },
                  taskControl: { scope: 'self' },
                  processingState: 'COMPLETED',
                  finalText: '取消已请求，尚未确认停止',
                },
              ]
            : [],
      ),
    },
    workspaceMember: { findFirst: mock(async () => ({ role: 'MEMBER' })) },
  };
  const runtime = startLarkTaskControlRuntime(
    prisma as never,
    configuration,
    client as never,
    deps,
  );
  await runtime.close();
  expect(client.reply).toHaveBeenCalledTimes(1);
  expect(deps.processLarkTaskControl).not.toHaveBeenCalled();
  expect(deps.finishLarkDelivery).toHaveBeenCalledWith(prisma, {
    workspaceId: 'workspace',
    invocationId: 'invocation',
    kind: 'finalReply',
    sent: false,
    replyMessageId: undefined,
  });
});

test('revoked member or downgraded administrator never receives a saved conversation result', async () => {
  for (const member of [null, { role: 'MEMBER' }]) {
    const deps = dependencies();
    const client = { reply: mock(), close: mock() };
    const runtime = startLarkTaskControlRuntime(
      {
        $transaction: mock(async (operation: (tx: unknown) => Promise<void>) =>
          operation({
            larkMessage: { updateMany: mock(async () => ({ count: 1 })) },
            auditEvent: { create: mock() },
          }),
        ),
        larkMessage: {
          findMany: mock(async () => [
            {
              invocationId: 'invocation',
              senderOpenId: 'ou-self',
              invocation: { actorId: 'actor' },
              taskControl: { scope: 'workspace' },
              processingState: 'COMPLETED',
              finalText: 'saved result',
            },
          ]),
        },
        workspaceMember: { findFirst: mock(async () => member) },
      } as never,
      configuration,
      client as never,
      deps,
    );
    await runtime.close();
    expect(deps.claimLarkDelivery).not.toHaveBeenCalled();
    expect(client.reply).not.toHaveBeenCalled();
  }
});

import { expect, mock, test } from 'bun:test';
import type { LarkChatConfiguration } from './lark-chat-agent';
import {
  type LarkChatRuntimeDependencies,
  larkChatFailureCategory,
  startLarkChatRuntime,
} from './lark-chat-runtime';
import { selectLarkReaction } from './lark-reaction';

const anchor = {
  appId: 'cli_test_app',
  tenantKey: 'tenant_test',
  chatId: 'chat-1',
  messageId: 'om_message',
};
const claimLarkDelivery = mock(async () => anchor);
const finishLarkDelivery = mock(async () => undefined);

const dependencies: LarkChatRuntimeDependencies = {
  createFeishuClient: mock(),
  claimRepositoryAnalysisReceipt: mock(async () => null),
  finishRepositoryAnalysisReceipt: mock(),
  claimLarkDelivery,
  claimNextLarkMessage: mock(async () => null),
  finishLarkDelivery,
  finishLarkProcessing: mock(),
  markStaleLarkDeliveriesUnknown: mock(),
  markStaleLarkMessagesUnknown: mock(),
  runLarkChatAgent: mock(),
};

const configuration: LarkChatConfiguration & { repository: string } = {
  appId: 'cli_test_app',
  appSecret: 'test-secret',
  tenantKey: 'tenant_test',
  workspaceId: 'workspace-1',
  repositoryId: 'repository-1',
  repository: 'owner/repository',
  redirectUri: 'https://example.test/callback',
  cipher: {} as LarkChatConfiguration['cipher'],
  responsesUrl: 'https://model.example.test/v1/responses',
  apiKey: 'test-api-key',
  model: 'test-model',
  botResourceTokens: [],
};

test('classifies chat failures without preserving their raw details', () => {
  expect(larkChatFailureCategory(new Error('Lark workspace mismatch'))).toBe(
    'workspace_mismatch',
  );
  expect(
    larkChatFailureCategory(new Error('Lark OAuth token request failed')),
  ).toBe('oauth');
  expect(larkChatFailureCategory(new Error('Lark data request failed'))).toBe(
    'lark_data',
  );
  expect(
    larkChatFailureCategory(new Error('Codex Responses URL is invalid')),
  ).toBe('model_configuration');
  expect(larkChatFailureCategory(new Error('unclassified failure'))).toBe(
    'unexpected',
  );
});

test('delivers a persisted acknowledgement from the Worker', async () => {
  const client = {
    react: mock(async () => undefined),
    reply: mock(),
    start: mock(),
    close: mock(),
  };
  const prisma = {
    larkMessage: {
      findMany: mock(async (query: { where?: { acknowledgement?: string } }) =>
        query.where?.acknowledgement === 'PENDING'
          ? [
              {
                invocationId: 'invocation-1',
                invocation: { workspaceId: 'workspace-1' },
              },
            ]
          : [],
      ),
      findFirst: mock(async () => ({
        senderOpenId: 'ou_user',
        invocation: { actorId: 'member-1' },
      })),
    },
    workspaceMember: { findFirst: mock(async () => ({ id: 'member-1' })) },
  } as never;
  const runtime = startLarkChatRuntime(
    prisma,
    configuration,
    client as never,
    dependencies,
  );

  await runtime.close();

  expect(claimLarkDelivery).toHaveBeenCalledWith(prisma, {
    workspaceId: 'workspace-1',
    invocationId: 'invocation-1',
    kind: 'acknowledgement',
  });
  expect(client.react).toHaveBeenCalledWith(anchor);
  expect(finishLarkDelivery).toHaveBeenCalledWith(prisma, {
    workspaceId: 'workspace-1',
    invocationId: 'invocation-1',
    kind: 'acknowledgement',
    sent: true,
  });
});

test('delivery remains available without a model configuration and never claims model work', async () => {
  const claim = mock(async () => null);
  const generate = mock();
  const client = { close: mock() };
  const prisma = { larkMessage: { findMany: mock(async () => []) } } as never;
  const runtime = startLarkChatRuntime(
    prisma,
    {
      appId: configuration.appId,
      appSecret: configuration.appSecret,
      tenantKey: configuration.tenantKey,
      workspaceId: configuration.workspaceId,
      cipher: configuration.cipher,
      repository: configuration.repository,
    },
    client as never,
    {
      ...dependencies,
      claimNextLarkMessage: claim,
      runLarkChatAgent: generate,
    },
  );
  await runtime.close();
  expect(claim).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledTimes(1);
});

test('uses one contextual reaction for pilot messages and records an uncertain send', async () => {
  const write = mock(async () => {
    throw new Error('Feishu transport interrupted');
  });
  const claim = mock(async () => anchor);
  const finish = mock(async () => {});
  const claimMessage = mock(async () => null);
  const prisma = {
    larkMessage: {
      findMany: mock(async (query: { where: { acknowledgement?: string } }) =>
        query.where.acknowledgement === 'PENDING'
          ? [
              {
                invocationId: 'invocation-1',
                invocation: { workspaceId: 'workspace-1' },
              },
            ]
          : [],
      ),
      findFirst: mock(async () => ({
        senderOpenId: 'ou_user',
        chatType: 'GROUP',
        chatId: anchor.chatId,
        kind: 'CONVERSATION',
        invocation: { actorId: 'member-1' },
      })),
    },
    workspaceMember: { findFirst: mock(async () => ({ id: 'member-1' })) },
    invocation: {
      findFirst: mock(async () => ({ instruction: '太感谢了！' })),
    },
  } as never;
  const runtime = startLarkChatRuntime(
    prisma,
    {
      ...configuration,
      reactionPilotChatId: anchor.chatId,
      allowedGroupChatIds: [anchor.chatId],
    },
    { react: write, close: mock() } as never,
    {
      ...dependencies,
      claimLarkDelivery: claim,
      claimNextLarkMessage: claimMessage,
      finishLarkDelivery: finish,
    },
  );
  await expect(runtime.close()).rejects.toThrow('Feishu transport interrupted');
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(anchor, 'THANKS');
  expect(finish).toHaveBeenCalledWith(
    prisma,
    expect.objectContaining({ kind: 'acknowledgement', sent: false }),
  );
  expect(claimMessage).toHaveBeenCalledWith(
    prisma,
    expect.objectContaining({ workspaceId: 'workspace-1' }),
  );
});

test('removes an inactive sender from the ACK batch without sending a reaction', async () => {
  const updateMany = mock(async (_update: unknown) => ({ count: 1 }));
  const react = mock();
  const prisma = {
    larkMessage: {
      findMany: mock(async (query: { where: { acknowledgement?: string } }) =>
        query.where.acknowledgement === 'PENDING'
          ? [
              {
                invocationId: 'invocation-1',
                invocation: { workspaceId: configuration.workspaceId },
              },
            ]
          : [],
      ),
      findFirst: mock(async () => ({
        senderOpenId: 'ou_inactive',
        kind: 'CHAT',
        chatType: 'GROUP',
        chatId: anchor.chatId,
        invocation: { actorId: 'member-1' },
      })),
      updateMany,
    },
    workspaceMember: { findFirst: mock(async () => null) },
  } as never;
  const runtime = startLarkChatRuntime(
    prisma,
    {
      ...configuration,
      allowedGroupChatIds: [anchor.chatId],
      reactionPilotChatId: anchor.chatId,
      baseCliPilot: {
        profile: 'pilot',
        chatId: anchor.chatId,
        fieldTable: {
          appToken: 'base12345',
          tableId: 'tbl123456',
          url: 'https://example.feishu.cn/base/base12345?table=tbl123456',
        },
      },
    },
    { react, close: mock() } as never,
    dependencies,
  );
  await runtime.close();
  expect(react).not.toHaveBeenCalled();
  expect(updateMany).toHaveBeenCalledWith({
    where: {
      invocationId: 'invocation-1',
      appId: configuration.appId,
      tenantKey: configuration.tenantKey,
      senderOpenId: 'ou_inactive',
      acknowledgement: 'PENDING',
      invocation: {
        workspaceId: configuration.workspaceId,
        actorId: 'member-1',
      },
    },
    data: { acknowledgement: 'SKIPPED', acknowledgementAt: expect.any(Date) },
  });
});

const reactionCases: [string, ReturnType<typeof selectLarkReaction>][] = [
  ['你好！', 'WAVE'],
  ['请帮我建个表，谢谢！', 'OnIt'],
  ['这个表怎么打开？', 'THINKING'],
  ['收到', 'OK'],
  ['谢谢'.repeat(1_024), 'OK'],
];

test.each(
  reactionCases,
)('chooses a local reaction for text %s', (text, emoji) => {
  expect(selectLarkReaction(text)).toBe(emoji);
});

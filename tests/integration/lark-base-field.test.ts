import { afterAll, beforeEach, expect, test } from 'bun:test';
import {
  claimLarkDelivery,
  claimLarkToolWrite,
  claimNextLarkMessage,
  createLarkTokenCipher,
  createOrGetLarkMessage,
  createPrismaClient,
  finishLarkDelivery,
  finishLarkToolWrite,
  getLarkBaseFieldWriteCheckpoint,
  getTestEnvironment,
  larkBaseFieldCreateAction,
} from '../../packages/db/src';

const prisma = createPrismaClient(getTestEnvironment().databaseUrl);
const workspaceId = 'base-field-' + crypto.randomUUID();
const appId = 'pilot-app';
const tenantKey = 'pilot-tenant';
const actorId = workspaceId + '-actor';
const chatId = 'pilot-group';
const senderOpenId = 'ou-pilot-actor';
const cipher = createLarkTokenCipher(Buffer.alloc(32, 12).toString('base64'));
const target = JSON.stringify(['fixtureBase', 'tblFixture', '验收备注']);
const scope = { workspaceId, appId, tenantKey, actorId };
const claimDefaults = {
  ...scope,
  action: larkBaseFieldCreateAction,
  target,
  payload: { name: '验收备注', type: 'text' },
  cipher,
};

async function clearWorkspace() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId } });
  await prisma.invocation.deleteMany({ where: { workspaceId } });
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
}

beforeEach(async () => {
  await clearWorkspace();
  await prisma.workspace.create({
    data: {
      id: workspaceId,
      members: {
        create: { id: actorId, larkOpenId: senderOpenId, role: 'OPERATOR' },
      },
    },
  });
});

afterAll(async () => {
  await clearWorkspace();
  await prisma.$disconnect();
});

async function queuedMessage() {
  const messageId = crypto.randomUUID();
  const conversationKey = `feishu:${appId}:${tenantKey}:${chatId}:${messageId}`;
  const { invocationId } = await createOrGetLarkMessage(prisma, {
    authorized: {
      source: 'feishu',
      workspaceId,
      actorId,
      memberRole: 'OPERATOR',
      conversationKey,
      anchor: messageId,
      instruction: '新增文本字段',
      sourceEventId: messageId,
      receivedAt: new Date().toISOString(),
    },
    anchor: { appId, tenantKey, chatId, messageId },
    senderOpenId,
    chatType: 'group',
  });
  return {
    ...claimDefaults,
    invocationId,
    group: { chatId, senderOpenId, conversationKey },
  };
}

async function claimedMessage() {
  const message = await queuedMessage();
  await prisma.larkMessage.update({
    where: { invocationId: message.invocationId },
    data: { processingState: 'CLAIMED', processingStartedAt: new Date() },
  });
  return message;
}

test.each([
  true,
  false,
])('waits for the pilot reaction attempt before claiming message processing (sent: %s)', async (sent) => {
  const message = await queuedMessage();
  const worker = { ...scope, reactionFirstChatId: chatId };
  const acknowledgement = {
    workspaceId,
    invocationId: message.invocationId,
    kind: 'acknowledgement' as const,
  };
  expect(await claimNextLarkMessage(prisma, worker)).toBeNull();
  expect(await claimLarkDelivery(prisma, acknowledgement)).not.toBeNull();
  expect(await claimNextLarkMessage(prisma, worker)).toBeNull();
  await finishLarkDelivery(prisma, { ...acknowledgement, sent });
  expect(await claimNextLarkMessage(prisma, worker)).toMatchObject({
    invocationId: message.invocationId,
  });
});

test('permits only one same-name field claim across two invocations with the same read checkpoint', async () => {
  const first = await claimedMessage();
  const second = await claimedMessage();
  const checkpoint = await getLarkBaseFieldWriteCheckpoint(
    prisma,
    scope,
    target,
  );
  expect(checkpoint).toBeNull();
  const claims = await Promise.all([
    claimLarkToolWrite(prisma, { ...first, previousFieldWriteId: null }),
    claimLarkToolWrite(prisma, { ...second, previousFieldWriteId: null }),
  ]);
  const claimed = claims.filter((result) => result !== null);
  expect(claimed).toHaveLength(1);
  await finishLarkToolWrite(prisma, {
    ...claimed[0]!,
    ...scope,
    cipher,
    succeeded: true,
  });
  const late = await claimedMessage();
  expect(
    await claimLarkToolWrite(prisma, { ...late, previousFieldWriteId: null }),
  ).toBeNull();
  expect(
    await prisma.larkToolOperation.count({
      where: {
        action: larkBaseFieldCreateAction,
        invocation: { workspaceId },
      },
    }),
  ).toBe(1);
  expect(
    await prisma.auditEvent.count({
      where: {
        workspaceId,
        action: 'lark.tool_write_claimed',
      },
    }),
  ).toBe(1);
});

test('requires a current group role and keeps an uncertain field write reserved', async () => {
  const request = await claimedMessage();
  expect(
    await claimLarkToolWrite(prisma, {
      ...request,
      group: undefined,
      previousFieldWriteId: null,
    }),
  ).toBeNull();
  await prisma.workspaceMember.update({
    where: { id: actorId },
    data: { role: 'MEMBER' },
  });
  expect(
    await claimLarkToolWrite(prisma, {
      ...request,
      previousFieldWriteId: null,
    }),
  ).toBeNull();
  await prisma.workspaceMember.update({
    where: { id: actorId },
    data: { role: 'OPERATOR' },
  });
  const claim = await claimLarkToolWrite(prisma, {
    ...request,
    previousFieldWriteId: null,
  });
  expect(claim).not.toBeNull();
  await finishLarkToolWrite(prisma, {
    ...claim!,
    ...scope,
    cipher,
    succeeded: false,
  });
  const checkpoint = await getLarkBaseFieldWriteCheckpoint(
    prisma,
    scope,
    target,
  );
  expect(checkpoint).toEqual({ id: claim!.operationId, state: 'UNKNOWN' });
  const next = await claimedMessage();
  expect(
    await claimLarkToolWrite(prisma, {
      ...next,
      previousFieldWriteId: checkpoint!.id,
    }),
  ).toBeNull();
});

test('allows a fresh invocation after a confirmed rejection while preserving message deduplication', async () => {
  const request = await claimedMessage();
  const first = await claimLarkToolWrite(prisma, {
    ...request,
    previousFieldWriteId: null,
  });
  expect(first).not.toBeNull();
  await finishLarkToolWrite(prisma, {
    ...first!,
    ...scope,
    cipher,
    succeeded: false,
    rejected: true,
  });
  const checkpoint = await getLarkBaseFieldWriteCheckpoint(
    prisma,
    scope,
    target,
  );
  expect(checkpoint).toEqual({ id: first!.operationId, state: 'REJECTED' });
  expect(
    await claimLarkToolWrite(prisma, {
      ...request,
      previousFieldWriteId: checkpoint!.id,
    }),
  ).toBeNull();
  const next = await claimedMessage();
  expect(
    await claimLarkToolWrite(prisma, {
      ...next,
      previousFieldWriteId: checkpoint!.id,
    }),
  ).not.toBeNull();
});

import { afterAll, beforeEach, expect, test } from 'bun:test';
import {
  cancelConversationExecutionTarget,
  claimNextLarkMessage,
  claimNextLarkTaskControl,
  createLarkTokenCipher,
  createOrGetLarkMessage,
  createPrismaClient,
  finishJobAttempt,
  getTestEnvironment,
  processLarkTaskControl,
  acceptExecutionProgress,
  createNextLarkNotification,
  claimLarkNotification,
  finishLarkNotification,
} from '../../packages/db/src';
import type { JobStatus, LarkProcessingState } from '../../packages/db/src';

const prisma = createPrismaClient(getTestEnvironment().databaseUrl);
const prefix = `task-control-${crypto.randomUUID()}`;
const workspaceId = `${prefix}-workspace`;
const appId = `${prefix}-app`;
const tenantKey = `${prefix}-tenant`;
const actorId = `${prefix}-actor`;
const otherActorId = `${prefix}-other`;
const conversationKey = `feishu:${appId}:${tenantKey}:chat:topic`;
const cipher = createLarkTokenCipher(Buffer.alloc(32, 7).toString('base64'));
const configuration = {
  appId,
  tenantKey,
  workspaceId,
  repository: 'deepauto/test',
  repositoryId: '42',
  allowedGroupChatIds: ['chat'],
  cipher,
};

async function inbound(
  instruction: string,
  options: {
    actor?: string;
    conversation?: string;
    tenant?: string;
    event?: string;
  } = {},
) {
  const actor = options.actor ?? actorId;
  const event = options.event ?? crypto.randomUUID();
  const result = await createOrGetLarkMessage(prisma, {
    authorized: {
      source: 'feishu',
      workspaceId,
      actorId: actor,
      memberRole: 'MEMBER',
      conversationKey: options.conversation ?? conversationKey,
      anchor: 'message',
      instruction,
      sourceEventId: `${prefix}-${event}`,
      receivedAt: new Date().toISOString(),
    },
    anchor: {
      appId,
      tenantKey: options.tenant ?? tenantKey,
      chatId: 'chat',
      messageId: event,
    },
    senderOpenId: actor === actorId ? 'ou-self' : 'ou-other',
    chatType: 'group',
  });
  return prisma.larkMessage.findUniqueOrThrow({
    where: { invocationId: result.invocationId },
  });
}

async function task(
  options: {
    actor?: string;
    conversation?: string;
    tenant?: string;
    state?: LarkProcessingState;
    jobStatus?: JobStatus;
    execution?: boolean;
  } = {},
) {
  const message = await inbound('PRIVATE_TASK_INSTRUCTION', options);
  await prisma.larkMessage.update({
    where: { id: message.id },
    data: { processingState: options.state ?? 'WAITING_PR' },
  });
  const status = options.jobStatus;
  const job = status
    ? await prisma.job.create({
        data: {
          invocationId: message.invocationId,
          conversationKey: options.conversation ?? conversationKey,
          idempotencyKey: crypto.randomUUID(),
          status,
          currentAttemptNumber: status === 'QUEUED' ? 0 : 1,
          ...(status === 'QUEUED'
            ? {}
            : {
                attempts: {
                  create: {
                    number: 1,
                    status: status === 'RUNNING' ? 'RUNNING' : status,
                    ...(options.execution
                      ? {
                          execution: {
                            create: {
                              status: status === 'RUNNING' ? 'RUNNING' : status,
                              reason: 'PRIVATE_RAW_EXECUTION_ERROR',
                            },
                          },
                        }
                      : {}),
                  },
                },
              }),
        },
        include: { attempts: { include: { execution: true } } },
      })
    : null;
  return { ...message, job };
}

async function execute(
  instruction: string,
  options: Parameters<typeof inbound>[1] = {},
) {
  const message = await inbound(instruction, options);
  await prisma.larkMessage.updateMany({
    where: { id: message.id, processingState: 'QUEUED' },
    data: { processingState: 'CLAIMED', processingStartedAt: new Date() },
  });
  await processLarkTaskControl(prisma, configuration, message.id);
  const saved = await prisma.larkMessage.findUniqueOrThrow({
    where: { id: message.id },
    include: { taskControl: true },
  });
  return {
    ...saved,
    text: saved.finalText
      ? cipher.decrypt(
          saved.finalText,
          `lark-reply:${workspaceId}:${saved.invocationId}`,
        )
      : '',
  };
}

beforeEach(async () => {
  await prisma.larkProgressPreference.deleteMany({ where: { workspaceId } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId } });
  await prisma.invocation.deleteMany({ where: { workspaceId } });
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.workspace.create({
    data: {
      id: workspaceId,
      members: {
        create: [
          { id: actorId, larkOpenId: 'ou-self' },
          { id: otherActorId, larkOpenId: 'ou-other' },
        ],
      },
    },
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});

test('status bypasses WAITING_PR while ordinary FIFO stays blocked, with one concurrent claim', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  await task({ state: 'QUEUED' });
  expect(await claimNextLarkMessage(prisma, configuration)).toBeNull();
  const control = await inbound('/status');
  const claims = await Promise.all([
    claimNextLarkTaskControl(prisma, { ...configuration, lane: 'query' }),
    claimNextLarkTaskControl(prisma, { ...configuration, lane: 'query' }),
  ]);
  expect(claims.filter(Boolean)).toEqual([control.id]);
  await processLarkTaskControl(prisma, configuration, control.id);
  const result = await prisma.larkMessage.findUniqueOrThrow({
    where: { id: control.id },
  });
  expect(
    cipher.decrypt(
      result.finalText!,
      `lark-reply:${workspaceId}:${control.invocationId}`,
    ),
  ).toContain(running.publicTaskId);
  expect(await claimNextLarkMessage(prisma, configuration)).toBeNull();
});

test('public numbers never grant another member, conversation or tenant access', async () => {
  for (const options of [
    { actor: otherActorId },
    { conversation: `${conversationKey}-other` },
    { tenant: `${tenantKey}-other` },
  ]) {
    const hidden = await task({
      ...options,
      jobStatus: 'RUNNING',
      execution: true,
    });
    expect(
      (await execute(`/task ${hidden.publicTaskId}`)).taskControl?.outcome,
    ).toBe('not_found');
    expect(
      (await execute(`/cancel ${hidden.publicTaskId}`)).taskControl?.outcome,
    ).toBe('not_found');
  }
  const other = await task({
    actor: otherActorId,
    jobStatus: 'RUNNING',
    execution: true,
  });
  expect(
    (await execute(`/task --conversation ${other.publicTaskId}`)).taskControl
      ?.outcome,
  ).toBe('unauthorized');
  await prisma.workspaceMember.update({
    where: { id: actorId },
    data: { role: 'OPERATOR' },
  });
  const detail = await execute(`/task --conversation ${other.publicTaskId}`);
  expect(detail.text).toContain(other.publicTaskId);
  expect(detail.text).not.toContain('PRIVATE_');
  expect(detail.text).not.toContain(other.job!.id);
  expect(detail.text).not.toContain(other.job!.attempts[0]!.id);
});

test('cancellation result and outbox survive a repeated event and fresh processing call', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  const first = await execute(`/cancel ${running.publicTaskId}`, {
    event: 'same-command',
  });
  expect(first.taskControl?.outcome).toBe('requested');
  const replay = await execute(`/cancel ${running.publicTaskId}`, {
    event: 'same-command',
  });
  expect(replay.text).toBe(first.text);
  expect(replay.taskControl?.targetAttemptNumber).toBe(1);
  expect(
    await prisma.outboxEvent.count({
      where: { jobId: running.job!.id, kind: 'EXECUTION_CANCEL' },
    }),
  ).toBe(1);
  expect(
    await prisma.executionCancellationRequest.count({
      where: { executionId: running.job!.attempts[0]!.execution!.id },
    }),
  ).toBe(1);
  expect(
    (await execute(`/cancel ${running.publicTaskId}`)).taskControl?.outcome,
  ).toBe('already_requested');
  const status = await execute('/status');
  expect(status.text).toContain('尚未确认停止');
  expect(status.text).not.toContain('已取消');
});

test('no-number cancellation prefers running work and refuses ambiguous candidates', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  const queued = await task({ state: 'QUEUED' });
  expect((await execute('/cancel')).taskControl?.targetTaskId).toBe(running.id);
  expect(
    (await prisma.larkMessage.findUniqueOrThrow({ where: { id: queued.id } }))
      .processingState,
  ).toBe('QUEUED');
  await task({ jobStatus: 'RUNNING', execution: true });
  expect((await execute('/cancel')).taskControl?.outcome).toBe('ambiguous');
});

test('only unclaimed chat work is locally cancelled; model processing cannot be falsely stopped', async () => {
  const queued = await task({ state: 'QUEUED' });
  expect(
    (await execute(`/cancel ${queued.publicTaskId}`)).taskControl?.outcome,
  ).toBe('cancelled');
  const stored = await prisma.larkMessage.findUniqueOrThrow({
    where: { id: queued.id },
  });
  expect(stored.cancelledAt).not.toBeNull();
  expect(await claimNextLarkMessage(prisma, configuration)).toBeNull();
  const model = await task({ state: 'CLAIMED' });
  expect(
    (await execute(`/cancel ${model.publicTaskId}`)).taskControl?.outcome,
  ).toBe('not_cancellable');
  expect((await execute(`/task ${queued.publicTaskId}`)).text).toContain(
    '已取消',
  );
  expect((await execute(`/task ${queued.publicTaskId}`)).text).not.toContain(
    '阶段：失败',
  );
});

test('a removed group is rejected again when the command executes', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  const command = await inbound(`/cancel ${running.publicTaskId}`);
  await prisma.larkMessage.update({
    where: { id: command.id },
    data: { processingState: 'CLAIMED' },
  });
  await processLarkTaskControl(
    prisma,
    { ...configuration, allowedGroupChatIds: [] },
    command.id,
  );
  expect(
    (
      await prisma.taskControlRequest.findUniqueOrThrow({
        where: { messageId: command.id },
      })
    ).outcome,
  ).toBe('unauthorized');
  expect(
    await prisma.outboxEvent.count({ where: { jobId: running.job!.id } }),
  ).toBe(0);
});

test('revoked or remapped identities fail closed before creating a cancel intent', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  const command = await inbound(`/cancel ${running.publicTaskId}`);
  await prisma.workspaceMember.update({
    where: { id: actorId },
    data: { active: false },
  });
  await prisma.larkMessage.update({
    where: { id: command.id },
    data: { processingState: 'CLAIMED' },
  });
  await processLarkTaskControl(prisma, configuration, command.id);
  expect(
    await prisma.executionCancellationRequest.count({
      where: { executionId: running.job!.attempts[0]!.execution!.id },
    }),
  ).toBe(0);
  expect(
    (
      await prisma.taskControlRequest.findUniqueOrThrow({
        where: { messageId: command.id },
      })
    ).outcome,
  ).toBe('unauthorized');
});

test('a failed reply encryption rolls back cancel intent, outbox and command result together', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  const command = await inbound(`/cancel ${running.publicTaskId}`);
  await prisma.larkMessage.update({
    where: { id: command.id },
    data: { processingState: 'CLAIMED' },
  });
  await expect(
    processLarkTaskControl(
      prisma,
      {
        ...configuration,
        cipher: {
          ...cipher,
          encrypt() {
            throw new Error('unavailable');
          },
        },
      },
      command.id,
    ),
  ).rejects.toThrow('unavailable');
  expect(
    await prisma.outboxEvent.count({ where: { jobId: running.job!.id } }),
  ).toBe(0);
  expect(
    (
      await prisma.taskControlRequest.findUniqueOrThrow({
        where: { messageId: command.id },
      })
    ).finishedAt,
  ).toBeNull();
});

test('explicit target service rejects a later generation and completed jobs', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  await prisma.job.update({
    where: { id: running.job!.id },
    data: { currentAttemptNumber: 2 },
  });
  const result = await prisma.$transaction((tx) =>
    cancelConversationExecutionTarget(tx, {
      ...configuration,
      actorId,
      memberRole: 'MEMBER',
      conversationKey,
      scope: 'self',
      jobId: running.job!.id,
      expectedAttemptNumber: 1,
      expectedStatus: 'RUNNING',
    }),
  );
  expect(result.state).toBe('not_cancellable');
  const completed = await task({ jobStatus: 'COMPLETED', execution: true });
  expect(
    (await execute(`/cancel ${completed.publicTaskId}`)).taskControl?.outcome,
  ).toBe('not_cancellable');
});

test('completion racing cancellation preserves the completed job without cancelling a later attempt', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  const [result] = await Promise.all([
    execute(`/cancel ${running.publicTaskId}`),
    finishJobAttempt(prisma, running.job!.attempts[0]!.id, 'COMPLETED'),
  ]);
  expect(['requested', 'not_cancellable']).toContain(
    result.taskControl?.outcome,
  );
  expect(
    (await prisma.job.findUniqueOrThrow({ where: { id: running.job!.id } }))
      .status,
  ).toBe('COMPLETED');
});

test('query rate limits do not consume cancel capacity and history has bounded pages', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  for (let index = 0; index < 6; index += 1) await task({ state: 'COMPLETED' });
  const firstPage = await execute('/tasks');
  expect(firstPage.text.match(/T_[a-f0-9]{32}/g)).toHaveLength(5);
  expect(
    (await execute('/tasks 2')).text.match(/T_[a-f0-9]{32}/g),
  ).toHaveLength(2);
  for (let index = 0; index < 18; index += 1) await execute('/status');
  expect((await execute('/status')).taskControl?.outcome).toBe('rate_limited');
  expect(
    (await execute(`/cancel ${running.publicTaskId}`)).taskControl?.outcome,
  ).toBe('requested');
});

test('online phases bind run, repository, attempt and independent sequence space', async () => {
  const running = await task({ jobStatus: 'RUNNING', execution: true });
  const execution = running.job!.attempts[0]!.execution!;
  const now = new Date();
  await prisma.workspaceRepository.create({
    data: { workspaceId, providerRepositoryId: '42' },
  });
  await prisma.invocation.update({
    where: { id: running.invocationId },
    data: { repositoryId: '42' },
  });
  await prisma.execution.update({
    where: { id: execution.id },
    data: {
      externalRunId: 1001n,
      externalRunAttempt: 1,
      callbackClaim: {
        create: { expiresAt: new Date(now.getTime() + 60_000) },
      },
    },
  });
  const input = {
    executionId: execution.id,
    externalRunId: 1001n,
    externalRunAttempt: 1,
    repositoryId: '42',
    request: {
      schemaVersion: 1 as const,
      attemptId: running.job!.attempts[0]!.id,
      sequence: 1,
      phase: 'EXECUTING' as const,
    },
    now,
  };
  expect(
    await acceptExecutionProgress(prisma, { ...input, externalRunId: 1002n }),
  ).toBe('rejected');
  expect(
    await acceptExecutionProgress(prisma, { ...input, repositoryId: '43' }),
  ).toBe('rejected');
  expect(await acceptExecutionProgress(prisma, input)).toBe('accepted');
  expect(await acceptExecutionProgress(prisma, input)).toBe('duplicate');
  expect(
    await acceptExecutionProgress(prisma, {
      ...input,
      request: { ...input.request, phase: 'DELIVERING', sequence: 3 },
    }),
  ).toBe('accepted');
  expect(
    await acceptExecutionProgress(prisma, {
      ...input,
      request: { ...input.request, phase: 'CHECKING', sequence: 2 },
    }),
  ).toBe('rejected');
  await prisma.execution.update({
    where: { id: execution.id },
    data: { status: 'COMPLETED' },
  });
  expect(await acceptExecutionProgress(prisma, input)).toBe('rejected');
  expect(
    await prisma.executionEvent.count({ where: { executionId: execution.id } }),
  ).toBe(0);
});

test('obsolete queued notifications are skipped and UNKNOWN delivery stops later phase generation', async () => {
  await prisma.workspaceRepository.create({
    data: { workspaceId, providerRepositoryId: configuration.repositoryId },
  });
  async function createQueuedTask() {
    const queued = await task({ jobStatus: 'QUEUED', state: 'WAITING_PR' });
    await prisma.invocation.update({
      where: { id: queued.invocationId },
      data: { repositoryId: configuration.repositoryId },
    });
    return queued;
  }

  const running = await createQueuedTask();
  await createNextLarkNotification(prisma, configuration);
  expect(
    await prisma.larkNotification.count({ where: { messageId: running.id } }),
  ).toBe(1);
  await prisma.job.update({
    where: { id: running.job!.id },
    data: { status: 'COMPLETED' },
  });
  expect(await claimLarkNotification(prisma, configuration)).toBeNull();
  expect(
    (
      await prisma.larkNotification.findFirstOrThrow({
        where: { messageId: running.id },
      })
    ).state,
  ).toBe('SKIPPED');
  const queued = await createQueuedTask();
  await createNextLarkNotification(prisma, configuration);
  const claimed = await claimLarkNotification(prisma, configuration);
  expect(claimed).not.toBeNull();
  await finishLarkNotification(prisma, configuration, { id: claimed!.id });
  await createNextLarkNotification(
    prisma,
    configuration,
    new Date(Date.now() + 20 * 60_000),
  );
  expect(
    await prisma.larkNotification.count({ where: { messageId: queued.id } }),
  ).toBe(1);
  expect(
    (await prisma.larkMessage.findUniqueOrThrow({ where: { id: queued.id } }))
      .finalReply,
  ).toBe('PENDING');
});

test('private chat gets at most one long-wait hint and honours a persisted preference', async () => {
  const message = await task({ state: 'CLAIMED' });
  await prisma.larkMessage.update({
    where: { id: message.id },
    data: {
      chatType: 'P2P',
      processingStartedAt: new Date(Date.now() - 180_000),
    },
  });
  await createNextLarkNotification(prisma, configuration);
  const claimed = await claimLarkNotification(prisma, configuration);
  expect(claimed?.text).toContain('仍在处理');
  await finishLarkNotification(prisma, configuration, {
    id: claimed!.id,
    providerMessageId: 'reply',
  });
  await createNextLarkNotification(
    prisma,
    configuration,
    new Date(Date.now() + 20 * 60_000),
  );
  expect(
    await prisma.larkNotification.count({ where: { messageId: message.id } }),
  ).toBe(1);
  const second = await task({ state: 'CLAIMED' });
  await prisma.larkMessage.update({
    where: { id: second.id },
    data: {
      chatType: 'P2P',
      processingStartedAt: new Date(Date.now() - 180_000),
    },
  });
  await prisma.larkProgressPreference.create({
    data: { workspaceId, actorId, conversationKey, enabled: false },
  });
  await createNextLarkNotification(prisma, configuration);
  expect(
    await prisma.larkNotification.count({ where: { messageId: second.id } }),
  ).toBe(0);
});

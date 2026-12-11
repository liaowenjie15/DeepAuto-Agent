import { expect, mock, test } from 'bun:test';
import {
  createOrGetGitHubAutomationInvocation,
  createOrGetGitHubAutomationRequest,
} from './github-automation';

const now = new Date();
const expiresAt = new Date(now.getTime() + 60 * 60_000);

function requestInput(
  overrides: Partial<{
    invocationId: string;
    larkMessageId: string;
    workspaceId: string;
    actorId: string;
    authorizationSnapshotId: string;
    repository: string;
    repositoryId: string;
    target:
      | { kind: 'PULL_REQUEST'; pullRequestNumber: number }
      | { kind: 'NEW_PULL_REQUEST' };
  }> = {},
) {
  return {
    invocationId: 'invocation-1',
    larkMessageId: 'lark-message-1',
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    authorizationSnapshotId: 'snapshot-1',
    repository: 'liaowenjie15/DeepAuto-Agent',
    repositoryId: '1423344804',
    target: { kind: 'PULL_REQUEST' as const, pullRequestNumber: 7 },
    ...overrides,
  };
}

function requestPrisma(
  input = requestInput(),
  options?: {
    source?: 'FEISHU' | 'GITHUB';
    larkInvocationId?: string | null;
    snapshot?: {
      workspaceId?: string;
      actorId?: string;
      repository?: string;
      repositoryId?: string;
      permission?: 'READ' | 'WRITE' | 'MAINTAIN' | 'ADMIN';
      expiresAt?: Date;
    } | null;
    create?: () => Promise<{ id: string }>;
    existing?: Record<string, unknown> | null;
  },
) {
  const invocation = {
    findUnique: mock(async () => ({
      source: options?.source ?? 'FEISHU',
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      repositoryId: input.repositoryId,
    })),
  };
  const larkMessage = {
    findUnique: mock(async () =>
      input.larkMessageId
        ? { invocationId: options?.larkInvocationId ?? input.invocationId }
        : null,
    ),
  };
  const gitHubAuthorizationSnapshot = {
    findUnique: mock(async () =>
      options?.snapshot === null
        ? null
        : {
            workspaceId: options?.snapshot?.workspaceId ?? input.workspaceId,
            actorId: options?.snapshot?.actorId ?? input.actorId,
            repository: options?.snapshot?.repository ?? input.repository,
            repositoryId: options?.snapshot?.repositoryId ?? input.repositoryId,
            permission: options?.snapshot?.permission ?? 'WRITE',
            expiresAt: options?.snapshot?.expiresAt ?? expiresAt,
          },
    ),
  };
  const gitHubAutomationRequest = {
    create: mock(options?.create ?? (async () => ({ id: 'request-1' }))),
    findFirst: mock(async () => options?.existing ?? null),
  };
  const transaction = {
    invocation,
    larkMessage,
    gitHubAuthorizationSnapshot,
    gitHubAutomationRequest,
  };
  return {
    prisma: {
      $transaction: mock(async (run: (tx: typeof transaction) => unknown) =>
        run(transaction),
      ),
    } as never,
    transaction,
  };
}

test('persists a Feishu automation request only when the invocation, message, and snapshot share one scope', async () => {
  const input = requestInput();
  const { prisma, transaction } = requestPrisma(input);

  await expect(
    createOrGetGitHubAutomationRequest(prisma, input),
  ).resolves.toEqual({
    id: 'request-1',
    created: true,
  });
  expect(transaction.gitHubAutomationRequest.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      invocationId: 'invocation-1',
      larkMessageId: 'lark-message-1',
      authorizationSnapshotId: 'snapshot-1',
      targetKind: 'PULL_REQUEST',
      pullRequestNumber: 7,
    }),
    select: { id: true },
  });
});

test('reuses a Feishu request after a repeated admission creates a newer snapshot', async () => {
  const first = requestInput({ authorizationSnapshotId: 'snapshot-1' });
  const repeated = requestInput({ authorizationSnapshotId: 'snapshot-2' });
  const { prisma, transaction } = requestPrisma(first, {
    create: async () => {
      throw { code: 'P2002' };
    },
    existing: {
      id: 'request-1',
      invocationId: first.invocationId,
      larkMessageId: first.larkMessageId,
      workspaceId: first.workspaceId,
      actorId: first.actorId,
      repository: first.repository,
      repositoryId: first.repositoryId,
      targetKind: 'PULL_REQUEST',
      pullRequestNumber: 7,
    },
  });

  await expect(
    createOrGetGitHubAutomationRequest(prisma, repeated),
  ).resolves.toEqual({ id: 'request-1', created: false });
  expect(transaction.gitHubAutomationRequest.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ authorizationSnapshotId: 'snapshot-2' }),
    select: { id: true },
  });
  expect(transaction.gitHubAutomationRequest.findFirst).toHaveBeenCalledTimes(
    1,
  );
});

test('reuses a GitHub webhook request without a Lark message after a repeated delivery', async () => {
  const first = requestInput({
    larkMessageId: undefined,
    authorizationSnapshotId: 'snapshot-1',
  });
  const repeated = requestInput({
    larkMessageId: undefined,
    authorizationSnapshotId: 'snapshot-2',
  });
  const { prisma } = requestPrisma(first, {
    source: 'GITHUB',
    create: async () => {
      throw { code: 'P2002' };
    },
    existing: {
      id: 'request-1',
      invocationId: first.invocationId,
      larkMessageId: null,
      workspaceId: first.workspaceId,
      actorId: first.actorId,
      repository: first.repository,
      repositoryId: first.repositoryId,
      targetKind: 'PULL_REQUEST',
      pullRequestNumber: 7,
    },
  });

  await expect(
    createOrGetGitHubAutomationRequest(prisma, repeated),
  ).resolves.toEqual({ id: 'request-1', created: false });
});

test('fails closed when an existing request does not match the immutable automation target', async () => {
  const input = requestInput();
  const { prisma } = requestPrisma(input, {
    create: async () => {
      throw { code: 'P2002' };
    },
    existing: {
      id: 'request-1',
      invocationId: input.invocationId,
      larkMessageId: input.larkMessageId,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      repository: input.repository,
      repositoryId: input.repositoryId,
      targetKind: 'PULL_REQUEST',
      pullRequestNumber: 8,
    },
  });

  await expect(
    createOrGetGitHubAutomationRequest(prisma, input),
  ).rejects.toThrow('GitHub automation request identity conflict');
});

test('rejects wrong ingress source, Lark linkage, expired snapshots, and read-only snapshots', async () => {
  const feishu = requestInput();
  const githubWithLark = requestPrisma(feishu, { source: 'GITHUB' });
  await expect(
    createOrGetGitHubAutomationRequest(githubWithLark.prisma, feishu),
  ).resolves.toBeNull();

  const badLark = requestPrisma(feishu, {
    larkInvocationId: 'other-invocation',
  });
  await expect(
    createOrGetGitHubAutomationRequest(badLark.prisma, feishu),
  ).resolves.toBeNull();

  const expired = requestPrisma(feishu, {
    snapshot: { expiresAt: new Date(now.getTime() - 1) },
  });
  await expect(
    createOrGetGitHubAutomationRequest(expired.prisma, feishu),
  ).resolves.toBeNull();

  const readOnly = requestPrisma(feishu, { snapshot: { permission: 'READ' } });
  await expect(
    createOrGetGitHubAutomationRequest(readOnly.prisma, feishu),
  ).resolves.toBeNull();
});

test('creates or safely reuses a durable GitHub invocation by verified comment identity', async () => {
  const invocation = {
    create: mock(async () => {
      throw { code: 'P2002' };
    }),
    findUnique: mock(async () => ({
      id: 'invocation-1',
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      repositoryId: '1423344804',
      conversationKey: 'github:repository:1423344804:pr:7',
      anchor: 'COMMENT',
      instruction: '@deepauto 修一下',
    })),
  };
  const prisma = { invocation } as never;
  const input = {
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    repositoryId: '1423344804',
    conversationKey: 'github:repository:1423344804:pr:7',
    anchor: 'comment' as const,
    instruction: '@deepauto 修一下',
    idempotencyKey: 'github:comment:123',
    receivedAt: '2026-12-10T00:00:00.000Z',
  };

  await expect(
    createOrGetGitHubAutomationInvocation(prisma, input),
  ).resolves.toEqual({ id: 'invocation-1', created: false });
  expect(invocation.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ sourceEventId: 'github:comment:123' }),
    select: { id: true },
  });
});

test('rejects an unverified GitHub durable invocation idempotency key', async () => {
  const invocation = { create: mock() };
  await expect(
    createOrGetGitHubAutomationInvocation(
      { invocation } as never,
      {
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        repositoryId: '1423344804',
        conversationKey: 'github:repository:1423344804:pr:7',
        anchor: 'comment',
        instruction: '@deepauto 修一下',
        idempotencyKey: 'delivery-1',
        receivedAt: '2026-12-10T00:00:00.000Z',
      },
    ),
  ).resolves.toBeNull();
  expect(invocation.create).not.toHaveBeenCalled();
});

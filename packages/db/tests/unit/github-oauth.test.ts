import { expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  consumeGitHubOAuthState,
  createGitHubAuthorizationSnapshot,
  createGitHubOAuthState,
  createGitHubWebhookAuthorizationSnapshot,
} from '../../src/github-oauth';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

test('GitHub OAuth state stores only a short-lived hash after reloading the Feishu member', async () => {
  const create = mock(async () => undefined);
  const prisma = {
    workspaceMember: { findFirst: mock(async () => ({ id: 'member-1' })) },
    gitHubOAuthState: { create },
  } as never;
  const now = new Date('2026-12-10T00:00:00.000Z');

  const state = await createGitHubOAuthState(prisma, {
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    expectedLarkOpenId: 'ou-user',
    now,
  });

  expect(state).toHaveLength(43);
  expect(create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      stateHash: hash(state as string),
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      expectedLarkOpenId: 'ou-user',
      expiresAt: new Date('2026-12-10T00:05:00.000Z'),
    }),
  });
  expect(JSON.stringify(create.mock.calls)).not.toContain(state as string);
});

test('GitHub OAuth state rejects replay and a changed Feishu identity', async () => {
  const updateMany = mock(async () => ({ count: 1 }));
  const prisma = {
    gitHubOAuthState: {
      updateMany,
      findUnique: mock(async () => ({
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        expectedLarkOpenId: 'ou-user',
        member: { active: true, larkOpenId: 'ou-other-user' },
      })),
    },
  } as never;
  await expect(
    consumeGitHubOAuthState(
      prisma,
      'state',
      new Date('2026-12-10T00:00:00.000Z'),
    ),
  ).resolves.toBeNull();
  expect(updateMany).toHaveBeenCalledWith({
    where: expect.objectContaining({ stateHash: hash('state'), usedAt: null }),
    data: expect.objectContaining({ usedAt: expect.any(Date) }),
  });

  const replayPrisma = {
    gitHubOAuthState: {
      updateMany: mock(async () => ({ count: 0 })),
      findUnique: mock(async () => {
        throw new Error('must not read replayed state');
      }),
    },
  } as never;
  await expect(
    consumeGitHubOAuthState(replayPrisma, 'state'),
  ).resolves.toBeNull();
});

function authorizationPrisma(
  permission: 'WRITE' | 'MAINTAIN' | 'ADMIN' = 'WRITE',
) {
  const binding = {
    id: 'binding-1',
    githubUserId: '42',
    githubLogin: 'octocat',
    version: 2,
    invalidatedAt: null as Date | null,
    member: {
      active: true,
      larkOpenId: 'ou-user',
      githubUserId: '42',
    },
  };
  const snapshotCreate = mock(async (input: { data: object }) => ({
    id: 'snapshot-1',
    ...input.data,
  }));
  const transaction = {
    gitHubIdentityBinding: { findUnique: mock(async () => binding) },
    gitHubAuthorizationSnapshot: { create: snapshotCreate },
  };
  return {
    prisma: {
      gitHubIdentityBinding: { findUnique: mock(async () => binding) },
      $transaction: mock(async (run: (value: typeof transaction) => unknown) =>
        run(transaction),
      ),
    } as never,
    binding,
    snapshotCreate,
    permission,
  };
}

test('authorization snapshot rechecks current permission and persists only immutable facts', async () => {
  const { prisma, snapshotCreate } = authorizationPrisma();
  const now = new Date('2026-12-10T00:00:00.000Z');

  const snapshot = await createGitHubAuthorizationSnapshot(prisma, {
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    expectedLarkOpenId: 'ou-user',
    repository: 'liaowenjie15/DeepAuto-Agent',
    repositoryId: '1423344804',
    readPermission: async (identity) => {
      expect(identity).toEqual({
        githubUserId: '42',
        githubLogin: 'octocat',
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
      });
      return 'admin';
    },
    now,
  });

  expect(snapshot).toEqual(
    expect.objectContaining({
      id: 'snapshot-1',
      permission: 'admin',
      bindingVersion: 2,
      expiresAt: new Date('2026-12-10T00:05:00.000Z'),
    }),
  );
  expect(snapshotCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      permission: 'ADMIN',
      bindingVersion: 2,
      githubIdentityBindingId: 'binding-1',
    }),
    select: expect.any(Object),
  });
});

test('authorization snapshot rejects invalidated or changed bindings before permission lookup', async () => {
  const { prisma, binding, snapshotCreate } = authorizationPrisma();
  binding.invalidatedAt = new Date('2026-12-10T00:00:00.000Z');
  const readPermission = mock(async () => 'admin');

  await expect(
    createGitHubAuthorizationSnapshot(prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      expectedLarkOpenId: 'ou-user',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      readPermission,
    }),
  ).resolves.toBeNull();
  expect(readPermission).not.toHaveBeenCalled();
  expect(snapshotCreate).not.toHaveBeenCalled();

  binding.invalidatedAt = null;
  binding.member.githubUserId = '99';
  await expect(
    createGitHubAuthorizationSnapshot(prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      expectedLarkOpenId: 'ou-user',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      readPermission,
    }),
  ).resolves.toBeNull();
  expect(readPermission).not.toHaveBeenCalled();
  expect(snapshotCreate).not.toHaveBeenCalled();
});

test('authorization snapshot fails closed for read permission or invalid repository identity', async () => {
  const { prisma, snapshotCreate } = authorizationPrisma();
  await expect(
    createGitHubAuthorizationSnapshot(prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      expectedLarkOpenId: 'ou-user',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      readPermission: async () => 'read',
    }),
  ).resolves.toBeNull();
  await expect(
    createGitHubAuthorizationSnapshot(prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      expectedLarkOpenId: 'ou-user',
      repository: 'not a repository',
      repositoryId: '1423344804',
      readPermission: async () => 'admin',
    }),
  ).resolves.toBeNull();
  expect(snapshotCreate).not.toHaveBeenCalled();
});

function webhookAuthorizationPrisma(
  member?: {
    githubUserId: string | null;
    githubLogin: string | null;
  } | null,
) {
  const snapshotCreate = mock(async (input: { data: object }) => ({
    id: 'snapshot-webhook-1',
    ...input.data,
  }));
  return {
    prisma: {
      workspaceMember: {
        findFirst: mock(async () =>
          member === undefined
            ? { githubUserId: '42', githubLogin: 'octocat' }
            : member,
        ),
      },
      gitHubAuthorizationSnapshot: { create: snapshotCreate },
    } as never,
    snapshotCreate,
  };
}

test('webhook authorization snapshots use the verified GitHub actor directly, not a Feishu OAuth binding', async () => {
  const { prisma, snapshotCreate } = webhookAuthorizationPrisma();
  const readPermission = mock(async (identity: object) => {
    expect(identity).toEqual({
      githubUserId: '42',
      githubLogin: 'octocat',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
    });
    return 'maintain';
  });

  const snapshot = await createGitHubWebhookAuthorizationSnapshot(prisma, {
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    githubUserId: '42',
    repository: 'liaowenjie15/DeepAuto-Agent',
    repositoryId: '1423344804',
    readPermission,
    now: new Date('2026-12-10T00:00:00.000Z'),
  });

  expect(snapshot).toEqual(
    expect.objectContaining({
      id: 'snapshot-webhook-1',
      bindingVersion: 0,
      permission: 'maintain',
      expiresAt: new Date('2026-12-10T00:05:00.000Z'),
    }),
  );
  expect(snapshotCreate).toHaveBeenCalledWith({
    data: expect.objectContaining({
      source: 'GITHUB_WEBHOOK',
      githubUserId: '42',
      githubLogin: 'octocat',
      permission: 'MAINTAIN',
    }),
    select: expect.any(Object),
  });
});

test('webhook authorization snapshots fail closed for missing identity, reader errors, and insufficient permission', async () => {
  const missingMember = webhookAuthorizationPrisma(null);
  const unread = mock(async () => 'admin');
  await expect(
    createGitHubWebhookAuthorizationSnapshot(missingMember.prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      githubUserId: '42',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      readPermission: unread,
    }),
  ).resolves.toBeNull();
  expect(unread).not.toHaveBeenCalled();

  const missingLogin = webhookAuthorizationPrisma({
    githubUserId: '42',
    githubLogin: null,
  });
  await expect(
    createGitHubWebhookAuthorizationSnapshot(missingLogin.prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      githubUserId: '42',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      readPermission: unread,
    }),
  ).resolves.toBeNull();

  const readerFailure = webhookAuthorizationPrisma();
  await expect(
    createGitHubWebhookAuthorizationSnapshot(readerFailure.prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      githubUserId: '42',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      readPermission: async () => {
        throw new Error('provider unavailable');
      },
    }),
  ).resolves.toBeNull();

  const readOnly = webhookAuthorizationPrisma();
  await expect(
    createGitHubWebhookAuthorizationSnapshot(readOnly.prisma, {
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      githubUserId: '42',
      repository: 'liaowenjie15/DeepAuto-Agent',
      repositoryId: '1423344804',
      readPermission: async () => 'read',
    }),
  ).resolves.toBeNull();
  expect(readOnly.snapshotCreate).not.toHaveBeenCalled();
});

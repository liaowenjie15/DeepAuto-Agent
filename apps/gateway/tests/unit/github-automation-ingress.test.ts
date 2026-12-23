import { expect, mock, test } from 'bun:test';
import type { InboundInvocation } from '@deepauto/contracts';
import { admitGitHubAutomationComment } from '../../src/github-automation-ingress';

const repository = 'liaowenjie15/DeepAuto-Agent';
const repositoryId = '1423344804';

function githubInvocation(
  overrides: Partial<InboundInvocation> = {},
): InboundInvocation {
  return {
    source: 'github',
    workspaceId: 'workspace-1',
    actorId: '42',
    providerActorId: '42',
    conversationKey: 'github:repository:1423344804:pr:7',
    anchor: 'comment',
    instruction: '@deepauto 修一下测试失败',
    sourceEventId: 'delivery-1',
    idempotencyKey: 'github:comment:100',
    repositoryId,
    receivedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function automationPrisma(options?: {
  member?: {
    id: string;
    role: 'MEMBER';
    githubUserId: string;
    githubLogin: string;
  } | null;
  repositoryEnabled?: boolean;
  fork?: never;
  requestCreated?: boolean;
}) {
  const snapshot = {
    id: 'snapshot-1',
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    githubUserId: '42',
    githubLogin: 'octocat',
    bindingVersion: null,
    repository,
    repositoryId,
    permission: 'WRITE',
    checkedAt: new Date(),
    expiresAt: new Date(Date.now() + 60 * 60_000),
  };
  const automationRequest = {
    create: mock(async () => ({ id: 'request-1' })),
    findFirst: mock(async () => null),
  };
  const transaction = {
    invocation: {
      findUnique: mock(async () => ({
        source: 'GITHUB',
        workspaceId: 'workspace-1',
        actorId: 'member-1',
        repositoryId,
      })),
    },
    larkMessage: { findUnique: mock(async () => null) },
    gitHubAuthorizationSnapshot: {
      findUnique: mock(async () => snapshot),
    },
    gitHubAutomationRequest: automationRequest,
  };
  const workspaceMember = {
    findFirst: mock(async () =>
      options?.member === null
        ? null
        : (options?.member ?? {
            id: 'member-1',
            role: 'MEMBER' as const,
            githubUserId: '42',
            githubLogin: 'octocat',
          }),
    ),
  };
  const invocation = {
    create: mock(async () => ({ id: 'invocation-1' })),
    findUnique: mock(async () => ({
      id: 'invocation-1',
      workspaceId: 'workspace-1',
      actorId: 'member-1',
      repositoryId,
      conversationKey: 'github:repository:1423344804:pr:7',
      anchor: 'COMMENT',
      instruction: '@deepauto 修一下测试失败',
    })),
  };
  const prisma = {
    workspaceMember,
    workspaceRepository: {
      findUnique: mock(async () => ({
        enabled: options?.repositoryEnabled ?? true,
      })),
    },
    gitHubAuthorizationSnapshot: {
      create: mock(async () => snapshot),
    },
    invocation,
    $transaction: mock(async (run: (value: typeof transaction) => unknown) =>
      run(transaction),
    ),
  } as never;
  return { prisma, workspaceMember, automationRequest, invocation };
}

function configuration(overrides?: {
  inspector?: { inspect: ReturnType<typeof mock> };
  read?: ReturnType<typeof mock>;
  receipt?: ReturnType<typeof mock>;
}) {
  const inspector = overrides?.inspector ?? {
    inspect: mock(async () => ({ isFork: false })),
  };
  const read = overrides?.read ?? mock(async () => 'write');
  const receipt = overrides?.receipt ?? mock(async () => undefined);
  return {
    config: {
      workspaceId: 'workspace-1',
      repository,
      repositoryId,
      permissionReader: { read },
      pullRequestInspector: inspector,
      receiptPublisher: { publish: receipt },
    },
    inspector,
    read,
    receipt,
  } as const;
}

test('accepts a verified PR comment, persists one automation request, and publishes one marked receipt', async () => {
  const { prisma, automationRequest } = automationPrisma();
  const { config, inspector, read, receipt } = configuration();

  await expect(
    admitGitHubAutomationComment(
      prisma,
      githubInvocation(),
      { repository, issueNumber: 7 },
      config,
    ),
  ).resolves.toEqual({ status: 'accepted', created: true });

  expect(inspector.inspect).toHaveBeenCalledWith({
    repository,
    pullRequestNumber: 7,
  });
  expect(read).toHaveBeenCalledWith({
    githubUserId: '42',
    githubLogin: 'octocat',
    repository,
    repositoryId,
  });
  expect(automationRequest.create).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledWith({
    repository,
    issueNumber: 7,
    body: expect.stringContaining('<!-- deepauto-receipt -->'),
  });
});

test('uses verified comment identity rather than a replayed webhook delivery ID', async () => {
  const { prisma, invocation } = automationPrisma();
  const { config } = configuration();

  await expect(
    admitGitHubAutomationComment(
      prisma,
      githubInvocation({
        sourceEventId: 'delivery-retry-2',
        idempotencyKey: 'github:comment:100',
      }),
      { repository, issueNumber: 7 },
      config,
    ),
  ).resolves.toEqual({ status: 'accepted', created: true });

  expect(invocation.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ sourceEventId: 'github:comment:100' }),
    select: { id: true },
  });
});

test('accepts an inline PR comment through the same bounded request path', async () => {
  const { prisma } = automationPrisma();
  const { config, receipt } = configuration();

  await expect(
    admitGitHubAutomationComment(
      prisma,
      githubInvocation({
        anchor: 'comment',
        sourceEventId: 'delivery-inline',
        idempotencyKey: 'github:review-comment:101',
      }),
      { repository, issueNumber: 7 },
      config,
    ),
  ).resolves.toEqual({ status: 'accepted', created: true });
  expect(receipt).toHaveBeenCalledTimes(1);
});

test('ignores a different repository before it reads permissions or writes a request', async () => {
  const { prisma, workspaceMember } = automationPrisma();
  const { config, read, receipt } = configuration();

  await expect(
    admitGitHubAutomationComment(
      prisma,
      githubInvocation({ repositoryId: '999' }),
      { repository: 'other/repository', issueNumber: 7 },
      config,
    ),
  ).resolves.toEqual({ status: 'ignored' });
  expect(workspaceMember.findFirst).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(receipt).not.toHaveBeenCalled();
});

test('fails closed when the PR inspector is unavailable or the PR is a fork', async () => {
  const unavailable = automationPrisma();
  const unavailableConfiguration = configuration({
    inspector: {
      inspect: mock(async () => {
        throw new Error('unavailable');
      }),
    },
  });
  await expect(
    admitGitHubAutomationComment(
      unavailable.prisma,
      githubInvocation(),
      { repository, issueNumber: 7 },
      unavailableConfiguration.config,
    ),
  ).resolves.toEqual({ status: 'unauthorized' });
  expect(unavailableConfiguration.read).not.toHaveBeenCalled();

  const fork = automationPrisma();
  const forkConfiguration = configuration({
    inspector: { inspect: mock(async () => ({ isFork: true })) },
  });
  await expect(
    admitGitHubAutomationComment(
      fork.prisma,
      githubInvocation(),
      { repository, issueNumber: 7 },
      forkConfiguration.config,
    ),
  ).resolves.toEqual({ status: 'unauthorized' });
  expect(forkConfiguration.read).not.toHaveBeenCalled();
});

test('fails closed for a non-member or read-only webhook actor', async () => {
  const missingMember = automationPrisma({ member: null });
  const memberConfiguration = configuration();
  await expect(
    admitGitHubAutomationComment(
      missingMember.prisma,
      githubInvocation(),
      { repository, issueNumber: 7 },
      memberConfiguration.config,
    ),
  ).resolves.toEqual({ status: 'unauthorized' });
  expect(memberConfiguration.read).not.toHaveBeenCalled();

  const readOnly = automationPrisma();
  const readOnlyConfiguration = configuration({
    read: mock(async () => 'read'),
  });
  await expect(
    admitGitHubAutomationComment(
      readOnly.prisma,
      githubInvocation(),
      { repository, issueNumber: 7 },
      readOnlyConfiguration.config,
    ),
  ).resolves.toEqual({ status: 'unauthorized' });
  expect(readOnlyConfiguration.receipt).not.toHaveBeenCalled();
});

test('does not publish another receipt when a repeated delivery reuses its request', async () => {
  const { prisma, automationRequest } = automationPrisma();
  automationRequest.create.mockImplementation(async () => {
    throw { code: 'P2002' };
  });
  automationRequest.findFirst.mockImplementation((async () => ({
    id: 'request-1',
    invocationId: 'invocation-1',
    larkMessageId: null,
    workspaceId: 'workspace-1',
    actorId: 'member-1',
    repository,
    repositoryId,
    targetKind: 'PULL_REQUEST',
    pullRequestNumber: 7,
  })) as never);
  const { config, receipt } = configuration();

  await expect(
    admitGitHubAutomationComment(
      prisma,
      githubInvocation(),
      { repository, issueNumber: 7 },
      config,
    ),
  ).resolves.toEqual({ status: 'accepted', created: false });
  expect(receipt).not.toHaveBeenCalled();
});

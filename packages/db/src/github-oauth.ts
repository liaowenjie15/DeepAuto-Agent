import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient } from './generated/prisma/client';

const authorizationSnapshotTtlMilliseconds = 5 * 60_000;
const allowedPermissions = new Set(['write', 'maintain', 'admin']);

type GitHubRepositoryPermission = 'write' | 'maintain' | 'admin';

export type GitHubOAuthGrantState = {
  workspaceId: string;
  actorId: string;
  expectedLarkOpenId: string;
};

export type GitHubIdentityBindingRecord = {
  id: string;
  workspaceId: string;
  actorId: string;
  githubUserId: string;
  githubLogin: string;
  version: number;
};

export type GitHubAuthorizationSnapshotRecord = {
  id: string;
  workspaceId: string;
  actorId: string;
  githubUserId: string;
  githubLogin: string;
  bindingVersion: number;
  repository: string;
  repositoryId: string;
  permission: GitHubRepositoryPermission;
  checkedAt: Date;
  expiresAt: Date;
};

function stateHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function validRepository(value: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(value);
}

function validRepositoryId(value: string): boolean {
  return /^\d+$/.test(value);
}

function isAllowedPermission(
  value: string,
): value is GitHubRepositoryPermission {
  return allowedPermissions.has(value);
}

/**
 * Creates a one-time GitHub OAuth state only after the Feishu member has been
 * reloaded from the workspace. The caller's IDs never establish authority.
 */
export async function createGitHubOAuthState(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    expectedLarkOpenId: string;
    now?: Date;
  },
): Promise<string | null> {
  const member = await prisma.workspaceMember.findFirst({
    where: {
      id: input.actorId,
      workspaceId: input.workspaceId,
      active: true,
      larkOpenId: input.expectedLarkOpenId,
    },
    select: { id: true },
  });
  if (!member) return null;

  const state = randomBytes(32).toString('base64url');
  const now = input.now ?? new Date();
  await prisma.gitHubOAuthState.create({
    data: {
      stateHash: stateHash(state),
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      expectedLarkOpenId: input.expectedLarkOpenId,
      expiresAt: new Date(now.getTime() + 5 * 60_000),
    },
  });
  return state;
}

/**
 * Claims state atomically before any OAuth response is trusted. A replay,
 * expiry, member deactivation, or changed Feishu identity is a denial.
 */
export async function consumeGitHubOAuthState(
  prisma: PrismaClient,
  state: string,
  now = new Date(),
): Promise<GitHubOAuthGrantState | null> {
  const claimed = await prisma.gitHubOAuthState.updateMany({
    where: {
      stateHash: stateHash(state),
      usedAt: null,
      expiresAt: { gt: now },
    },
    data: { usedAt: now },
  });
  if (claimed.count !== 1) return null;

  const stored = await prisma.gitHubOAuthState.findUnique({
    where: { stateHash: stateHash(state) },
    include: { member: { select: { active: true, larkOpenId: true } } },
  });
  if (
    !stored?.member.active ||
    !stored.member.larkOpenId ||
    stored.member.larkOpenId !== stored.expectedLarkOpenId
  ) {
    return null;
  }
  return {
    workspaceId: stored.workspaceId,
    actorId: stored.actorId,
    expectedLarkOpenId: stored.expectedLarkOpenId,
  };
}

/**
 * Stores identity facts only. GitHub OAuth access tokens are intentionally
 * discarded after the identity response and are never execution credentials.
 */
export async function saveGitHubIdentityBinding(
  prisma: PrismaClient,
  input: {
    state: GitHubOAuthGrantState;
    githubUserId: string;
    githubLogin: string;
    now?: Date;
  },
): Promise<boolean> {
  if (!/^\d+$/.test(input.githubUserId) || !input.githubLogin.trim()) {
    return false;
  }
  try {
    return await prisma.$transaction(async (transaction) => {
      const member = await transaction.workspaceMember.findFirst({
        where: {
          id: input.state.actorId,
          workspaceId: input.state.workspaceId,
          active: true,
          larkOpenId: input.state.expectedLarkOpenId,
        },
        select: { id: true },
      });
      if (!member) return false;

      const existingIdentity =
        await transaction.gitHubIdentityBinding.findUnique({
          where: {
            workspaceId_githubUserId: {
              workspaceId: input.state.workspaceId,
              githubUserId: input.githubUserId,
            },
          },
          select: { actorId: true },
        });
      if (
        existingIdentity &&
        existingIdentity.actorId !== input.state.actorId
      ) {
        return false;
      }

      const priorBinding = await transaction.gitHubIdentityBinding.findUnique({
        where: {
          actorId_workspaceId: {
            actorId: input.state.actorId,
            workspaceId: input.state.workspaceId,
          },
        },
        select: { id: true, githubUserId: true },
      });
      const binding = priorBinding
        ? await transaction.gitHubIdentityBinding.update({
            where: { id: priorBinding.id },
            data: {
              githubUserId: input.githubUserId,
              githubLogin: input.githubLogin.trim(),
              invalidatedAt: null,
              ...(priorBinding.githubUserId === input.githubUserId
                ? {}
                : { version: { increment: 1 } }),
            },
            select: { id: true },
          })
        : await transaction.gitHubIdentityBinding.create({
            data: {
              workspaceId: input.state.workspaceId,
              actorId: input.state.actorId,
              githubUserId: input.githubUserId,
              githubLogin: input.githubLogin.trim(),
            },
            select: { id: true },
          });
      await transaction.workspaceMember.update({
        where: {
          id_workspaceId: {
            id: input.state.actorId,
            workspaceId: input.state.workspaceId,
          },
        },
        data: {
          githubUserId: input.githubUserId,
          githubLogin: input.githubLogin.trim(),
        },
      });
      // Preserve the binding ID only to ensure transaction completion includes it.
      return Boolean(binding.id);
    });
  } catch {
    return false;
  }
}

export async function invalidateGitHubIdentityBinding(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    expectedLarkOpenId: string;
    now?: Date;
  },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const result = await prisma.$transaction(async (transaction) => {
    const member = await transaction.workspaceMember.findFirst({
      where: {
        id: input.actorId,
        workspaceId: input.workspaceId,
        active: true,
        larkOpenId: input.expectedLarkOpenId,
      },
      select: { id: true },
    });
    if (!member) return false;
    const binding = await transaction.gitHubIdentityBinding.updateMany({
      where: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        invalidatedAt: null,
      },
      data: { invalidatedAt: now },
    });
    if (binding.count !== 1) return false;
    await transaction.workspaceMember.update({
      where: {
        id_workspaceId: { id: input.actorId, workspaceId: input.workspaceId },
      },
      data: { githubUserId: null, githubLogin: null },
    });
    return true;
  });
  return result;
}

/**
 * Re-checks current repository permission at admission time and writes one
 * immutable, short-lived authorization fact. The OAuth token is not accepted
 * here; a controlled GitHub App/Bot reader must supply the permission.
 */
export async function createGitHubAuthorizationSnapshot(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    expectedLarkOpenId: string;
    repository: string;
    repositoryId: string;
    readPermission: (identity: {
      githubUserId: string;
      githubLogin: string;
      repository: string;
      repositoryId: string;
    }) => Promise<string | null>;
    now?: Date;
  },
): Promise<GitHubAuthorizationSnapshotRecord | null> {
  if (
    !validRepository(input.repository) ||
    !validRepositoryId(input.repositoryId)
  ) {
    return null;
  }
  const binding = await prisma.gitHubIdentityBinding.findUnique({
    where: {
      actorId_workspaceId: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
      },
    },
    select: {
      id: true,
      githubUserId: true,
      githubLogin: true,
      version: true,
      invalidatedAt: true,
      member: {
        select: { active: true, larkOpenId: true, githubUserId: true },
      },
    },
  });
  if (
    !binding ||
    binding.invalidatedAt ||
    !binding.member.active ||
    binding.member.larkOpenId !== input.expectedLarkOpenId ||
    binding.member.githubUserId !== binding.githubUserId
  ) {
    return null;
  }

  let permission: string | null;
  try {
    permission = await input.readPermission({
      githubUserId: binding.githubUserId,
      githubLogin: binding.githubLogin,
      repository: input.repository,
      repositoryId: input.repositoryId,
    });
  } catch {
    return null;
  }
  if (!permission || !isAllowedPermission(permission)) return null;

  const checkedAt = input.now ?? new Date();
  const expiresAt = new Date(
    checkedAt.getTime() + authorizationSnapshotTtlMilliseconds,
  );
  const snapshot = await prisma.$transaction(async (transaction) => {
    const current = await transaction.gitHubIdentityBinding.findUnique({
      where: { id: binding.id },
      select: {
        githubUserId: true,
        githubLogin: true,
        version: true,
        invalidatedAt: true,
        member: {
          select: { active: true, larkOpenId: true, githubUserId: true },
        },
      },
    });
    if (
      !current ||
      current.invalidatedAt ||
      current.githubUserId !== binding.githubUserId ||
      current.githubLogin !== binding.githubLogin ||
      current.version !== binding.version ||
      !current.member.active ||
      current.member.larkOpenId !== input.expectedLarkOpenId ||
      current.member.githubUserId !== binding.githubUserId
    ) {
      return null;
    }
    return transaction.gitHubAuthorizationSnapshot.create({
      data: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        githubIdentityBindingId: binding.id,
        bindingVersion: binding.version,
        githubUserId: binding.githubUserId,
        githubLogin: binding.githubLogin,
        repository: input.repository,
        repositoryId: input.repositoryId,
        permission: permission.toUpperCase() as 'WRITE' | 'MAINTAIN' | 'ADMIN',
        checkedAt,
        expiresAt,
      },
      select: {
        id: true,
        workspaceId: true,
        actorId: true,
        githubUserId: true,
        githubLogin: true,
        bindingVersion: true,
        repository: true,
        repositoryId: true,
        permission: true,
        checkedAt: true,
        expiresAt: true,
      },
    });
  });
  if (!snapshot || snapshot.bindingVersion === null) return null;
  return {
    ...snapshot,
    bindingVersion: snapshot.bindingVersion,
    permission: snapshot.permission.toLowerCase() as GitHubRepositoryPermission,
  };
}

/** Returns only an active binding fact; OAuth credentials are never returned. */
export async function getActiveGitHubIdentityBinding(
  prisma: PrismaClient,
  input: { workspaceId: string; actorId: string; expectedLarkOpenId: string },
): Promise<GitHubIdentityBindingRecord | null> {
  const binding = await prisma.gitHubIdentityBinding.findUnique({
    where: {
      actorId_workspaceId: {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
      },
    },
    select: {
      id: true,
      workspaceId: true,
      actorId: true,
      githubUserId: true,
      githubLogin: true,
      version: true,
      invalidatedAt: true,
      member: {
        select: { active: true, larkOpenId: true, githubUserId: true },
      },
    },
  });
  if (
    !binding ||
    binding.invalidatedAt ||
    !binding.member.active ||
    binding.member.larkOpenId !== input.expectedLarkOpenId ||
    binding.member.githubUserId !== binding.githubUserId
  ) {
    return null;
  }
  return {
    id: binding.id,
    workspaceId: binding.workspaceId,
    actorId: binding.actorId,
    githubUserId: binding.githubUserId,
    githubLogin: binding.githubLogin,
    version: binding.version,
  };
}

/**
 * GitHub comments use their verified webhook actor as the authorization
 * principal. They deliberately do not require or inspect a Feishu OAuth
 * binding, but still persist the same short-lived, immutable permission fact.
 */
export async function createGitHubWebhookAuthorizationSnapshot(
  prisma: PrismaClient,
  input: {
    workspaceId: string;
    actorId: string;
    githubUserId: string;
    repository: string;
    repositoryId: string;
    readPermission: (identity: {
      githubUserId: string;
      githubLogin: string;
      repository: string;
      repositoryId: string;
    }) => Promise<string | null>;
    now?: Date;
  },
): Promise<GitHubAuthorizationSnapshotRecord | null> {
  if (
    !/^\d+$/.test(input.githubUserId) ||
    !validRepository(input.repository) ||
    !validRepositoryId(input.repositoryId)
  ) {
    return null;
  }
  const member = await prisma.workspaceMember.findFirst({
    where: {
      id: input.actorId,
      workspaceId: input.workspaceId,
      active: true,
      githubUserId: input.githubUserId,
    },
    select: { githubUserId: true, githubLogin: true },
  });
  if (!member?.githubUserId || !member.githubLogin?.trim()) return null;

  let permission: string | null;
  try {
    permission = await input.readPermission({
      githubUserId: member.githubUserId,
      githubLogin: member.githubLogin,
      repository: input.repository,
      repositoryId: input.repositoryId,
    });
  } catch {
    return null;
  }
  if (!permission || !isAllowedPermission(permission)) return null;

  const checkedAt = input.now ?? new Date();
  const expiresAt = new Date(
    checkedAt.getTime() + authorizationSnapshotTtlMilliseconds,
  );
  const snapshot = await prisma.gitHubAuthorizationSnapshot.create({
    data: {
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      source: 'GITHUB_WEBHOOK',
      githubUserId: member.githubUserId,
      githubLogin: member.githubLogin,
      repository: input.repository,
      repositoryId: input.repositoryId,
      permission: permission.toUpperCase() as 'WRITE' | 'MAINTAIN' | 'ADMIN',
      checkedAt,
      expiresAt,
    },
    select: {
      id: true,
      workspaceId: true,
      actorId: true,
      githubUserId: true,
      githubLogin: true,
      bindingVersion: true,
      repository: true,
      repositoryId: true,
      permission: true,
      checkedAt: true,
      expiresAt: true,
    },
  });
  return {
    ...snapshot,
    // Webhook authorization is intentionally not based on a binding version.
    bindingVersion: 0,
    permission: snapshot.permission.toLowerCase() as GitHubRepositoryPermission,
  };
}

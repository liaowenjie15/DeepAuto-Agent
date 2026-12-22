import {
  allowsExecutionCapabilitySource,
  createAdmittedSnapshot,
  defaultExecutionCapabilityId,
  type InboundInvocation,
  resolveExecutionCapability,
  validateExecutionCapabilityRegistry,
} from '@deepauto/contracts';
import {
  type AuthorizedInvocation,
  authorizeInboundInvocation,
  controlConversationExecution,
  createOrGetInvocationJob,
  createOrGetPrReviewExecution,
  type ExecutionControlResult,
  findPrReviewDelivery,
  GitHubCommentIdentityConflict,
  isGitHubCommentAuthorId,
  type PrismaClient,
} from '@deepauto/db';
import type {
  GitHubPullRequestLookup,
  GitHubPullRequestReviewReader,
} from '@deepauto/github';
import {
  evaluatePilotAdmission,
  type PilotAdmissionConfiguration,
} from './pilot-admission';

export type DispatchResult =
  | { status: 'ignored' }
  | { status: 'unauthorized' }
  | { status: 'paused' }
  | { status: 'accepted'; jobId: string; created: boolean };

export type PilotAdmissionProvider =
  | PilotAdmissionConfiguration
  | (() => PilotAdmissionConfiguration);

export type InboundInvocationAdmissionResult =
  | { accepted: true }
  | { accepted: false; reason: string; isFork?: boolean };

export type InboundInvocationAdmission = (
  invocation: InboundInvocation,
  authorized: AuthorizedInvocation,
) => Promise<InboundInvocationAdmissionResult>;

export type ExecutionControlDispatchResult =
  | { status: 'ignored' }
  | { status: 'unauthorized' }
  | { status: 'controlled'; result: ExecutionControlResult };

export type PrReviewDispatchResult =
  | { status: 'ignored' }
  | { status: 'unauthorized' }
  | { status: 'paused' }
  | { status: 'unavailable' }
  | { status: 'accepted'; created: boolean };

function resolvePilotAdmission(
  provider: PilotAdmissionProvider,
): PilotAdmissionConfiguration {
  return typeof provider === 'function' ? provider() : provider;
}

export async function dispatchInboundInvocation(
  prisma: PrismaClient,
  invocation: InboundInvocation | null,
  pilotAdmission?: PilotAdmissionProvider,
  admission?: InboundInvocationAdmission,
): Promise<DispatchResult> {
  if (!invocation) return { status: 'ignored' };

  const githubCommentAuthorId =
    invocation.source === 'github' ? invocation.providerActorId : undefined;
  const capability = resolveExecutionCapability(defaultExecutionCapabilityId);
  validateExecutionCapabilityRegistry([capability]);
  if (
    !allowsExecutionCapabilitySource(capability, invocation.source) ||
    !invocation.repositoryId ||
    (invocation.source === 'github' &&
      (!isGitHubCommentAuthorId(githubCommentAuthorId) ||
        invocation.anchor === 'message' ||
        !admission))
  ) {
    return { status: 'unauthorized' };
  }

  const authorized = await authorizeInboundInvocation(prisma, invocation);
  if (!authorized) return { status: 'unauthorized' };

  if (pilotAdmission) {
    const decision = evaluatePilotAdmission(
      resolvePilotAdmission(pilotAdmission),
      invocation,
      authorized,
    );
    if (!decision.accepted) {
      await prisma.auditEvent.create({
        data: {
          workspaceId: authorized.workspaceId,
          actorId: authorized.actorId,
          action:
            decision.reason === 'paused'
              ? 'pilot.invocation_paused'
              : 'pilot.invocation_rejected',
          metadata: {
            reason: decision.reason,
            source: invocation.source,
            sourceEventId: invocation.sourceEventId,
            repositoryId: invocation.repositoryId ?? null,
          },
        },
      });
      return decision.reason === 'paused'
        ? { status: 'paused' }
        : { status: 'unauthorized' };
    }
  }

  if (admission) {
    const decision = await admission(invocation, authorized);
    if (!decision.accepted) {
      const commentId = invocation.idempotencyKey.startsWith('github:comment:')
        ? invocation.idempotencyKey.slice('github:comment:'.length)
        : null;
      await prisma.auditEvent.create({
        data: {
          workspaceId: authorized.workspaceId,
          actorId: authorized.actorId,
          action: 'github.invocation_rejected',
          metadata: {
            reason: decision.reason,
            deliveryId: invocation.sourceEventId,
            commentId,
            repositoryId: invocation.repositoryId ?? null,
            anchor: invocation.anchor,
            isFork: decision.isFork ?? null,
          },
        },
      });
      return { status: 'unauthorized' };
    }
  }

  try {
    const created = await createOrGetInvocationJob(prisma, {
      ...authorized,
      githubCommentAuthorId,
      receivedAt: new Date(authorized.receivedAt),
      idempotencyKey: invocation.idempotencyKey,
      repositoryId: invocation.repositoryId,
      capabilitySnapshot: createAdmittedSnapshot(
        defaultExecutionCapabilityId,
        invocation.source,
      ),
    });
    return {
      status: 'accepted',
      jobId: created.job.id,
      created: created.created,
    };
  } catch (error) {
    if (error instanceof GitHubCommentIdentityConflict)
      return { status: 'unauthorized' };
    throw error;
  }
}

export async function dispatchExecutionControl(
  prisma: PrismaClient,
  invocation: InboundInvocation | null,
  command: { command: 'status' | 'cancel'; scope: 'self' | 'workspace' },
): Promise<ExecutionControlDispatchResult> {
  if (!invocation) return { status: 'ignored' };

  const authorized = await authorizeInboundInvocation(prisma, invocation);
  if (!authorized) return { status: 'unauthorized' };

  return {
    status: 'controlled',
    result: await controlConversationExecution(prisma, {
      workspaceId: authorized.workspaceId,
      actorId: authorized.actorId,
      memberRole: authorized.memberRole,
      conversationKey: authorized.conversationKey,
      command: command.command,
      scope: command.scope,
    }),
  };
}

export async function dispatchPrReviewInvocation(
  prisma: PrismaClient,
  invocation: InboundInvocation | null,
  lookup: GitHubPullRequestLookup | null,
  reader: GitHubPullRequestReviewReader | undefined,
  pilotAdmission?: PilotAdmissionProvider,
): Promise<PrReviewDispatchResult> {
  if (
    !invocation ||
    !lookup ||
    invocation.source !== 'github' ||
    invocation.anchor !== 'pull-request' ||
    !invocation.repositoryId ||
    invocation.conversationKey !==
      `github:${invocation.repositoryId}:${lookup.pullRequestNumber}`
  ) {
    return { status: 'ignored' };
  }

  const authorized = await authorizeInboundInvocation(prisma, invocation);
  if (!authorized) return { status: 'unauthorized' };
  if (pilotAdmission) {
    const decision = evaluatePilotAdmission(
      resolvePilotAdmission(pilotAdmission),
      invocation,
      authorized,
    );
    if (!decision.accepted) {
      await prisma.auditEvent.create({
        data: {
          workspaceId: authorized.workspaceId,
          actorId: authorized.actorId,
          action: 'github.pr_review_admission_rejected',
          metadata: {
            reason: decision.reason,
            providerRepositoryId: invocation.repositoryId,
            pullRequestNumber: lookup.pullRequestNumber,
            sourceEventId: invocation.sourceEventId,
          },
        },
      });
      return decision.reason === 'paused'
        ? { status: 'paused' }
        : { status: 'unauthorized' };
    }
  }
  const delivery = await findPrReviewDelivery(prisma, {
    workspaceId: authorized.workspaceId,
    actorId: authorized.actorId,
    providerActorId: invocation.providerActorId,
    providerRepositoryId: invocation.repositoryId,
    repositoryFullName: lookup.repository,
    pullRequestNumber: lookup.pullRequestNumber,
    sourceEventId: invocation.sourceEventId,
  });
  if (delivery === 'duplicate') return { status: 'accepted', created: false };
  if (delivery === 'conflict') return { status: 'unauthorized' };
  if (!reader) return { status: 'unavailable' };

  let target: Awaited<ReturnType<GitHubPullRequestReviewReader['read']>>;
  try {
    target = await reader.read(lookup);
  } catch {
    return { status: 'unavailable' };
  }
  if (
    target.baseRepositoryId !== invocation.repositoryId ||
    target.headRepositoryId === null
  ) {
    return { status: 'unauthorized' };
  }

  const created = await createOrGetPrReviewExecution(prisma, {
    workspaceId: authorized.workspaceId,
    actorId: authorized.actorId,
    providerActorId: invocation.providerActorId,
    providerRepositoryId: invocation.repositoryId,
    repositoryFullName: lookup.repository,
    pullRequestNumber: lookup.pullRequestNumber,
    baseSha: target.baseSha,
    headSha: target.headSha,
    sourceEventId: invocation.sourceEventId,
  });
  return created.status === 'accepted'
    ? { status: 'accepted', created: created.created }
    : { status: 'unauthorized' };
}

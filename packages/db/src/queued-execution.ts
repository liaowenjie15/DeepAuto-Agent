import { isDeepStrictEqual } from 'node:util';
import {
  defaultExecutionCapabilityId,
  type ExecutionCapabilitySnapshot,
  resolveQueuedExecution,
} from '@deepauto/contracts';
import {
  isGitHubCommentAuthorId,
  lockGitHubCommentAuthority,
} from './authorization';
import type { Prisma } from './generated/prisma/client';
import {
  developmentTargetSelect,
  matchesDevelopmentTarget,
} from './github-automation';
import { feedbackRepositoryAuthority } from './lark-feedback';

// Shared by preflight and the re-read under the Job row lock. No instructions,
// callback material, access tokens or provider responses are needed here.
const queuedExecutionSelect = {
  id: true,
  invocationId: true,
  conversationKey: true,
  status: true,
  cancelledAt: true,
  currentAttemptNumber: true,
  capabilityId: true,
  capabilityPolicyHash: true,
  capabilityPolicy: true,
  invocation: {
    select: {
      id: true,
      workspaceId: true,
      actorId: true,
      githubCommentAuthorId: true,
      conversationKey: true,
      source: true,
      sourceEventId: true,
      repositoryId: true,
      anchor: true,
      githubAutomationRequest: {
        select: {
          ...developmentTargetSelect,
          authorizationSnapshot: {
            select: {
              source: true,
              actorId: true,
              workspaceId: true,
              repository: true,
              repositoryId: true,
              githubIdentityBindingId: true,
              bindingVersion: true,
              githubUserId: true,
              permission: true,
              expiresAt: true,
            },
          },
        },
      },
      larkDocComment: {
        select: {
          workspaceId: true,
          appId: true,
          tenantKey: true,
          senderOpenId: true,
          privateChatId: true,
          rootMessageId: true,
          repositoryId: true,
          repository: true,
          state: true,
          confirmationId: true,
          headSha: true,
          headRef: true,
          pullRequestNumber: true,
          authorization: {
            select: {
              workspaceId: true,
              actorId: true,
              githubUserId: true,
              githubIdentityBindingId: true,
              bindingVersion: true,
              repositoryId: true,
              repository: true,
              source: true,
            },
          },
          confirmation: {
            select: {
              id: true,
              actorId: true,
              workspaceId: true,
              conversationKey: true,
              anchor: true,
              source: true,
            },
          },
        },
      },
      larkMessage: {
        select: {
          id: true,
          appId: true,
          tenantKey: true,
          senderOpenId: true,
          kind: true,
          chatId: true,
          chatType: true,
          contextSource: true,
          nativeRun: {
            select: { version: true, workflowSha: true, deadlineAt: true },
          },
        },
      },
    },
  },
  repositoryAnalysis: {
    select: {
      id: true,
      feedbackAuthorizationId: true,
      jobId: true,
      workspaceId: true,
      actorId: true,
      conversationKey: true,
      appId: true,
      tenantKey: true,
      senderOpenId: true,
      repositoryId: true,
      repository: true,
      fixedCommit: true,
      policyVersion: true,
      budget: true,
      budgetHash: true,
      requestEncrypted: true,
    },
  },
  planConfirmation: {
    select: {
      confirmationInvocationId: true,
      actorId: true,
      contentHash: true,
      scopeHash: true,
      plan: {
        select: {
          id: true,
          state: true,
          allowedAction: true,
          source: true,
          sourceInvocationId: true,
          repositoryId: true,
          repository: true,
          baseRef: true,
          baseSha: true,
          contentHash: true,
          scopeHash: true,
          context: {
            select: {
              workspaceId: true,
              actorId: true,
              appId: true,
              tenantKey: true,
              senderOpenId: true,
              conversationKey: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.JobSelect;

export type QueuedExecutionJob = Prisma.JobGetPayload<{
  select: typeof queuedExecutionSelect;
}>;

export async function getQueuedExecutionJob(
  db: Pick<Prisma.TransactionClient, 'job'>,
  jobId: string,
): Promise<QueuedExecutionJob | null> {
  return db.job.findUnique({
    where: { id: jobId },
    select: queuedExecutionSelect,
  });
}

type ExecutionAuthority = {
  repository: string;
  memberId?: string;
  githubUserId?: string;
  githubLogin?: string;
  bindingId?: string;
  bindingVersion?: number;
};

// The same live facts must still authorize this Job when it is claimed.
// A GitHub-originated Job never borrows a Feishu OAuth identity.
export async function getQueuedExecutionAuthority(
  db: Pick<
    Prisma.TransactionClient,
    'workspaceMember' | 'workspaceRepository' | '$queryRaw'
  >,
  job: QueuedExecutionJob,
): Promise<ExecutionAuthority | null> {
  const { workspaceId, repositoryId, source, actorId, larkMessage } =
    job.invocation;
  if (!workspaceId || !repositoryId || !actorId) return null;
  if (source !== 'GITHUB' && job.invocation.githubCommentAuthorId !== null)
    return null;
  const repository = await db.workspaceRepository.findFirst({
    where: { workspaceId, providerRepositoryId: repositoryId, enabled: true },
    select: { id: true },
  });
  if (!repository) return null;
  const analysis = job.repositoryAnalysis;
  const feedback =
    larkMessage?.contextSource === 'FEEDBACK' ||
    analysis?.feedbackAuthorizationId != null;
  if (feedback && source !== 'FEISHU') return null;
  if (source === 'INTERNAL') return { repository: repository.id };
  const code = job.capabilityId === defaultExecutionCapabilityId;
  const feishu = source === 'FEISHU';
  const comment = job.invocation.larkDocComment;
  if (
    comment &&
    (!code ||
      !feishu ||
      larkMessage ||
      job.invocation.anchor !== 'COMMENT' ||
      comment.state !== 'WAITING_PR' ||
      comment.workspaceId !== workspaceId ||
      comment.repositoryId !== repositoryId ||
      !comment.confirmationId ||
      comment.confirmationId !== job.planConfirmation?.confirmationInvocationId)
  )
    return null;
  const senderOpenId = comment
    ? comment.senderOpenId
    : larkMessage?.senderOpenId;
  if (feishu && !senderOpenId) return null;
  const where = {
    id: actorId,
    workspaceId,
    active: true,
    ...(feishu ? { larkOpenId: senderOpenId } : {}),
  };
  const authority: ExecutionAuthority = {
    repository: repository.id,
    memberId: actorId,
  };
  if (feedback) {
    if (
      !feishu ||
      job.capabilityId !== 'repository.analyze.v1' ||
      larkMessage?.kind !== 'REPOSITORY_ANALYSIS' ||
      larkMessage.chatType !== 'GROUP' ||
      larkMessage.contextSource !== 'FEEDBACK' ||
      !analysis?.feedbackAuthorizationId ||
      job.invocation.anchor !== 'MESSAGE' ||
      analysis.actorId !== actorId ||
      analysis.workspaceId !== workspaceId ||
      analysis.repositoryId !== repositoryId ||
      analysis.jobId !== job.id ||
      analysis.appId !== larkMessage.appId ||
      analysis.tenantKey !== larkMessage.tenantKey ||
      analysis.senderOpenId !== larkMessage.senderOpenId ||
      analysis.conversationKey !== job.conversationKey
    )
      return null;
    const binding = await feedbackRepositoryAuthority(
      db,
      {
        workspaceId,
        actorId,
        senderOpenId: larkMessage.senderOpenId,
        messageId: larkMessage.id,
        repositoryId,
        repository: analysis.repository,
        authorizationId: analysis.feedbackAuthorizationId,
      },
      'dispatch',
    );
    return binding ? { ...authority, ...binding } : null;
  }
  if (!code) {
    const member = await db.workspaceMember.findFirst({
      where,
      select: { id: true },
    });
    return member ? authority : null;
  }
  if (!feishu) {
    const authorId = job.invocation.githubCommentAuthorId;
    if (source !== 'GITHUB' || !isGitHubCommentAuthorId(authorId)) return null;
    const member = await db.workspaceMember.findFirst({
      where: { ...where, githubUserId: authorId },
      select: { githubUserId: true, githubLogin: true },
    });
    return member?.githubUserId === authorId && member.githubLogin
      ? {
          ...authority,
          githubUserId: authorId,
          githubLogin: member.githubLogin,
        }
      : null;
  }
  const member = await db.workspaceMember.findFirst({
    where: { ...where, role: { in: ['OPERATOR', 'ADMIN'] } },
    select: {
      githubUserId: true,
      githubIdentityBinding: {
        select: {
          id: true,
          version: true,
          invalidatedAt: true,
          githubUserId: true,
          githubLogin: true,
        },
      },
    },
  });
  if (!member?.githubUserId) return null;
  authority.githubUserId = member.githubUserId;
  const binding = member.githubIdentityBinding;
  if (
    !binding ||
    binding.invalidatedAt ||
    binding.githubUserId !== member.githubUserId
  )
    return null;
  const request = job.invocation.githubAutomationRequest;
  if (request) {
    const grant = request.authorizationSnapshot;
    if (
      !code ||
      !feishu ||
      !larkMessage ||
      larkMessage.kind !== 'GITHUB_AUTOMATION' ||
      larkMessage.chatType !== 'GROUP' ||
      comment ||
      job.planConfirmation ||
      job.repositoryAnalysis ||
      !matchesDevelopmentTarget(request, {
        workspaceId,
        actorId,
        repositoryId,
        invocationId: job.invocationId,
        messageId: larkMessage.id,
      }) ||
      grant.source !== 'FEISHU_OAUTH' ||
      grant.workspaceId !== workspaceId ||
      grant.actorId !== actorId ||
      grant.repository !== request.repository ||
      grant.repositoryId !== repositoryId ||
      grant.bindingVersion !== binding.version ||
      grant.githubIdentityBindingId !== binding.id ||
      grant.githubUserId !== binding.githubUserId ||
      grant.expiresAt <= new Date() ||
      !['WRITE', 'MAINTAIN', 'ADMIN'].includes(grant.permission)
    )
      return null;
  } else if (larkMessage?.kind === 'GITHUB_AUTOMATION') return null;
  if (comment) {
    const grant = comment.authorization;
    if (
      !grant ||
      grant.source !== 'FEISHU_OAUTH' ||
      grant.workspaceId !== workspaceId ||
      grant.actorId !== actorId ||
      grant.repository !== comment.repository ||
      grant.repositoryId !== repositoryId ||
      grant.githubIdentityBindingId !== binding.id ||
      grant.bindingVersion !== binding.version ||
      grant.githubUserId !== binding.githubUserId
    )
      return null;
  }
  return {
    ...authority,
    githubLogin: binding.githubLogin,
    bindingId: binding.id,
    bindingVersion: binding.version,
  };
}

export type QueuedExecutionPreflight = {
  expectedJob: QueuedExecutionJob;
  authority: ExecutionAuthority;
  capabilitySnapshot: ExecutionCapabilitySnapshot;
};

export class QueuedExecutionConflict extends Error {
  constructor() {
    super('QUEUED_EXECUTION_BINDING_CHANGED');
  }
}

export async function verifyClaimedExecution(
  tx: Prisma.TransactionClient,
  jobId: string,
  attemptNumber: number,
  input: QueuedExecutionPreflight,
): Promise<ExecutionCapabilitySnapshot> {
  const expected = input.expectedJob;
  const job = await getQueuedExecutionJob(tx, jobId);
  if (
    !job ||
    !expected ||
    expected.id !== jobId ||
    expected.status !== 'QUEUED' ||
    expected.cancelledAt !== null ||
    expected.currentAttemptNumber + 1 !== attemptNumber ||
    job.invocation.id !== job.invocationId ||
    job.invocation.conversationKey !== job.conversationKey ||
    !isDeepStrictEqual(job, {
      ...expected,
      status: 'RUNNING',
      currentAttemptNumber: attemptNumber,
    })
  )
    throw new QueuedExecutionConflict();
  const plan = resolveQueuedExecution(job, job.invocation.source);
  if (!plan.ok || !isDeepStrictEqual(plan.snapshot, input.capabilitySnapshot))
    throw new QueuedExecutionConflict();
  if (
    job.invocation.source === 'GITHUB' &&
    !(await lockGitHubCommentAuthority(tx, job.invocation))
  )
    throw new QueuedExecutionConflict();
  const authority = await getQueuedExecutionAuthority(tx, job);
  if (!authority || !isDeepStrictEqual(authority, input.authority))
    throw new QueuedExecutionConflict();
  return plan.snapshot;
}

import {
  type CapabilityId,
  codexSmokeRepositoryId,
  defaultExecutionCapabilityId,
  type ExecutionPlan,
  type ExecutionProfile,
  executionProfile,
  executionProfiles,
  resolveStoredExecution,
  type StoredExecutionPolicy,
} from '@deepauto/contracts';
import { type ExecutionBinding, matchesDevelopmentTarget } from '@deepauto/db';
import type {
  ExecutorExecutionState,
  GitHubActionsExecutor,
} from '@deepauto/runner-manager';

export type ExecutionAdapter = Pick<
  GitHubActionsExecutor,
  'start' | 'getStatus' | 'cancel' | 'isConfiguredForRepository'
> & { readonly capabilityId?: CapabilityId };

export type ExecutionAdapterEntry = {
  id: CapabilityId;
  workflow: string;
  executor: ExecutionAdapter;
};

type Route = Readonly<{
  profile: ExecutionProfile;
  executor: ExecutionAdapter;
}>;

export type ExecutionRouter = {
  forQueuedJob(plan: Extract<ExecutionPlan, { ok: true }>): Route;
  forBoundExecution(binding: ExecutionBinding): Route | null;
  forControl(binding: ExecutionBinding): Route | null;
  forFeedbackRun(
    binding: ExecutionBinding,
  ): (() => Promise<ExecutorExecutionState>) | null;
};

export function isGitHubCodeAnchor(
  anchor: ExecutionBinding['attempt']['job']['invocation']['anchor'],
) {
  return (
    anchor === 'COMMENT' || anchor === 'ISSUE' || anchor === 'PULL_REQUEST'
  );
}

function noStoredPolicy(binding: StoredExecutionPolicy) {
  return (
    binding.capabilityId === null &&
    binding.capabilityPolicyHash === null &&
    binding.capabilityPolicy === null
  );
}

function boundProfile(
  binding: ExecutionBinding,
  purpose: 'active' | 'feedback',
): ExecutionProfile | null {
  const { attempt, externalRunId, externalRunAttempt } = binding;
  const { job } = attempt;
  const { invocation, repositoryAnalysis, planConfirmation } = job;
  const { source, larkMessage, repositoryId } = invocation;
  const historical = purpose === 'feedback' && binding.status !== 'RUNNING';
  if (historical) {
    // 先前失败的尝试可能已有后继，不能拿后继的状态或轮次覆盖原运行。
    const terminal = binding.status === 'TIMED_OUT' ? 'FAILED' : binding.status;
    if (
      attempt.status !== terminal ||
      attempt.number > job.currentAttemptNumber ||
      (attempt.number < job.currentAttemptNumber && terminal !== 'FAILED') ||
      (attempt.number === job.currentAttemptNumber &&
        job.status !== terminal &&
        !(terminal === 'FAILED' && job.status === 'QUEUED'))
    )
      return null;
  } else if (
    binding.status !== 'RUNNING' ||
    attempt.status !== 'RUNNING' ||
    job.status !== 'RUNNING' ||
    job.cancelledAt !== null ||
    attempt.number !== job.currentAttemptNumber
  )
    return null;
  if (
    !binding.id ||
    !externalRunId ||
    externalRunId <= 0n ||
    externalRunId > BigInt(Number.MAX_SAFE_INTEGER) ||
    binding.attemptId !== attempt.id ||
    attempt.jobId !== job.id ||
    attempt.number < 1 ||
    invocation.id !== job.invocationId ||
    !invocation.workspaceId ||
    !invocation.actorId ||
    !repositoryId ||
    (invocation.githubAutomationRequest &&
      (source !== 'FEISHU' ||
        larkMessage?.kind !== 'GITHUB_AUTOMATION' ||
        binding.capabilityId !== defaultExecutionCapabilityId ||
        purpose === 'feedback')) ||
    !job.conversationKey ||
    job.conversationKey !== invocation.conversationKey
  )
    return null;

  let profile: ExecutionProfile;
  if (binding.capabilityId === null) {
    // Legacy code only. A null Execution on a non-code Job, orphaned policy
    // or an analysis/message for another capability has no compatible route.
    if (
      invocation.larkDocComment ||
      !noStoredPolicy(binding) ||
      repositoryAnalysis ||
      (source !== 'GITHUB' && source !== 'FEISHU') ||
      !(
        noStoredPolicy(job) ||
        (job.capabilityId === defaultExecutionCapabilityId &&
          resolveStoredExecution(job, source).ok)
      )
    )
      return null;
    profile = executionProfile(defaultExecutionCapabilityId);
  } else {
    const plan = resolveStoredExecution(binding, source);
    if (
      !plan.ok ||
      binding.capabilityId !== job.capabilityId ||
      binding.capabilityPolicyHash !== job.capabilityPolicyHash ||
      !resolveStoredExecution(job, source).ok
    )
      return null;
    profile = plan.profile;
  }
  if (
    (profile.repositorySource === 'fixed-codex' &&
      repositoryId !== codexSmokeRepositoryId) ||
    (profile.runAttempt === 1 && externalRunAttempt !== 1) ||
    externalRunAttempt === null ||
    !Number.isSafeInteger(externalRunAttempt) ||
    externalRunAttempt <= 0 ||
    (source === 'FEISHU' &&
      invocation.anchor !== 'MESSAGE' &&
      !invocation.larkDocComment) ||
    (invocation.larkDocComment &&
      (profile.identity !== 'code' ||
        source !== 'FEISHU' ||
        invocation.anchor !== 'COMMENT' ||
        larkMessage)) ||
    (source !== 'FEISHU' && larkMessage) ||
    (profile.identity !== 'REPOSITORY_ANALYSIS' && repositoryAnalysis) ||
    (profile.identity !== 'code' && planConfirmation)
  )
    return null;
  switch (profile.identity) {
    case 'smoke':
      return source === 'INTERNAL' && invocation.anchor === 'MESSAGE'
        ? profile
        : null;
    case 'code': {
      if (source === 'GITHUB')
        return !planConfirmation && isGitHubCodeAnchor(invocation.anchor)
          ? profile
          : null;
      if (source !== 'FEISHU') return null;
      const comment = invocation.larkDocComment;
      if (comment)
        return comment.workspaceId === invocation.workspaceId &&
          comment.repositoryId === repositoryId &&
          (comment.state === 'WAITING_PR' ||
            (historical &&
              ['COMPLETED', 'FAILED', 'UNKNOWN'].includes(comment.state))) &&
          comment.authorizationId &&
          comment.confirmationId &&
          planConfirmation?.confirmationInvocationId ===
            comment.confirmationId &&
          planConfirmation.actorId === invocation.actorId
          ? profile
          : null;
      if (larkMessage?.kind === 'GITHUB_AUTOMATION') {
        const request = invocation.githubAutomationRequest;
        return !planConfirmation &&
          larkMessage.chatType === 'GROUP' &&
          request &&
          matchesDevelopmentTarget(request, {
            ...invocation,
            invocationId: invocation.id,
            messageId: larkMessage.id,
          })
          ? profile
          : null;
      }
      if (larkMessage?.kind === 'CHAT' && !planConfirmation) return profile;
      return larkMessage?.kind === 'PLAN_EXECUTION' &&
        planConfirmation?.confirmationInvocationId === invocation.id &&
        planConfirmation.actorId === invocation.actorId
        ? profile
        : null;
    }
    case 'REPOSITORY_ANALYSIS':
      if (
        repositoryAnalysis?.repositoryId !== repositoryId ||
        repositoryAnalysis.workspaceId !== invocation.workspaceId ||
        repositoryAnalysis.actorId !== invocation.actorId
      )
        return null;
      return larkMessage?.kind === profile.identity ? profile : null;
    case 'CODEX_FEISHU_OFFICE':
    case 'CODEX_FEISHU_QA':
      return larkMessage?.kind === profile.identity ? profile : null;
  }
}

export function createExecutionRouter(
  entries: readonly ExecutionAdapterEntry[],
): ExecutionRouter {
  const directory = new Map<CapabilityId, Route>();
  const adapters = new Set<ExecutionAdapter>();
  for (const entry of entries) {
    const profile = executionProfiles.find(({ id }) => id === entry.id);
    const { executor } = entry;
    if (
      !profile ||
      profile.policy.workflow !== entry.workflow ||
      directory.has(profile.id) ||
      adapters.has(executor) ||
      !executor ||
      (executor.capabilityId !== undefined &&
        executor.capabilityId !== entry.id) ||
      typeof executor.start !== 'function' ||
      typeof executor.getStatus !== 'function' ||
      typeof executor.cancel !== 'function' ||
      typeof executor.isConfiguredForRepository !== 'function' ||
      (profile.repositorySource === 'fixed-codex' &&
        !executor.isConfiguredForRepository(codexSmokeRepositoryId))
    )
      throw new Error('INVALID_EXECUTION_DIRECTORY');
    adapters.add(executor);
    directory.set(profile.id, Object.freeze({ profile, executor }));
  }
  if (directory.size !== executionProfiles.length)
    throw new Error('INVALID_EXECUTION_DIRECTORY');

  const resolve = (
    binding: ExecutionBinding,
    purpose: 'active' | 'feedback',
  ) => {
    const profile = boundProfile(binding, purpose);
    const route = profile && directory.get(profile.id);
    const repositoryId = binding.attempt.job.invocation.repositoryId;
    return route &&
      repositoryId &&
      route.executor.isConfiguredForRepository(repositoryId)
      ? route
      : null;
  };
  const forBoundExecution = (binding: ExecutionBinding) =>
    resolve(binding, 'active');

  return Object.freeze({
    forQueuedJob(plan: Extract<ExecutionPlan, { ok: true }>) {
      const route = directory.get(plan.profile.id);
      if (!route || plan.snapshot.id !== route.profile.id)
        throw new Error('UNAVAILABLE_CAPABILITY');
      return route;
    },
    forBoundExecution,
    forControl: forBoundExecution,
    forFeedbackRun(binding: ExecutionBinding) {
      const route = resolve(binding, 'feedback');
      const { id: executionId, externalRunId, externalRunAttempt } = binding;
      if (
        !route ||
        !externalRunId ||
        !externalRunAttempt ||
        !['code', 'REPOSITORY_ANALYSIS'].includes(route.profile.identity)
      )
        return null;
      // 调查只拿到已经绑定的查询，不能向它注入另一个运行编号或执行控制操作。
      return async () => {
        const result = await route.executor.getStatus({
          executionId,
          externalRunId,
          externalRunAttempt,
        });
        if (result.externalRunId !== externalRunId)
          throw new Error('Feedback run identity mismatch');
        return result.state;
      };
    },
  });
}

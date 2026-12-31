import {
  allowsExecutionCapabilitySource,
  codexSmokeReferenceFromSourceEvent,
  codexSmokeRepositoryId,
  type ExecutionProfile,
  executionProfiles,
  isCurrentRepositoryAnalysisBudget,
  isNativeCapability,
  nativeCapability,
  repositoryAnalysisRequestSchema,
} from '@deepauto/contracts';
import {
  analysisAAD,
  analysisHash,
  analysisPolicyVersion,
  type LarkTokenCipher,
  matchesDevelopmentTarget,
  type QueuedExecutionJob,
} from '@deepauto/db';
import { isGitHubCodeAnchor } from './execution-router';

export type QueuedExecutionScope = {
  analysisEnabled?: boolean;
  analysisCipher?: LarkTokenCipher;
  configuredRepository?: string;
  smokeWorkspaceId?: string;
  feishuCodexEnabled?: boolean;
  larkTrust?: {
    appId: string;
    tenantKey: string;
    workspaceId: string;
    allowedGroupChatIds?: readonly string[];
  };
};

export function queuedScopeFailure(
  job: QueuedExecutionJob,
  scope: QueuedExecutionScope,
) {
  const profile = executionProfiles.find(({ id }) => id === job.capabilityId);
  if (!profile) return 'UNKNOWN_CAPABILITY';
  const { invocation } = job;
  if (
    !allowsExecutionCapabilitySource(
      profile.policy,
      invocation.source.toLowerCase(),
    )
  )
    return 'SOURCE_DENIED';
  if (
    profile.identity === 'smoke' &&
    (!scope.smokeWorkspaceId ||
      invocation.workspaceId !== scope.smokeWorkspaceId ||
      invocation.actorId !== 'internal:codex-smoke' ||
      invocation.sourceEventId !== job.conversationKey ||
      !codexSmokeReferenceFromSourceEvent(
        invocation.workspaceId,
        invocation.sourceEventId,
      ))
  )
    return 'INVALID_SMOKE_SCOPE';
  if (profile.identity === 'REPOSITORY_ANALYSIS' && !scope.analysisEnabled)
    return 'UNAVAILABLE_CAPABILITY';
  if (
    profile.dispatchFailure === 'feishu-rejection' &&
    !scope.feishuCodexEnabled
  )
    return 'UNAVAILABLE_CAPABILITY';
  return null;
}

function matchesAnalysis(job: QueuedExecutionJob, scope: QueuedExecutionScope) {
  const row = job.repositoryAnalysis;
  const { invocation } = job;
  const message = invocation.larkMessage;
  if (
    !row ||
    !message ||
    !scope.analysisCipher ||
    row.jobId !== job.id ||
    row.actorId !== invocation.actorId ||
    row.workspaceId !== invocation.workspaceId ||
    row.conversationKey !== job.conversationKey ||
    row.appId !== message.appId ||
    row.tenantKey !== message.tenantKey ||
    row.senderOpenId !== message.senderOpenId ||
    row.repositoryId !== invocation.repositoryId ||
    row.repository !== scope.configuredRepository ||
    row.policyVersion !== analysisPolicyVersion ||
    !isCurrentRepositoryAnalysisBudget(row.budget) ||
    row.budgetHash !== analysisHash(row.budget)
  )
    return false;
  try {
    const request = repositoryAnalysisRequestSchema.parse(
      JSON.parse(
        scope.analysisCipher.decrypt(
          row.requestEncrypted,
          analysisAAD(row, 'request'),
        ),
      ),
    );
    return (
      request.repositoryId === row.repositoryId &&
      request.repository === row.repository &&
      request.commit === row.fixedCommit &&
      analysisHash(request.budget) === row.budgetHash
    );
  } catch {
    return false;
  }
}

function matchesCodeJob(job: QueuedExecutionJob, scope: QueuedExecutionScope) {
  const { invocation, planConfirmation: confirmation } = job;
  if (invocation.source === 'GITHUB')
    return (
      !confirmation &&
      !invocation.larkMessage &&
      isGitHubCodeAnchor(invocation.anchor)
    );
  const comment = invocation.larkDocComment;
  if (comment) {
    const trust = scope.larkTrust;
    const control = comment.confirmation;
    if (
      !trust ||
      !confirmation ||
      !control ||
      invocation.source !== 'FEISHU' ||
      invocation.anchor !== 'COMMENT' ||
      invocation.larkMessage ||
      comment.state !== 'WAITING_PR' ||
      !comment.senderOpenId ||
      !comment.rootMessageId ||
      !comment.privateChatId ||
      comment.appId !== trust.appId ||
      comment.tenantKey !== trust.tenantKey ||
      comment.workspaceId !== trust.workspaceId ||
      comment.workspaceId !== invocation.workspaceId ||
      comment.repositoryId !== invocation.repositoryId ||
      comment.repository !== scope.configuredRepository ||
      control.id !== comment.confirmationId ||
      control.actorId !== invocation.actorId ||
      control.workspaceId !== invocation.workspaceId ||
      control.source !== 'FEISHU' ||
      control.anchor !== 'MESSAGE' ||
      control.conversationKey !== job.conversationKey
    )
      return false;
    const { plan } = confirmation;
    const { context } = plan;
    return (
      plan.source === 'DOC_COMMENT' &&
      plan.sourceInvocationId === invocation.id &&
      confirmation.confirmationInvocationId === control.id &&
      confirmation.actorId === invocation.actorId &&
      confirmation.contentHash === plan.contentHash &&
      confirmation.scopeHash === plan.scopeHash &&
      plan.state === 'EXECUTION_QUEUED' &&
      plan.allowedAction === job.capabilityId &&
      plan.repository === comment.repository &&
      plan.repositoryId === invocation.repositoryId &&
      plan.baseRef === 'main' &&
      /^[a-f0-9]{40}$/.test(plan.baseSha) &&
      context.workspaceId === invocation.workspaceId &&
      context.actorId === invocation.actorId &&
      context.conversationKey === job.conversationKey &&
      context.appId === comment.appId &&
      context.tenantKey === comment.tenantKey &&
      context.senderOpenId === comment.senderOpenId
    );
  }
  const message = invocation.larkMessage;
  if (!message) return false;
  const request = invocation.githubAutomationRequest;
  if (message.kind === 'GITHUB_AUTOMATION')
    return (
      !confirmation &&
      message.chatType === 'GROUP' &&
      !!request &&
      request.repository === scope.configuredRepository &&
      matchesDevelopmentTarget(request, {
        ...invocation,
        invocationId: invocation.id,
        messageId: message.id,
      })
    );
  if (message.kind === 'CHAT') return !confirmation;
  if (message.kind !== 'PLAN_EXECUTION' || !confirmation) return false;
  const { plan } = confirmation;
  const { context } = plan;
  return (
    confirmation.confirmationInvocationId === invocation.id &&
    confirmation.actorId === invocation.actorId &&
    confirmation.contentHash === plan.contentHash &&
    confirmation.scopeHash === plan.scopeHash &&
    plan.state === 'EXECUTION_QUEUED' &&
    plan.allowedAction === job.capabilityId &&
    plan.repositoryId === invocation.repositoryId &&
    plan.repository === scope.configuredRepository &&
    plan.baseRef === 'main' &&
    /^[a-f0-9]{40}$/i.test(plan.baseSha) &&
    context.workspaceId === invocation.workspaceId &&
    context.actorId === invocation.actorId &&
    context.conversationKey === job.conversationKey &&
    context.appId === message.appId &&
    context.tenantKey === message.tenantKey &&
    context.senderOpenId === message.senderOpenId
  );
}

export function matchesQueuedIdentity(
  job: QueuedExecutionJob,
  profile: ExecutionProfile,
  scope: QueuedExecutionScope,
): boolean {
  const { invocation } = job;
  const message = invocation.larkMessage;
  if (
    !job.conversationKey ||
    invocation.conversationKey !== job.conversationKey ||
    (invocation.githubAutomationRequest &&
      (profile.identity !== 'code' ||
        invocation.source !== 'FEISHU' ||
        message?.kind !== 'GITHUB_AUTOMATION' ||
        !!invocation.larkDocComment)) ||
    (profile.repositorySource === 'fixed-codex' &&
      invocation.repositoryId !== codexSmokeRepositoryId) ||
    (profile.identity !== 'REPOSITORY_ANALYSIS' && job.repositoryAnalysis) ||
    (profile.identity !== 'code' && job.planConfirmation)
  )
    return false;
  if (invocation.larkDocComment)
    return (
      profile.identity === 'code' &&
      invocation.source === 'FEISHU' &&
      matchesCodeJob(job, scope)
    );
  if (invocation.source === 'FEISHU') {
    const trust = scope.larkTrust;
    if (
      !trust ||
      !message ||
      invocation.anchor !== 'MESSAGE' ||
      !message.appId ||
      !message.tenantKey ||
      !message.senderOpenId ||
      !message.chatId ||
      trust.workspaceId !== invocation.workspaceId ||
      trust.appId !== message.appId ||
      trust.tenantKey !== message.tenantKey ||
      (message.chatType === 'GROUP' &&
        !trust.allowedGroupChatIds?.includes(message.chatId))
    )
      return false;
  }
  switch (profile.identity) {
    case 'smoke':
      return invocation.anchor === 'MESSAGE' && !message;
    case 'code':
      return matchesCodeJob(job, scope);
    case 'CODEX_FEISHU_QA':
      // 多个版本共用消息类型。只有未绑定且仍有效的本次原生准入能派发原生作业。
      return (
        message?.kind === profile.identity &&
        message.contextSource === 'UNCLASSIFIED' &&
        (isNativeCapability(profile.id)
          ? message.nativeRun?.workflowSha === null &&
            nativeCapability(message.nativeRun.version) === profile.id &&
            message.nativeRun.deadlineAt.getTime() > Date.now()
          : message.nativeRun === null)
      );
    case 'CODEX_FEISHU_OFFICE':
      return (
        message?.kind === profile.identity &&
        /^[a-f0-9]{64}$/.test(message.contextSource) &&
        message.contextSource !== job.capabilityPolicyHash
      );
    case 'REPOSITORY_ANALYSIS':
      return message?.kind === profile.identity && matchesAnalysis(job, scope);
  }
}

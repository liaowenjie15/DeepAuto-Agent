import {
  codexFeishuOfficeCapabilityId,
  codexFeishuRunAttempt,
  codexSmokeCapabilityId,
  codexSmokeReconciliationGraceMilliseconds,
  codexSmokeRunAttempt,
  type ExecutionResult,
  isFeishuCodexCapability,
} from '@deepauto/contracts';
import {
  acceptExpiredExecutionCallback,
  getActiveBoundExecutions,
  getExpiredBoundExecutionCallbacks,
  requestJobCancellation,
  settleOverdueCodexQuestionExecutions,
} from '@deepauto/db';
import type { GitHubActionsExecutor } from '@deepauto/runner-manager';
import {
  type ExecuteQueuedGitHubActionsJobDependencies,
  releaseGitHubActionsExecutionConversation,
  renewGitHubActionsExecutionConversation,
} from './execute-job';

const defaultIntervalMilliseconds = 1_000;
const leaseRenewalIntervalMilliseconds = 30_000;

export type GitHubActionsExecutionReconciler = {
  reconcileOnce(): Promise<number>;
  stop(): void;
};

export type GitHubActionsExecutionReconcilerDependencies = Pick<
  ExecuteQueuedGitHubActionsJobDependencies,
  | 'prisma'
  | 'redis'
  | 'analysisExecutor'
  | 'smokeExecutor'
  | 'feishuCodexExecutor'
  | 'feishuOfficeExecutor'
> & {
  githubActionsExecutor: Pick<GitHubActionsExecutor, 'getStatus'>;
  now?: () => Date;
};

export function resultForState(
  state: Awaited<ReturnType<GitHubActionsExecutor['getStatus']>>['state'],
  now: Date,
  capabilityId?: string | null,
): ExecutionResult | null {
  if (state === 'timed_out') {
    return {
      status: 'TIMED_OUT',
      failureCategory: 'TIMEOUT',
      safeSummary: 'GitHub Actions reported a timeout.',
      retryable: true,
      artifacts: [],
      finishedAt: now.toISOString(),
    };
  }
  if (state === 'completed') {
    return {
      status: 'FAILED',
      failureCategory: 'CALLBACK_REJECTED',
      safeSummary:
        capabilityId === codexSmokeCapabilityId
          ? 'GitHub Actions finished without an accepted Codex smoke answer.'
          : isFeishuCodexCapability(capabilityId ?? null)
            ? 'GitHub Actions finished without an accepted Feishu Codex answer.'
            : 'GitHub Actions finished without an accepted code task result.',
      retryable: false,
      artifacts: [],
      finishedAt: now.toISOString(),
    };
  }
  if (state === 'cancelled') {
    return {
      status: 'CANCELLED',
      failureCategory: 'CANCELLED',
      safeSummary: 'GitHub Actions was cancelled after the callback deadline.',
      retryable: false,
      artifacts: [],
      finishedAt: now.toISOString(),
    };
  }
  if (state === 'failed') {
    return {
      status: 'FAILED',
      failureCategory: 'VALIDATION_FAILED',
      safeSummary: 'GitHub Actions failed after the callback deadline.',
      retryable: false,
      artifacts: [],
      finishedAt: now.toISOString(),
    };
  }
  return null;
}

export function startGitHubActionsExecutionReconciler(
  dependencies: GitHubActionsExecutionReconcilerDependencies,
  intervalMilliseconds = defaultIntervalMilliseconds,
): GitHubActionsExecutionReconciler {
  if (!Number.isInteger(intervalMilliseconds) || intervalMilliseconds <= 0) {
    throw new Error('GitHub Actions reconciler interval must be positive');
  }
  const now = dependencies.now ?? (() => new Date());
  let reconciling = false;
  let settlingOverdueQuestions = false;
  let lastLeaseRenewalAt = 0;
  const settleOverdueQuestions = async () => {
    if (settlingOverdueQuestions) return 0;
    settlingOverdueQuestions = true;
    let settled: string[];
    try {
      settled = await settleOverdueCodexQuestionExecutions(
        dependencies.prisma,
        now(),
      );
    } finally {
      settlingOverdueQuestions = false;
    }
    for (const executionId of settled) {
      // The release Outbox survives a failed immediate Redis release.
      await releaseGitHubActionsExecutionConversation(
        executionId,
        dependencies,
      ).catch(() => undefined);
    }
    return settled.length;
  };
  const reconcileOnce = async () => {
    // An in-flight GitHub read must not hold the local timeout sweep open.
    const settled = await settleOverdueQuestions();
    if (reconciling) return settled;
    reconciling = true;
    try {
      const current = now();
      if (
        current.getTime() - lastLeaseRenewalAt >=
        leaseRenewalIntervalMilliseconds
      ) {
        lastLeaseRenewalAt = current.getTime();
        const activeExecutions = await getActiveBoundExecutions(
          dependencies.prisma,
        );
        for (const execution of activeExecutions) {
          try {
            const renewed = await renewGitHubActionsExecutionConversation(
              execution.conversationKey,
              execution.executionId,
              dependencies,
            );
            if (renewed) continue;
          } catch {}
          await requestJobCancellation(dependencies.prisma, {
            jobId: execution.jobId,
            requestedByActorId: execution.actorId,
            now: current,
          });
        }
      }
      const expired = await getExpiredBoundExecutionCallbacks(
        dependencies.prisma,
        current,
      );
      let reconciled = 0;
      for (const execution of expired) {
        const isSmoke = execution.capabilityId === codexSmokeCapabilityId;
        const isFeishuCodex = isFeishuCodexCapability(execution.capabilityId);
        if (
          (isSmoke && execution.externalRunAttempt !== codexSmokeRunAttempt) ||
          (isFeishuCodex &&
            execution.externalRunAttempt !== codexFeishuRunAttempt)
        )
          continue;
        const deadline =
          isSmoke || isFeishuCodex
            ? execution.callbackExpiresAt.getTime() +
              codexSmokeReconciliationGraceMilliseconds
            : Number.POSITIVE_INFINITY;
        const executor = isSmoke
          ? dependencies.smokeExecutor
          : isFeishuCodex
            ? execution.capabilityId === codexFeishuOfficeCapabilityId
              ? dependencies.feishuOfficeExecutor
              : dependencies.feishuCodexExecutor
            : execution.capabilityId === 'repository.analyze.v1'
              ? dependencies.analysisExecutor
              : execution.capabilityId === 'repository.change-pr.v1' ||
                  execution.capabilityId === null
                ? dependencies.githubActionsExecutor
                : undefined;
        if (!executor || now().getTime() >= deadline) continue;
        let state: Awaited<
          ReturnType<GitHubActionsExecutor['getStatus']>
        >['state'];
        try {
          state = (
            await executor.getStatus({
              executionId: execution.executionId,
              externalRunId: execution.externalRunId,
            })
          ).state;
        } catch {
          state = 'unknown';
        }
        const observedAt = now();
        if (observedAt.getTime() >= deadline) continue;
        const result = resultForState(
          state,
          observedAt,
          execution.capabilityId,
        );
        if (!result) continue;
        const accepted = await acceptExpiredExecutionCallback(
          dependencies.prisma,
          execution,
          result,
          observedAt,
        );
        if (!accepted.accepted) continue;
        reconciled += 1;
      }
      return settled + reconciled;
    } finally {
      reconciling = false;
    }
  };
  const timer = setInterval(() => {
    void reconcileOnce().catch(() => undefined);
  }, intervalMilliseconds);
  void reconcileOnce().catch(() => undefined);

  return { reconcileOnce, stop: () => clearInterval(timer) };
}

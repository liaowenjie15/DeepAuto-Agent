import {
  codexSmokeCapabilityId,
  type ExecutionResult,
  executionReconciliationGraceMilliseconds,
  isFeishuCodexCapability,
} from '@deepauto/contracts';
import {
  acceptExpiredExecutionCallback,
  getActiveBoundExecutions,
  getExpiredBoundExecutionCallbacks,
  requestJobCancellation,
  settleOverdueBoundExecutions,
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
  'prisma' | 'redis' | 'router'
> & {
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
            : capabilityId === 'repository.analyze.v1'
              ? 'GitHub Actions finished without an accepted repository analysis report.'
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
  let settlingOverdue = false;
  let lastLeaseRenewalAt = 0;
  const settleOverdue = async () => {
    if (settlingOverdue) return 0;
    settlingOverdue = true;
    let settled: string[];
    try {
      settled = await settleOverdueBoundExecutions(dependencies.prisma, now());
    } finally {
      settlingOverdue = false;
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
  const renewLeases = async (current: Date) => {
    if (
      current.getTime() - lastLeaseRenewalAt <
      leaseRenewalIntervalMilliseconds
    )
      return;
    lastLeaseRenewalAt = current.getTime();
    const activeExecutions = await getActiveBoundExecutions(
      dependencies.prisma,
      current,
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
        expectedStatus: 'RUNNING',
        expectedAttemptNumber: execution.attemptNumber,
        now: current,
      });
    }
  };
  const reconcileOnce = async () => {
    // An in-flight provider read must not delay local expiry or lease renewal
    // for unrelated attempts that are still inside their own recovery window.
    const settled = await settleOverdue();
    const current = now();
    await renewLeases(current);
    if (reconciling) return settled;
    reconciling = true;
    try {
      const expired = await getExpiredBoundExecutionCallbacks(
        dependencies.prisma,
        current,
      );
      let reconciled = 0;
      for (const execution of expired) {
        const route = dependencies.router.forBoundExecution(execution.binding);
        if (!route) {
          console.warn(
            'Execution reconciliation skipped: INVALID_EXECUTION_BINDING',
          );
          continue;
        }
        const deadline =
          execution.callbackExpiresAt.getTime() +
          executionReconciliationGraceMilliseconds;
        if (now().getTime() >= deadline) continue;
        let state: Awaited<
          ReturnType<GitHubActionsExecutor['getStatus']>
        >['state'];
        try {
          const observed = await route.executor.getStatus({
            executionId: execution.executionId,
            externalRunId: execution.externalRunId,
            externalRunAttempt: execution.externalRunAttempt ?? undefined,
          });
          state =
            observed.externalRunId === execution.externalRunId
              ? observed.state
              : 'unknown';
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

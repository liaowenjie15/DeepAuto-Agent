import {
  claimNextPrReview,
  findUnfinishedPrReviewRuns,
  finishPrReviewWithoutCallback,
  type PrismaClient,
  recordPrReviewDispatchOutcome,
} from '@deepauto/db';
import type { GitHubAppCredentials } from '@deepauto/github';
import type { GitHubActionsReviewExecutor } from '@deepauto/runner-manager';
import {
  publishNextPrReview,
  reconcilePrReviewPublications,
} from './pr-review-publication';

export function startPrReviewRuntime(
  prisma: PrismaClient,
  executor: GitHubActionsReviewExecutor,
  publication?: { botUserId: string; credentials: GitHubAppCredentials },
  intervalMilliseconds = 5_000,
): { close(): Promise<void> } {
  let closed = false;
  let active: Promise<void> | undefined;
  let reconciling: Promise<void> | undefined;
  let publishing: Promise<void> | undefined;
  let checkingPublication: Promise<void> | undefined;
  const tick = () => {
    if (closed || active) return;
    active = (async () => {
      const claimed = await claimNextPrReview(prisma, {
        id: executor.repositoryId,
        fullName: executor.repository,
      });
      if (!claimed) return;
      try {
        await executor.start({
          executionId: claimed.id,
          bootstrapCapability: claimed.bootstrapCapability,
        });
        await recordPrReviewDispatchOutcome(prisma, claimed.id, true);
      } catch {
        // A dispatch request can succeed even when its response is lost.
        // Leave the claim in an unknown state; never issue a second dispatch.
        await recordPrReviewDispatchOutcome(prisma, claimed.id, false);
      }
    })()
      .catch(() => {})
      .finally(() => {
        active = undefined;
      });
  };
  const interval = setInterval(tick, intervalMilliseconds);
  const reconcile = () => {
    if (closed || reconciling) return;
    reconciling = (async () => {
      const unfinishedRuns = await findUnfinishedPrReviewRuns(prisma);
      for (const unfinished of unfinishedRuns) {
        try {
          const run = await executor.getRun(unfinished.runId);
          if (run.status === 'completed') {
            await finishPrReviewWithoutCallback(prisma, {
              executionId: unfinished.executionId,
              runId: unfinished.runId,
              conclusion: run.conclusion,
            });
          }
        } catch {
          // Read-only reconciliation can retry at the next interval.
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        reconciling = undefined;
      });
  };
  const reconciliationInterval = setInterval(reconcile, 60_000);
  const publicationConfig = publication
    ? {
        ...publication,
        repository: executor.repository,
        repositoryId: executor.repositoryId,
      }
    : undefined;
  const publish = () => {
    if (closed || publishing || !publicationConfig) return;
    publishing = publishNextPrReview(prisma, publicationConfig)
      .catch(() => {})
      .finally(() => {
        publishing = undefined;
      });
  };
  const reconcilePublication = () => {
    if (closed || checkingPublication || !publicationConfig) return;
    checkingPublication = reconcilePrReviewPublications(
      prisma,
      publicationConfig,
    )
      .catch(() => {})
      .finally(() => {
        checkingPublication = undefined;
      });
  };
  const publicationInterval = setInterval(publish, intervalMilliseconds);
  const publicationReconciliationInterval = setInterval(
    reconcilePublication,
    60_000,
  );
  tick();
  publish();
  return {
    async close() {
      closed = true;
      clearInterval(interval);
      clearInterval(reconciliationInterval);
      clearInterval(publicationInterval);
      clearInterval(publicationReconciliationInterval);
      await active;
      await reconciling;
      await publishing;
      await checkingPublication;
    },
  };
}

import { expect, mock, test } from 'bun:test';
import { GitHubActionsAnalysisExecutor } from '../../src/github-actions-analysis-executor';

test('dispatches only the analysis workflow and denies cancellation of a run with another execution name', async () => {
  const dispatch = mock(async () => {});
  const cancelRun = mock(async () => {});
  const executor = new GitHubActionsAnalysisExecutor(
    { repository: 'owner/repo', repositoryId: '42' },
    {
      dispatch,
      cancelRun,
      getRun: async () => ({
        id: 99,
        runAttempt: 1,
        status: 'in_progress',
        conclusion: null,
        displayTitle: 'DeepAuto analysis different-execution',
        url: 'https://github.com/owner/repo/actions/runs/99',
      }),
    },
  );
  await executor.start({
    executionId: 'analysis-1',
    bootstrapCapability: 'a'.repeat(43),
  });
  expect(dispatch).toHaveBeenCalledWith({
    repository: 'owner/repo',
    workflow: 'deepauto-analyze.yml',
    ref: 'main',
    inputs: {
      execution_id: 'analysis-1',
      bootstrap_capability: 'a'.repeat(43),
    },
  });
  await expect(
    executor.cancel({
      executionId: 'analysis-1',
      externalRunId: 99n,
      externalRunAttempt: 1,
    }),
  ).rejects.toThrow('identity mismatch');
  expect(cancelRun).not.toHaveBeenCalled();
});

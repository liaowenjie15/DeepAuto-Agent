import { expect, mock, test } from 'bun:test';
import type {
  GitHubWorkflowController,
  GitHubWorkflowDispatch,
} from '@deepauto/github';
import { GitHubActionsReviewExecutor } from '../../src/github-actions-review-executor';

test('评审调查只读取绑定仓库和原轮次，完整标题、运行编号和轮次必须同时匹配', async () => {
  const target = { repository: 'example/synthetic', repositoryId: '42' };
  const input = {
    ...target,
    executionId: 'review-1',
    externalRunId: 71n,
    externalRunAttempt: 2,
  };
  const original = {
    id: 71,
    runAttempt: 2,
    displayTitle: 'DeepAuto review review-1',
    status: 'completed',
    conclusion: 'timed_out',
    url: 'https://example.test/synthetic',
  };
  let result = original;
  const controller = {
    dispatch: mock(),
    cancelRun: mock(),
    getRun: mock(async () => result),
  };
  const executor = new GitHubActionsReviewExecutor(
    { ...target, workflowRef: 'main' },
    controller,
  );
  await expect(executor.getBoundStatus(input)).resolves.toBe('timed_out');
  expect(controller.getRun).toHaveBeenCalledWith({
    repository: target.repository,
    runId: 71,
    runAttempt: 2,
  });
  for (const invalid of [
    { repositoryId: '43' },
    { repository: 'example/other' },
    { externalRunAttempt: 0 },
    { externalRunId: BigInt(Number.MAX_SAFE_INTEGER) + 1n },
  ])
    await expect(
      executor.getBoundStatus({ ...input, ...invalid }),
    ).rejects.toThrow();
  expect(controller.getRun).toHaveBeenCalledTimes(1);
  for (const invalid of [
    { id: 72 },
    { runAttempt: 1 },
    { displayTitle: 'DeepAuto review review-10' },
    { displayTitle: 'DeepAuto execution review-1' },
  ]) {
    result = { ...original, ...invalid };
    await expect(executor.getBoundStatus(input)).rejects.toThrow(
      'identity mismatch',
    );
  }
  expect(controller.dispatch).not.toHaveBeenCalled();
  expect(controller.cancelRun).not.toHaveBeenCalled();
});

test('dispatches only the fixed read-only review workflow and execution binding', async () => {
  const dispatched: GitHubWorkflowDispatch[] = [];
  const controller: GitHubWorkflowController = {
    dispatch: async (input) => {
      dispatched.push(input);
    },
    getRun: async () => {
      throw new Error('Not needed');
    },
    cancelRun: async () => {
      throw new Error('Not needed');
    },
  };
  const executor = new GitHubActionsReviewExecutor(
    {
      repository: 'deepauto/test-repository',
      repositoryId: '42',
      workflowRef: 'main',
    },
    controller,
  );
  await executor.start({
    executionId: 'review-1',
    bootstrapCapability: 'x'.repeat(64),
  });
  expect(dispatched).toEqual([
    {
      repository: 'deepauto/test-repository',
      workflow: 'deepauto-review.yml',
      ref: 'main',
      inputs: {
        execution_id: 'review-1',
        bootstrap_capability: 'x'.repeat(64),
      },
    },
  ]);
});

import { expect, test } from 'bun:test';
import type {
  GitHubWorkflowController,
  GitHubWorkflowDispatch,
} from '@deepauto/github';
import { GitHubActionsReviewExecutor } from '../../src/github-actions-review-executor';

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

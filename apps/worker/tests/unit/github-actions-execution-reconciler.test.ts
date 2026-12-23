import { expect, test } from 'bun:test';
import { executionResultSchema } from '@deepauto/contracts';
import {
  resultForState,
  startGitHubActionsExecutionReconciler,
} from '../../src/github-actions-execution-reconciler';

test('rejects an invalid GitHub Actions reconciliation interval', () => {
  expect(() => startGitHubActionsExecutionReconciler({} as never, 0)).toThrow(
    'interval must be positive',
  );
});

test('does not synthesize a terminal callback for active or unknown runs', () => {
  const now = new Date('2026-10-26T00:00:00.000Z');

  expect(resultForState('queued', now)).toBeNull();
  expect(resultForState('running', now)).toBeNull();
  expect(resultForState('cancelling', now)).toBeNull();
  expect(resultForState('unknown', now)).toBeNull();
});

test('synthesizes a callback only for a confirmed terminal run', () => {
  const now = new Date('2026-10-26T00:00:00.000Z');

  expect(resultForState('completed', now)).toMatchObject({
    status: 'FAILED',
    failureCategory: 'CALLBACK_REJECTED',
    retryable: false,
  });
  expect(resultForState('failed', now)).toMatchObject({
    status: 'FAILED',
    retryable: false,
  });
  expect(resultForState('cancelled', now)).toMatchObject({
    status: 'CANCELLED',
    retryable: false,
  });
  expect(
    executionResultSchema.parse(resultForState('timed_out', now)),
  ).toMatchObject({
    status: 'TIMED_OUT',
    failureCategory: 'TIMEOUT',
  });
});

test('E05 never infers an answer or a CLI failure from provider status for either question policy', () => {
  const now = new Date('2026-12-19T00:00:00.000Z');
  for (const capability of ['codex.smoke.v1', 'codex.feishu-qa.v1']) {
    for (const active of [
      'queued',
      'running',
      'cancelling',
      'unknown',
    ] as const)
      expect(resultForState(active, now, capability)).toBeNull();
    for (const [state, status, failureCategory] of [
      ['completed', 'FAILED', 'CALLBACK_REJECTED'],
      ['failed', 'FAILED', 'VALIDATION_FAILED'],
      ['cancelled', 'CANCELLED', 'CANCELLED'],
      ['timed_out', 'TIMED_OUT', 'TIMEOUT'],
    ] as const) {
      const result = resultForState(state, now, capability);
      expect(result).toMatchObject({
        status,
        failureCategory,
        finishedAt: now.toISOString(),
      });
      expect(result?.safeSummary).not.toContain('EXECUTE_CLI');
      expect(result).not.toHaveProperty('answerText');
    }
  }
});

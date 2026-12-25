import { expect, test } from 'bun:test';
import {
  createAdmittedSnapshot,
  resolveQueuedExecution,
} from '@deepauto/contracts';
import type { ExecutionBinding } from '@deepauto/db';
import {
  type ExpectedExecution,
  executionMatrix,
  executionProbe,
  syntheticRepository,
} from '../../../../tests/fixtures/execution-matrix';
import { createExecutionRouter } from '../../src/execution-router';

function syntheticBinding(row: ExpectedExecution): ExecutionBinding {
  const snapshot = createAdmittedSnapshot(row.id, row.sources[0]);
  const policy = {
    capabilityId: row.id,
    capabilityPolicyHash: row.policyHash,
    capabilityPolicy: snapshot.policy,
  };
  const { repositoryId } = syntheticRepository(row);
  const source = row.kind
    ? 'FEISHU'
    : row.id === 'codex.smoke.v1'
      ? 'INTERNAL'
      : 'GITHUB';
  return {
    id: 'execution',
    attemptId: 'attempt',
    status: 'RUNNING',
    externalRunId: 42n,
    externalRunAttempt: 1,
    ...policy,
    attempt: {
      id: 'attempt',
      jobId: 'job',
      number: 1,
      status: 'RUNNING',
      job: {
        ...policy,
        id: 'job',
        invocationId: 'invocation',
        currentAttemptNumber: 1,
        status: 'RUNNING',
        cancelledAt: null,
        conversationKey: 'conversation',
        planConfirmation: null,
        repositoryAnalysis:
          row.kind === 'REPOSITORY_ANALYSIS'
            ? { repositoryId, workspaceId: 'workspace', actorId: 'actor' }
            : null,
        invocation: {
          id: 'invocation',
          workspaceId: 'workspace',
          actorId: 'actor',
          conversationKey: 'conversation',
          repositoryId,
          source,
          anchor: source === 'GITHUB' ? 'COMMENT' : 'MESSAGE',
          githubAutomationRequest: null,
          larkDocComment: null,
          larkMessage: row.kind ? { kind: row.kind } : null,
        },
      },
    },
  };
}

test('P2-A04: incomplete, duplicate, extra and mismatched adapters fail before work', () => {
  const probes = executionMatrix.map(executionProbe);
  const first = probes[0];
  if (!first) throw new Error('Missing test probe');
  for (const invalid of [
    probes.slice(1),
    [...probes, first],
    [...probes.slice(1), { ...first, workflow: 'deepauto-review.yml' }],
    [...probes, { ...first, id: 'repository.review-pr.v1' }],
    [...probes.slice(1), { ...first, executor: probes[1]?.executor }],
    [
      ...probes.slice(1),
      { ...first, executor: { ...first.executor, cancel: undefined } },
    ],
  ]) {
    expect(() => Reflect.apply(createExecutionRouter, null, [invalid])).toThrow(
      'INVALID_EXECUTION_DIRECTORY',
    );
  }
  expect(
    probes.every(({ calls }) => Object.values(calls).every((n) => n === 0)),
  ).toBe(true);
});

test('P2-A02/F01: each lifecycle path selects exactly one of five distinct adapters', async () => {
  for (const row of executionMatrix) {
    const probes = executionMatrix.map(executionProbe);
    const router = createExecutionRouter(probes);
    const binding = syntheticBinding(row);
    const job = binding.attempt.job;
    const plan = resolveQueuedExecution(job, job.invocation.source);
    if (!plan.ok) throw new Error(plan.reason);
    const route = router.forQueuedJob(plan);
    const query = router.forBoundExecution(binding);
    const control = router.forControl(binding);
    if (!query || !control) throw new Error('Missing bound route');
    expect(query).toBe(route);
    expect(control).toBe(route);
    const request = { executionId: binding.id, externalRunId: 42n };
    await route.executor.start({ executionId: binding.id });
    await query.executor.getStatus(request);
    await control.executor.cancel(request);
    for (const probe of probes) {
      const count = Number(probe.id === row.id);
      expect(probe.calls).toEqual({
        start: count,
        getStatus: count,
        cancel: count,
        cancelRun: row.minutes === 10 ? 0 : count,
      });
    }
  }
});

test('P2-D02/F06: only a running, bound historical code Job can use null capability compatibility', () => {
  const router = createExecutionRouter(executionMatrix.map(executionProbe));
  const empty = {
    capabilityId: null,
    capabilityPolicyHash: null,
    capabilityPolicy: null,
  };
  for (const row of executionMatrix) {
    const binding = syntheticBinding(row);
    const historical = { ...binding, ...empty };
    const code = row.id === 'repository.change-pr.v1';
    expect(Boolean(router.forControl(historical))).toBe(code);
    Object.assign(historical.attempt.job, empty);
    expect(Boolean(router.forBoundExecution(historical))).toBe(code);
    const original = syntheticBinding(row);
    const { attempt } = original;
    const { job } = attempt;
    for (const invalid of [
      { ...original, externalRunId: null },
      { ...original, externalRunAttempt: null },
      { ...original, externalRunAttempt: 0 },
      { ...original, capabilityId: 'repository.review-pr.v1' },
      { ...original, status: 'COMPLETED' as const },
      { ...original, capabilityPolicyHash: '0'.repeat(64) },
      { ...original, attempt: { ...attempt, number: 2 } },
      {
        ...original,
        attempt: {
          ...attempt,
          job: { ...job, capabilityPolicyHash: '0'.repeat(64) },
        },
      },
      {
        ...original,
        attempt: {
          ...attempt,
          job: {
            ...job,
            invocation: { ...job.invocation, repositoryId: 'wrong' },
          },
        },
      },
      ...(row.minutes === 10 ? [{ ...original, externalRunAttempt: 2 }] : []),
    ]) {
      expect(router.forControl(invalid)).toBeNull();
      expect(router.forBoundExecution(invalid)).toBeNull();
    }
  }
});

import { expect, test } from 'bun:test';
import {
  GitHubRequestError,
  type GitHubWorkflowDispatch,
  type GitHubWorkflowRun,
} from '@deepauto/github';
import {
  executionMatrix,
  syntheticRepository,
} from '../../../../tests/fixtures/execution-matrix';
import {
  type ExecutorStartError,
  GitHubActionsExecutor,
} from '../../src/github-actions-executor';

const workflowRun: GitHubWorkflowRun = {
  id: 41,
  runAttempt: 1,
  displayTitle: 'DeepAuto execution execution-1',
  status: 'in_progress',
  conclusion: null,
  url: 'https://github.com/example/repository/actions/runs/41',
};

function controller(
  overrides: {
    dispatch?: (input: GitHubWorkflowDispatch) => Promise<void>;
    getRun?: (runId: number) => Promise<typeof workflowRun>;
    cancelRun?: (runId: number) => Promise<void>;
  } = {},
) {
  return {
    async dispatch(input: GitHubWorkflowDispatch) {
      await overrides.dispatch?.(input);
    },
    async getRun(input: { runId: number }) {
      return (await overrides.getRun?.(input.runId)) ?? workflowRun;
    },
    async cancelRun(input: { runId: number }) {
      await overrides.cancelRun?.(input.runId);
    },
  };
}

test('dispatches the fixed sandbox workflow with a one-time bootstrap capability', async () => {
  const dispatches: GitHubWorkflowDispatch[] = [];
  const executor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller({
      async dispatch(input) {
        dispatches.push(input);
      },
    }),
  );

  await expect(
    executor.start({
      executionId: 'execution-1',
      bootstrapCapability: 'a'.repeat(43),
    }),
  ).resolves.toEqual({
    executionRef:
      'github-actions:liaowenjie15/deepauto-harness-sandbox:execution-1',
  });
  expect(dispatches).toEqual([
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      workflow: 'deepauto-execute.yml',
      ref: 'main',
      inputs: {
        execution_id: 'execution-1',
        bootstrap_capability: 'a'.repeat(43),
      },
    },
  ]);
});

test('matches only its configured provider repository ID', () => {
  const executor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller(),
  );

  expect(executor.isConfiguredForRepository('1001')).toBe(true);
  expect(executor.isConfiguredForRepository('1002')).toBe(false);
});

test('rejects an invalid configured repository before dispatching', () => {
  expect(
    () =>
      new GitHubActionsExecutor(
        {
          repository: 'invalid repository',
          repositoryId: '1001',
          workflow: 'deepauto-execute.yml',
          workflowRef: 'main',
        },
        controller(),
      ),
  ).toThrow('Repository must be owner/repository');
});

test('rejects a workflow that is not registered for execution', () => {
  expect(
    () =>
      new GitHubActionsExecutor(
        {
          repository: 'liaowenjie15/deepauto-harness-sandbox',
          repositoryId: '1001',
          workflow: 'unregistered.yml',
          workflowRef: 'main',
        },
        controller(),
      ),
  ).toThrow('GitHub Actions workflow is not registered');
});

test('preserves whether a failed GitHub dispatch is retryable', async () => {
  const retryableExecutor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller({
      async dispatch() {
        throw new GitHubRequestError('workflow dispatch', 503, 'Unavailable');
      },
    }),
  );
  const terminalExecutor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller({
      async dispatch() {
        throw new GitHubRequestError('workflow dispatch', 403, 'Forbidden');
      },
    }),
  );

  await expect(
    retryableExecutor.start({ executionId: 'execution-1' }),
  ).rejects.toMatchObject({
    retryable: true,
  } satisfies Partial<ExecutorStartError>);
  await expect(
    terminalExecutor.start({ executionId: 'execution-1' }),
  ).rejects.toMatchObject({
    retryable: false,
  } satisfies Partial<ExecutorStartError>);
});

test('maps a persisted GitHub Actions run to executor status', async () => {
  const executor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller({
      async getRun() {
        return workflowRun;
      },
    }),
  );

  await expect(
    executor.getStatus({
      executionId: 'execution-1',
      externalRunId: 41n,
      externalRunAttempt: 1,
    }),
  ).resolves.toEqual({
    executionRef:
      'github-actions:liaowenjie15/deepauto-harness-sandbox:execution-1',
    state: 'running',
    externalRunId: 41n,
    externalUrl: 'https://github.com/example/repository/actions/runs/41',
  });
});

test('cancels only the persisted run for an active execution', async () => {
  const cancelledRunIds: number[] = [];
  const executor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller({
      async getRun() {
        return { ...workflowRun, status: 'queued' };
      },
      async cancelRun(runId) {
        cancelledRunIds.push(runId);
      },
    }),
  );

  await expect(
    executor.cancel({
      executionId: 'execution-1',
      externalRunId: 41n,
      externalRunAttempt: 1,
    }),
  ).resolves.toEqual({
    executionRef:
      'github-actions:liaowenjie15/deepauto-harness-sandbox:execution-1',
    state: 'cancelling',
    externalRunId: 41n,
    externalUrl: 'https://github.com/example/repository/actions/runs/41',
  });
  expect(cancelledRunIds).toEqual([41]);
});

test('does not cancel a completed GitHub Actions run', async () => {
  const cancelledRunIds: number[] = [];
  const executor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller({
      async getRun() {
        return {
          ...workflowRun,
          status: 'completed',
          conclusion: 'success',
        };
      },
      async cancelRun(runId) {
        cancelledRunIds.push(runId);
      },
    }),
  );

  await expect(
    executor.cancel({
      executionId: 'execution-1',
      externalRunId: 41n,
      externalRunAttempt: 1,
    }),
  ).resolves.toEqual({
    executionRef:
      'github-actions:liaowenjie15/deepauto-harness-sandbox:execution-1',
    state: 'completed',
    externalRunId: 41n,
    externalUrl: 'https://github.com/example/repository/actions/runs/41',
  });
  expect(cancelledRunIds).toEqual([]);
});

test('uses a persisted Run ID without scanning workflow runs again', async () => {
  const runIds: number[] = [];
  const executor = new GitHubActionsExecutor(
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      repositoryId: '1001',
      workflow: 'deepauto-execute.yml',
      workflowRef: 'main',
    },
    controller({
      async getRun(runId) {
        runIds.push(runId);
        return { ...workflowRun, status: 'completed', conclusion: 'success' };
      },
    }),
  );

  await expect(
    executor.getStatus({
      executionId: 'execution-1',
      externalRunId: 41n,
      externalRunAttempt: 1,
    }),
  ).resolves.toMatchObject({ state: 'completed', externalRunId: 41n });
  expect(runIds).toEqual([41]);
});

test('E05 pinned question runs preserve remote timeouts without cancelling or guessing a Run', async () => {
  const repository = 'liaowenjie15/DeepAuto-Agent';
  for (const [capability, workflow, title] of [
    ['codex.smoke.v1', 'codex.yml', 'DeepAuto Codex smoke'],
    [
      'codex.feishu-qa.v1',
      'deepauto-feishu-codex.yml',
      'DeepAuto Feishu Codex',
    ],
    [
      'codex.feishu-agent.v1',
      'deepauto-feishu-agent.yml',
      'DeepAuto Feishu Agent',
    ],
    [
      'codex.feishu-office.v1',
      'deepauto-feishu-office.yml',
      'DeepAuto Feishu Office',
    ],
  ] as const) {
    const lookups: unknown[] = [];
    let cancels = 0;
    let dispatches = 0;
    let conclusion = 'timed_out';
    let displayTitle = `${title} synthetic`;
    const executor = new GitHubActionsExecutor(
      { repository, repositoryId: '1423344804', workflow, workflowRef: 'main' },
      {
        async getRun(input) {
          lookups.push(input);
          return {
            ...workflowRun,
            displayTitle,
            runAttempt: 1,
            status: 'completed',
            conclusion,
          };
        },
        async cancelRun() {
          cancels++;
        },
        async dispatch(input) {
          dispatches++;
          expect(input.repository).toBe(repository);
          expect(input.workflow).toBe(workflow);
          expect(input.ref).toBe('main');
          expect(Object.keys(input.inputs ?? {}).sort()).toEqual([
            'bootstrap_capability',
            'execution_id',
          ]);
        },
      },
      capability,
    );
    const request = { executionId: 'synthetic', externalRunId: 41n };
    await executor.start({
      executionId: 'synthetic',
      bootstrapCapability: 'f'.repeat(43),
    });
    expect((await executor.getStatus({ executionId: 'synthetic' })).state).toBe(
      'queued',
    );
    expect(lookups).toHaveLength(0);
    expect((await executor.cancel(request)).state).toBe('timed_out');
    for (const [remote, local] of [
      ['success', 'completed'],
      ['failure', 'failed'],
      ['cancelled', 'cancelled'],
      ['timed_out', 'timed_out'],
    ] as const) {
      conclusion = remote;
      expect((await executor.getStatus(request)).state).toBe(local);
    }
    displayTitle += ' extra';
    await expect(executor.getStatus(request)).rejects.toThrow(
      'identity mismatch',
    );
    expect(lookups).toEqual(
      Array(6).fill({ repository, runId: 41, runAttempt: 1 }),
    );
    expect(dispatches).toBe(1);
    expect(cancels).toBe(0);
  }
});

test('E05 regular code and analysis executor timeout mapping remains unchanged', async () => {
  for (const [capability, workflow] of [
    ['repository.change-pr.v1', 'deepauto-execute.yml'],
    ['repository.analyze.v1', 'deepauto-analyze.yml'],
  ] as const) {
    const executor = new GitHubActionsExecutor(
      {
        repository: 'test/fixture',
        repositoryId: '42',
        workflow,
        workflowRef: 'main',
      },
      controller({
        async getRun() {
          return {
            ...workflowRun,
            displayTitle:
              capability === 'repository.analyze.v1'
                ? 'DeepAuto analysis synthetic'
                : 'DeepAuto execution synthetic',
            status: 'completed',
            conclusion: 'timed_out',
          };
        },
      }),
      capability,
    );
    expect(
      (
        await executor.getStatus({
          executionId: 'synthetic',
          externalRunId: 41n,
          externalRunAttempt: 1,
        })
      ).state,
    ).toBe('failed');
  }
});

test('P2-D04/D05: status and cancellation both verify the bound Run and full title', async () => {
  for (const row of executionMatrix) {
    const target = syntheticRepository(row);
    const pinned = row.minutes === 10;
    const title = `${row.title} sample`;
    const valid = { ...workflowRun, displayTitle: title, runAttempt: 1 };
    let run: GitHubWorkflowRun = valid;
    let cancellations = 0;
    const reads: (number | undefined)[] = [];
    const executor = new GitHubActionsExecutor(
      {
        ...target,
        workflow: row.workflow,
        workflowRef: 'main',
      },
      {
        dispatch: async () => {},
        getRun: async (input) => {
          reads.push(input.runAttempt);
          expect(input).toEqual({
            repository: target.repository,
            runId: 41,
            ...(pinned || reads.length % 2 === 1 ? { runAttempt: 1 } : {}),
          });
          return run;
        },
        cancelRun: async (input) => {
          expect(input).toEqual({ repository: target.repository, runId: 41 });
          cancellations++;
        },
      },
      row.id,
    );
    const request = {
      executionId: 'sample',
      externalRunId: 41n,
      externalRunAttempt: 1,
    };
    await executor.cancel({ executionId: 'sample' });
    await executor.getStatus({ executionId: 'sample' });
    expect(reads).toHaveLength(0);
    for (const changed of [
      { id: 42 },
      { displayTitle: undefined },
      { displayTitle: ` ${title}` },
      { displayTitle: `${title} ` },
      { displayTitle: `${row.title}  sample` },
      { displayTitle: `${title}-other` },
      { displayTitle: 'DeepAuto review sample' },
      { runAttempt: 2 },
      { runAttempt: undefined },
    ]) {
      run = { ...valid, ...changed };
      await expect(executor.getStatus(request)).rejects.toThrow(
        'identity mismatch',
      );
      await expect(executor.cancel(request)).rejects.toThrow(
        'identity mismatch',
      );
    }
    expect(cancellations).toBe(0);
    run = { ...valid, runAttempt: 2 };
    const earlier = { ...request, externalRunAttempt: 1 };
    await expect(executor.getStatus(earlier)).rejects.toThrow(
      'identity mismatch',
    );
    await expect(executor.cancel(earlier)).rejects.toThrow('identity mismatch');
    expect(cancellations).toBe(0);
    run = valid;
    expect((await executor.getStatus(request)).state).toBe('running');
    expect((await executor.cancel(request)).state).toBe(
      pinned ? 'running' : 'cancelling',
    );
    expect(cancellations).toBe(pinned ? 0 : 1);
  }
});

test('P2-PR R05/R06/R08 read the bound attempt and never cancel a rerun', async () => {
  for (const row of executionMatrix.filter(
    (item) => item.callbackMinutes === 62,
  )) {
    const lookups: (number | undefined)[] = [];
    let claims = 0;
    let cancellations = 0;
    const adapter = new GitHubActionsExecutor(
      {
        ...syntheticRepository(row),
        workflow: row.workflow,
        workflowRef: 'main',
      },
      {
        dispatch: async () => {
          throw new Error('Unexpected dispatch');
        },
        getRun: async ({ runAttempt }) => {
          lookups.push(runAttempt);
          return {
            ...workflowRun,
            displayTitle: `${row.title} original`,
            runAttempt: runAttempt ?? 4,
            status: runAttempt === 3 ? 'completed' : 'in_progress',
            conclusion: runAttempt === 3 ? 'failure' : null,
          };
        },
        cancelRun: async () => {
          cancellations++;
        },
      },
      row.id,
    );
    const missing = { executionId: 'original', externalRunId: 41n };
    await expect(adapter.getStatus(missing)).rejects.toThrow(
      'identity mismatch',
    );
    await expect(adapter.cancel(missing)).rejects.toThrow('identity mismatch');
    expect(lookups).toHaveLength(0);
    const request = { ...missing, externalRunAttempt: 3 };
    expect((await adapter.getStatus(request)).state).toBe('failed');
    await expect(
      adapter.cancel(request, async () => {
        claims++;
        return true;
      }),
    ).rejects.toThrow('identity mismatch');
    expect(lookups).toEqual([3, undefined]);
    expect(claims).toBe(0);
    expect(cancellations).toBe(0);
  }
});

test('P2-D06 all six adapters preserve provider status and conclusion mappings', async () => {
  for (const row of executionMatrix) {
    const pinned = row.callbackMinutes === 17;
    for (const [status, conclusion, expected] of [
      ['queued', null, 'queued'],
      ['in_progress', null, 'running'],
      ['waiting', null, 'unknown'],
      ['completed', 'success', 'completed'],
      ['completed', 'failure', 'failed'],
      ['completed', 'cancelled', 'cancelled'],
      ['completed', 'timed_out', pinned ? 'timed_out' : 'failed'],
      ['completed', 'neutral', pinned ? 'failed' : 'unknown'],
      ['completed', null, pinned ? 'failed' : 'unknown'],
    ] as const) {
      let cancellations = 0;
      const adapter = new GitHubActionsExecutor(
        {
          ...syntheticRepository(row),
          workflow: row.workflow,
          workflowRef: 'main',
        },
        controller({
          getRun: async () => ({
            ...workflowRun,
            displayTitle: `${row.title} sample`,
            runAttempt: 1,
            status,
            conclusion,
          }),
          cancelRun: async () => {
            cancellations++;
          },
        }),
        row.id,
      );
      const request = {
        executionId: 'sample',
        externalRunId: 41n,
        externalRunAttempt: 1,
      };
      expect((await adapter.getStatus(request)).state).toBe(expected);
      if (expected !== 'queued' && expected !== 'running') {
        expect((await adapter.cancel(request)).state).toBe(expected);
      }
      expect(cancellations).toBe(0);
    }
  }
});

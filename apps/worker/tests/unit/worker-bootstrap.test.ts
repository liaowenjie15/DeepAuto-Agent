import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  createAdmittedSnapshot,
  resolveQueuedExecution,
} from '@deepauto/contracts';
import { createGitHubAppWorkflowController } from '@deepauto/github';
import {
  executionMatrix,
  syntheticRepository,
} from '../../../../tests/fixtures/execution-matrix';
import {
  createCodexActionsFetch,
  createWorkerExecutionRouter,
  parseWorkerConfiguration,
} from '../../src/worker-bootstrap';

test('parses the single-repository worker configuration', () => {
  expect(
    parseWorkerConfiguration({
      DATABASE_URL: 'postgresql://deepauto:password@localhost:5432/deepauto',
      REDIS_URL: 'redis://localhost:6379',
      GITHUB_APP_ID: '1',
      GITHUB_BOT_USER_ID: '3',
      GITHUB_APP_INSTALLATION_ID: '2',
      GITHUB_APP_PRIVATE_KEY:
        '-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----',
      DEEPAUTO_GITHUB_REPOSITORY: 'liaowenjie15/DeepAuto-Agent',
      DEEPAUTO_GITHUB_REPOSITORY_ID: '1423344804',
    }),
  ).toMatchObject({
    DEEPAUTO_EXECUTION_QUEUE_NAME: 'deepauto-execute',
    DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME: 'deepauto-execution-control',
    GITHUB_APP_PRIVATE_KEY:
      '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----',
  });
});

test('rejects incomplete worker configuration without exposing values', () => {
  expect(() => parseWorkerConfiguration({})).toThrow(
    'Worker configuration is invalid',
  );
});

test('allows task controls without model configuration and rejects partial chat configuration', () => {
  const environment = {
    DATABASE_URL: 'postgresql://deepauto:password@localhost:5432/deepauto',
    REDIS_URL: 'redis://localhost:6379',
    GITHUB_APP_ID: '1',
    GITHUB_BOT_USER_ID: '3',
    GITHUB_APP_INSTALLATION_ID: '2',
    GITHUB_APP_PRIVATE_KEY: 'test-key',
    DEEPAUTO_GITHUB_REPOSITORY: 'deepauto/test',
    DEEPAUTO_GITHUB_REPOSITORY_ID: '42',
    LARK_APP_ID: 'test-app',
    LARK_APP_SECRET: 'test-secret',
    LARK_TENANT_KEY: 'test-tenant',
    LARK_WORKSPACE_ID: 'workspace',
    LARK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    LARK_ALLOWED_GROUP_CHAT_IDS: 'chat',
  };
  expect(parseWorkerConfiguration(environment).LARK_APP_ID).toBe('test-app');
  expect(() =>
    parseWorkerConfiguration({
      ...environment,
      DEEPAUTO_CODEX_MODEL: 'test-model',
    }),
  ).toThrow('Worker Lark chat configuration is incomplete');
});

test('E02 bound every installation, dispatch and status request separately, never retry', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentials = {
    appId: '1',
    installationId: '2',
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
  const repository = 'liaowenjie15/DeepAuto-Agent';
  for (const missing of ['installation', 'dispatch', 'lookup']) {
    const deadlines: number[] = [];
    const calls: string[] = [];
    const redirects: (string | undefined)[] = [];
    let cancelled = 0;
    const controller = createGitHubAppWorkflowController(credentials, {
      fetch: createCodexActionsFetch(
        async (url, init) => {
          const path = new URL(String(url)).pathname;
          const operation = path.endsWith('/access_tokens')
            ? 'installation'
            : path.endsWith('/dispatches')
              ? 'dispatch'
              : 'lookup';
          calls.push(operation);
          redirects.push(init?.redirect);
          if (operation === missing) {
            const signal = init?.signal;
            if (!signal) throw new Error('Missing signal');
            return new Promise<never>((_resolve, reject) => {
              const cancel = () => {
                cancelled++;
                reject(new Error('Synthetic timeout'));
              };
              if (signal.aborted) cancel();
              else signal.addEventListener('abort', cancel, { once: true });
            });
          }
          return Response.json({
            token: 'fixture',
            expires_at: '2030-01-01T00:00:00.000Z',
          });
        },
        (ms) => {
          deadlines.push(ms);
          return AbortSignal.timeout(10);
        },
      ),
    });
    const request =
      missing === 'lookup'
        ? controller.getRun({ repository, runId: 41, runAttempt: 1 })
        : controller.dispatch({
            repository,
            workflow: 'codex.yml',
            ref: 'main',
          });
    await expect(request).rejects.toThrow('Synthetic timeout');
    expect(calls).toEqual(
      missing === 'installation' ? [missing] : ['installation', missing],
    );
    expect(deadlines).toEqual(calls.map(() => 15_000));
    expect(redirects).toEqual(calls.map(() => 'error'));
    expect(cancelled).toBe(1);
  }
});

test('E02 the earlier caller cancellation wins for URL and Request inputs', async () => {
  for (const viaRequest of [false, true]) {
    const caller = new AbortController();
    const later = new AbortController();
    const bounded = createCodexActionsFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason),
          );
        }),
      () => later.signal,
    );
    const url = 'https://example.test/fixture';
    const pending = viaRequest
      ? bounded(new Request(url, { signal: caller.signal }))
      : bounded(url, { signal: caller.signal });
    caller.abort(new Error('Earlier cancellation'));
    await expect(pending).rejects.toThrow('Earlier cancellation');
    expect(later.signal.aborted).toBe(false);
  }
});

test('P2-D01/D02: production assembly binds each workflow and target with two dispatch inputs', async () => {
  const counts = new Map<string, number>();
  const router = createWorkerExecutionRouter(
    { repository: 'example/synthetic', repositoryId: '12345' },
    (profile) => {
      const row = executionMatrix.find(
        (candidate) => candidate.id === profile.id,
      );
      if (!row || counts.has(row.id)) throw new Error('Unexpected executor');
      counts.set(row.id, 0);
      return {
        dispatch: async (request) => {
          counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
          expect(request.repository).toBe(syntheticRepository(row).repository);
          expect(request.ref).toBe('main');
          expect(request.workflow).toBe(row.workflow);
          expect(Object.keys(request.inputs ?? {}).sort()).toEqual([
            'bootstrap_capability',
            'execution_id',
          ]);
        },
        getRun: async () => {
          throw new Error('Unexpected lookup');
        },
        cancelRun: async () => {
          throw new Error('Unexpected cancellation');
        },
      };
    },
  );
  expect(counts.size).toBe(executionMatrix.length);
  for (const row of executionMatrix) {
    const snapshot = createAdmittedSnapshot(row.id, row.sources[0]);
    const plan = resolveQueuedExecution(
      {
        capabilityId: row.id,
        capabilityPolicyHash: row.policyHash,
        capabilityPolicy: snapshot.policy,
      },
      row.kind ? 'FEISHU' : row.id === 'codex.smoke.v1' ? 'INTERNAL' : 'GITHUB',
    );
    if (!plan.ok) throw new Error(plan.reason);
    const { executor } = router.forQueuedJob(plan);
    expect(
      executor.isConfiguredForRepository(syntheticRepository(row).repositoryId),
    ).toBe(true);
    expect(executor.isConfiguredForRepository('wrong')).toBe(false);
    await executor.start({
      executionId: 'synthetic',
      bootstrapCapability: 'x'.repeat(43),
    });
    for (const [id, count] of counts) {
      expect(count).toBe(Number(id === row.id));
      counts.set(id, 0);
    }
  }
});

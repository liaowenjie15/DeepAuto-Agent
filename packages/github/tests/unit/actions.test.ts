import { expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import {
  cancelGitHubWorkflowRun,
  createGitHubAppJwt,
  createGitHubAppRunJobsReader,
  createGitHubAppWorkflowController,
  createGitHubInstallationAccessToken,
  dispatchGitHubWorkflow,
  type GitHubFetch,
  getGitHubWorkflowRun,
  isRetryableGitHubRequestError,
} from '../../src/actions';

test('调查仅以目标仓库的 Actions 读权限查询指定轮次，拒绝错轮和不完整的步骤', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const target = { repository: 'example/synthetic', runId: 41, runAttempt: 2 };
  const step = {
    name: 'Prepare',
    number: 1,
    status: 'completed' as const,
    conclusion: 'failure',
  };
  const job = {
    id: 73,
    run_id: 41,
    run_attempt: 2,
    name: 'execute',
    status: 'completed' as const,
    conclusion: 'failure',
    steps: [step],
  };
  let body: unknown = {
    total_count: 1,
    jobs: [
      { ...job, html_url: 'not-for-feedback', runner_name: 'private-runner' },
    ],
  };
  const urls: string[] = [];
  const jobs = createGitHubAppRunJobsReader(
    {
      appId: '1',
      installationId: '2',
      privateKey: privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString(),
    },
    {
      fetch: async (url, init) => {
        if (String(url).endsWith('/access_tokens')) {
          expect(JSON.parse(String(init?.body))).toEqual({
            repositories: ['synthetic'],
            permissions: { actions: 'read' },
          });
          return Response.json({
            token: 'mock',
            expires_at: '2026-12-25T00:00:00.000Z',
          });
        }
        urls.push(String(url));
        expect(init?.method ?? 'GET').toBe('GET');
        expect(init?.redirect).toBe('error');
        return Response.json(body);
      },
    },
  );
  await expect(jobs(target)).resolves.toEqual([job]);
  expect(urls).toEqual([
    'https://api.github.com/repos/example/synthetic/actions/runs/41/attempts/2/jobs?per_page=100',
  ]);
  for (const invalid of [
    { total_count: 2, jobs: [job] },
    { total_count: 2, jobs: [job, job] },
    { total_count: 1, jobs: [{ ...job, run_id: 42 }] },
    { total_count: 1, jobs: [{ ...job, run_attempt: 3 }] },
    { total_count: 1, jobs: [{ ...job, run_attempt: undefined }] },
    { total_count: 1, jobs: [{ ...job, steps: [step, step] }] },
  ]) {
    body = invalid;
    await expect(jobs(target)).rejects.toThrow();
  }
  await expect(jobs({ ...target, runAttempt: 0 })).rejects.toThrow();
  await expect(jobs({ ...target, repository: 'example/..' })).rejects.toThrow();
  expect(urls).toHaveLength(7);
});

test('creates a GitHub App JWT from a PKCS#1 private key', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });

  await expect(
    createGitHubAppJwt(
      {
        appId: '5398938',
        installationId: '173461210',
        privateKey: privateKey
          .export({ format: 'pem', type: 'pkcs1' })
          .toString(),
      },
      { now: () => new Date('2026-10-21T00:00:00.000Z') },
    ),
  ).resolves.toMatch(/^[^.]+\.[^.]+\.[^.]+$/);
});

test('limits an installation token request to the sandbox repository', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const request: GitHubFetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({
      token: 'installation-token',
      expires_at: '2026-10-21T01:00:00.000Z',
    });
  };

  await expect(
    createGitHubInstallationAccessToken(
      {
        appId: '5398938',
        installationId: '173461210',
        privateKey: privateKey
          .export({ format: 'pem', type: 'pkcs8' })
          .toString(),
      },
      'liaowenjie15/deepauto-harness-sandbox',
      { fetch: request, now: () => new Date('2026-10-21T00:00:00.000Z') },
    ),
  ).resolves.toEqual({
    token: 'installation-token',
    expiresAt: new Date('2026-10-21T01:00:00.000Z'),
  });

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    url: 'https://api.github.com/app/installations/173461210/access_tokens',
    init: {
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: expect.stringMatching(/^Bearer /),
      }),
    },
  });
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
    repositories: ['deepauto-harness-sandbox'],
    permissions: {
      actions: 'write',
      contents: 'write',
      pull_requests: 'write',
    },
  });
});

test('dispatches an explicit workflow ref and only declared inputs', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const request: GitHubFetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return new Response(null, { status: 204 });
  };

  await dispatchGitHubWorkflow(
    'installation-token',
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      workflow: 'deepauto-execute.yml',
      ref: 'main',
      inputs: { execution_id: 'execution-1' },
    },
    { fetch: request },
  );

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    url: 'https://api.github.com/repos/liaowenjie15/deepauto-harness-sandbox/actions/workflows/deepauto-execute.yml/dispatches',
    init: {
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer installation-token',
      }),
    },
  });
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
    ref: 'main',
    inputs: { execution_id: 'execution-1' },
  });
});

test('cancels a supplied workflow run ID', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const request: GitHubFetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return new Response(null, { status: 202 });
  };

  await cancelGitHubWorkflowRun(
    'installation-token',
    {
      repository: 'liaowenjie15/deepauto-harness-sandbox',
      runId: 43,
    },
    { fetch: request },
  );

  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    url: 'https://api.github.com/repos/liaowenjie15/deepauto-harness-sandbox/actions/runs/43/cancel',
    init: {
      method: 'POST',
      headers: expect.objectContaining({
        Authorization: 'Bearer installation-token',
      }),
    },
  });
});

test('P2-PR R08 rechecks the latest attempt after authorization and before cancellation', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
  const target = { repository: 'example/synthetic', runId: 43 };
  const expected = {
    runAttempt: 2,
    displayTitle: 'DeepAuto execution original',
  };
  let latest = 3;
  const operations: string[] = [];
  const controller = createGitHubAppWorkflowController(
    {
      appId: '1',
      installationId: '2',
      privateKey: privateKey
        .export({ format: 'pem', type: 'pkcs8' })
        .toString(),
    },
    {
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/access_tokens')) {
          operations.push('authorize');
          return Response.json({
            token: crypto.randomUUID(),
            expires_at: '2026-12-21T01:00:00.000Z',
          });
        }
        if (path === '/repos/example/synthetic/actions/runs/43') {
          operations.push('latest');
          return Response.json({
            id: 43,
            run_attempt: latest,
            display_title: expected.displayTitle,
            status: 'in_progress',
            conclusion: null,
            html_url: 'https://example.test/run',
          });
        }
        if (
          path !== '/repos/example/synthetic/actions/runs/43/cancel' ||
          init?.method !== 'POST'
        )
          throw new Error('Unexpected request');
        operations.push('cancel');
        return new Response(null, { status: 202 });
      },
    },
  );
  await expect(controller.cancelRun(target, expected)).rejects.toThrow(
    'identity mismatch',
  );
  expect(operations).toEqual(['authorize', 'latest']);
  latest = 2;
  await controller.cancelRun(target, expected);
  expect(operations).toEqual([
    'authorize',
    'latest',
    'authorize',
    'latest',
    'cancel',
  ]);
  operations.length = 0;
  await expect(
    controller.cancelRun(target, expected, async () => {
      operations.push('local');
      throw new Error('Superseded cancellation');
    }),
  ).rejects.toThrow('Superseded cancellation');
  expect(operations).toEqual(['authorize', 'latest', 'local']);
});

test('gets one workflow run by its persisted ID', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const request: GitHubFetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({
      id: 43,
      status: 'in_progress',
      conclusion: null,
      display_title: 'DeepAuto execution execution-1',
      html_url: 'https://github.com/example/repository/actions/runs/43',
    });
  };

  await expect(
    getGitHubWorkflowRun(
      'installation-token',
      {
        repository: 'liaowenjie15/deepauto-harness-sandbox',
        runId: 43,
      },
      { fetch: request },
    ),
  ).resolves.toEqual({
    id: 43,
    status: 'in_progress',
    conclusion: null,
    displayTitle: 'DeepAuto execution execution-1',
    url: 'https://github.com/example/repository/actions/runs/43',
  });
  expect(requests[0]?.url).toBe(
    'https://api.github.com/repos/liaowenjie15/deepauto-harness-sandbox/actions/runs/43',
  );
});

test('P2-D04/D05 an unpinned lookup preserves the exact display title and verifies its Run ID', async () => {
  const target = { repository: 'example/synthetic', runId: 41 };
  const displayTitle = ' DeepAuto execution sample ';
  const lookup = (id: number) =>
    getGitHubWorkflowRun('fixture', target, {
      fetch: async () =>
        Response.json({
          id,
          run_attempt: 2,
          status: 'in_progress',
          conclusion: null,
          display_title: displayTitle,
          html_url: 'https://example.test/run',
        }),
    });
  await expect(lookup(41)).resolves.toMatchObject({
    id: 41,
    runAttempt: 2,
    displayTitle,
  });
  await expect(lookup(42)).rejects.toThrow('identity mismatch');
});

test('rejects malformed repository names before an API request', async () => {
  const request: GitHubFetch = async () => {
    throw new Error('request should not be called');
  };

  await expect(
    dispatchGitHubWorkflow(
      'installation-token',
      {
        repository: 'not a repository',
        workflow: 'deepauto-execute.yml',
        ref: 'main',
      },
      { fetch: request },
    ),
  ).rejects.toThrow('Repository must be owner/repository');
});

test('classifies only transient GitHub API failures as retryable', async () => {
  const failure = async (status: number) => {
    try {
      await dispatchGitHubWorkflow(
        'installation-token',
        {
          repository: 'liaowenjie15/deepauto-harness-sandbox',
          workflow: 'deepauto-execute.yml',
          ref: 'main',
        },
        {
          fetch: async () => new Response(null, { status }),
        },
      );
    } catch (error) {
      return error;
    }
    throw new Error('Expected workflow dispatch to fail');
  };

  expect(isRetryableGitHubRequestError(await failure(503))).toBe(true);
  expect(isRetryableGitHubRequestError(await failure(429))).toBe(true);
  expect(isRetryableGitHubRequestError(await failure(403))).toBe(false);
});

test('E05 rejects a response for another Run or attempt on a pinned lookup', async () => {
  for (const [id, runAttempt] of [
    [41, 2],
    [42, 1],
    [41, undefined],
  ] as const) {
    let calls = 0;
    const lookup = getGitHubWorkflowRun(
      'fixture',
      {
        repository: 'liaowenjie15/DeepAuto-Agent',
        runId: 41,
        runAttempt: 1,
      },
      {
        fetch: async (url) => {
          calls++;
          expect(String(url).endsWith('/actions/runs/41/attempts/1')).toBe(
            true,
          );
          return Response.json({
            id,
            run_attempt: runAttempt,
            display_title: 'DeepAuto Codex smoke synthetic',
            status: 'completed',
            conclusion: 'timed_out',
            html_url: 'https://example.test/fixture',
          });
        },
      },
    );
    await expect(lookup).rejects.toThrow('identity mismatch');
    expect(calls).toBe(1);
  }
});

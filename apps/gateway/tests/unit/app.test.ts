import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { codexSmokeInstruction } from '@deepauto/contracts';
import type { ExecutionRunIdentity } from '@deepauto/db';
import { issueExecutionProxyToken } from '@deepauto/github';
import {
  createGatewayApp,
  type GatewayConfiguration,
  type SmokeProxyResponse,
} from '../../src/app';

import { injectCodeBatches } from '../../src/code-task-routes';

const rawBody = JSON.stringify({ action: 'created' });
const signature = `sha256=${createHmac('sha256', 'secret')
  .update(rawBody)
  .digest('hex')}`;

test('rejects GitHub webhooks before parsing when the signature is invalid', async () => {
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
  });
  const response = await app.request('/github/webhooks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': 'sha256=invalid',
    },
    body: rawBody,
  });

  expect(response.status).toBe(401);
});

test('ignores non-issue-comment events after a valid signature', async () => {
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
  });
  const response = await app.request('/github/webhooks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': signature,
      'x-github-event': 'ping',
    },
    body: rawBody,
  });

  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ status: 'ignored' });
});

test('ignores signed comments authored by the configured GitHub bot', async () => {
  const payload = {
    action: 'created',
    repository: { id: 42 },
    issue: { number: 7 },
    comment: {
      id: 99,
      body: '@deepauto fix the failing test',
      user: { id: 1234 },
    },
  };
  const body = JSON.stringify(payload);
  const botSignature = `sha256=${createHmac('sha256', 'secret')
    .update(body)
    .digest('hex')}`;
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
    githubBotUserId: '1234',
  });

  const response = await app.request('/github/webhooks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-delivery': 'delivery-1',
      'x-github-event': 'issue_comment',
      'x-hub-signature-256': botSignature,
    },
    body,
  });

  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ status: 'ignored' });
});

test('returns execution context only after a trusted GitHub Actions OIDC check', async () => {
  let commentDelivery = false;
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
    githubActions: {
      oidcTrustPolicy: {
        audience: 'deepauto-actions',
        repository: 'liaowenjie15/deepauto-harness-sandbox',
        repositoryId: '1423344804',
        workflowRef:
          'liaowenjie15/deepauto-harness-sandbox/.github/workflows/deepauto-execute.yml@refs/heads/main',
        ref: 'refs/heads/main',
        eventName: 'workflow_dispatch',
      },
      verifyOidcToken: async () => ({
        repository: 'liaowenjie15/deepauto-harness-sandbox',
        repository_id: '1423344804',
        workflow_ref:
          'liaowenjie15/deepauto-harness-sandbox/.github/workflows/deepauto-execute.yml@refs/heads/main',
        ref: 'refs/heads/main',
        event_name: 'workflow_dispatch',
        run_id: '123',
        run_attempt: 1,
      }),
    },
    executionService: {
      consumeExecutionBootstrapCapability: async () => true,
      bindExecutionToExternalRun: async () => true,
      getActiveExecutionBootstrap: async (_prisma, executionId) => ({
        executionId,
        ...(commentDelivery ? { commentDelivery: true as const } : {}),
        attemptId: 'attempt-1',
        instruction: 'change before to after',
      }),
      acceptExecutionCallbackByExecutionId: async () => ({ accepted: true }),
    },
  });

  const rejected = await app.request(
    '/github/actions/executions/execution-1/bootstrap',
    { method: 'POST' },
  );
  const accepted = await app.request(
    '/github/actions/executions/execution-1/bootstrap',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer oidc-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ capability: 'a'.repeat(43) }),
    },
  );

  expect(rejected.status).toBe(401);
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({
    executionId: 'execution-1',
    attemptId: 'attempt-1',
    instruction: 'change before to after',
  });
  commentDelivery = true;
  for (const [version, status] of [
    [undefined, 404],
    [1, 200],
  ] as const) {
    const response = await app.request(
      '/github/actions/executions/execution-2/bootstrap',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer oidc-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          capability: 'b'.repeat(43),
          commentTargetVersion: version,
        }),
      },
    );
    expect(response.status).toBe(status);
    if (version === undefined)
      expect(await response.text()).not.toContain('change before to after');
  }
});

test('issues a short-lived Codex proxy token without exposing the upstream credential', async () => {
  const upstreamRequests: RequestInit[] = [];
  let executionIsActive = true;
  const now = new Date('2026-10-21T00:00:00.000Z');
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
    now: () => now,
    githubActions: {
      oidcTrustPolicy: {
        audience: 'deepauto-actions',
        repository: 'liaowenjie15/deepauto-harness-sandbox',
        repositoryId: '1423344804',
        workflowRef:
          'liaowenjie15/deepauto-harness-sandbox/.github/workflows/deepauto-execute.yml@refs/heads/main',
        ref: 'refs/heads/main',
        eventName: 'workflow_dispatch',
      },
      verifyOidcToken: async () => ({
        repository: 'liaowenjie15/deepauto-harness-sandbox',
        repository_id: '1423344804',
        workflow_ref:
          'liaowenjie15/deepauto-harness-sandbox/.github/workflows/deepauto-execute.yml@refs/heads/main',
        ref: 'refs/heads/main',
        event_name: 'workflow_dispatch',
        run_id: '123',
        run_attempt: 1,
      }),
    },
    codexProxy: {
      publicBaseUrl: 'https://gateway.example.test/codex/proxy/v1',
      upstreamResponsesUrl: 'https://api.example.test/v1/responses',
      upstreamApiKey: 'upstream-api-key',
      model: 'gpt-5-codex',
      sessionTokenSecret:
        'a-long-test-secret-that-is-at-least-thirty-two-characters',
      fetch: async (_input, init) => {
        upstreamRequests.push(init ?? {});
        return new Response(JSON.stringify({ id: 'response-1' }), {
          status: 200,
        });
      },
    },
    executionService: {
      consumeExecutionBootstrapCapability: async () => true,
      bindExecutionToExternalRun: async () => true,
      getActiveExecutionBootstrap: async (_prisma, executionId) =>
        executionIsActive
          ? {
              executionId,
              attemptId: 'attempt-1',
              instruction: 'change before to after',
            }
          : null,
      acceptExecutionCallbackByExecutionId: async () => ({ accepted: true }),
    },
  });

  const sessionResponse = await app.request(
    '/github/actions/executions/execution-1/codex/session',
    {
      method: 'POST',
      headers: { authorization: 'Bearer oidc-token' },
    },
  );
  const session = (await sessionResponse.json()) as Record<string, unknown>;

  expect(sessionResponse.status).toBe(200);
  expect(session).toMatchObject({
    baseUrl: 'https://gateway.example.test/codex/proxy/v1',
    expiresAt: '2026-10-21T00:45:00.000Z',
  });
  expect(session).not.toHaveProperty('instruction');
  expect(session).not.toHaveProperty('upstreamApiKey');
  expect(session.accessToken).toEqual(expect.any(String));

  const proxyResponse = await app.request('/codex/proxy/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'untrusted-model', input: 'do work' }),
  });

  expect(proxyResponse.status).toBe(200);
  expect(await proxyResponse.json()).toEqual({ id: 'response-1' });
  expect(upstreamRequests).toHaveLength(1);
  expect(upstreamRequests[0]?.headers).toEqual({
    authorization: 'Bearer upstream-api-key',
    'content-type': 'application/json',
  });
  expect(JSON.parse(String(upstreamRequests[0]?.body))).toEqual({
    model: 'gpt-5-codex',
    input: 'do work',
  });

  executionIsActive = false;
  const unavailableResponse = await app.request('/codex/proxy/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ input: 'do work' }),
  });
  expect(unavailableResponse.status).toBe(403);
  expect(upstreamRequests).toHaveLength(1);
});

test('accepts a terminal callback without exposing the callback claim', async () => {
  let callbackInput: Record<string, unknown> | undefined;
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
    githubActions: {
      oidcTrustPolicy: {
        audience: 'deepauto-actions',
        repository: 'liaowenjie15/deepauto-harness-sandbox',
        repositoryId: '1423344804',
        workflowRef:
          'liaowenjie15/deepauto-harness-sandbox/.github/workflows/deepauto-execute.yml@refs/heads/main',
        ref: 'refs/heads/main',
        eventName: 'workflow_dispatch',
      },
      verifyOidcToken: async () => ({
        repository: 'liaowenjie15/deepauto-harness-sandbox',
        repository_id: '1423344804',
        workflow_ref:
          'liaowenjie15/deepauto-harness-sandbox/.github/workflows/deepauto-execute.yml@refs/heads/main',
        ref: 'refs/heads/main',
        event_name: 'workflow_dispatch',
        run_id: '123',
        run_attempt: 1,
      }),
    },
    executionService: {
      consumeExecutionBootstrapCapability: async () => true,
      bindExecutionToExternalRun: async () => true,
      getActiveExecutionBootstrap: async () => null,
      acceptExecutionCallbackByExecutionId: async (_prisma, input) => {
        callbackInput = input;
        return { accepted: true };
      },
    },
  });

  const response = await app.request(
    '/github/actions/executions/execution-1/callback',
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer oidc-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        attemptId: 'attempt-1',
        result: {
          status: 'COMPLETED',
          safeSummary: 'Execution completed successfully.',
          retryable: false,
          artifacts: [],
          finishedAt: '2026-10-25T00:00:00.000Z',
        },
        events: [
          { type: 'started', attemptId: 'attempt-1' },
          { type: 'completed', attemptId: 'attempt-1' },
        ],
      }),
    },
  );

  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ status: 'accepted' });
  expect(callbackInput).toMatchObject({
    executionId: 'execution-1',
    attemptId: 'attempt-1',
    result: { status: 'COMPLETED' },
  });
  expect(callbackInput).not.toHaveProperty('callbackClaimId');
});

test('streams Codex smoke SSE before the upstream finishes', async () => {
  const now = new Date('2026-12-14T00:00:00.000Z');
  const workflowRef =
    'liaowenjie15/DeepAuto-Agent/.github/workflows/codex.yml@refs/heads/main';
  const encoder = new TextEncoder();
  const reference = 'runner-A9z';
  const instruction = codexSmokeInstruction(reference);
  let modelRequest: unknown;
  const upstream: { controller?: ReadableStreamDefaultController<Uint8Array> } =
    {};
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
    now: () => now,
    codexSmoke: {
      workspaceId: 'smoke-workspace',
      oidcTrustPolicy: {
        audience: 'deepauto-codex-smoke-v1',
        repository: 'liaowenjie15/DeepAuto-Agent',
        repositoryId: '1423344804',
        workflowRef,
        ref: 'refs/heads/main',
        eventName: 'workflow_dispatch',
      },
      verifyOidcToken: async () => ({
        repository: 'liaowenjie15/DeepAuto-Agent',
        repository_id: '1423344804',
        workflow_ref: workflowRef,
        ref: 'refs/heads/main',
        event_name: 'workflow_dispatch',
        run_id: '123',
        run_attempt: 1,
      }),
      proxy: {
        publicBaseUrl: 'https://gateway.example.test/codex/proxy/v1',
        upstreamResponsesUrl: 'https://api.example.test/v1/responses',
        upstreamApiKey: 'upstream-api-key',
        model: 'gpt-5-codex',
        sessionTokenSecret:
          'a-long-test-secret-that-is-at-least-thirty-two-characters',
        fetch: async (_url, init) => {
          modelRequest = JSON.parse(String(init?.body));
          return new Response(
            new ReadableStream({
              start(controller) {
                upstream.controller = controller;
                controller.enqueue(encoder.encode('data: first\n\n'));
              },
            }),
            {
              status: 201,
              headers: { 'content-type': 'text/event-stream; charset=utf-8' },
            },
          );
        },
      },
    },
    executionService: {
      consumeExecutionBootstrapCapability: async () => true,
      bindExecutionToExternalRun: async () => false,
      getActiveExecutionBootstrap: async (
        _prisma,
        executionId,
        _now,
        _cipher,
        run,
      ) =>
        executionId === 'smoke-execution' &&
        run?.externalRunId === 123n &&
        run.externalRunAttempt === 1 &&
        run.smokeWorkspaceId === 'smoke-workspace'
          ? {
              executionId,
              attemptId: 'attempt-1',
              instruction,
              smokeReference: reference,
            }
          : null,
      acceptExecutionCallbackByExecutionId: async () => ({ accepted: false }),
    },
  });
  const sessionResponse = await app.request(
    '/github/actions/executions/smoke-execution/codex/session',
    { method: 'POST', headers: { authorization: 'Bearer oidc-token' } },
  );
  expect(sessionResponse.status).toBe(200);
  const { accessToken } = (await sessionResponse.json()) as {
    accessToken: string;
  };
  const response = await app.request('/codex/proxy/v1/responses', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ input: 'caller supplied text', stream: true }),
  });
  expect(response.status).toBe(201);
  expect(modelRequest).toEqual({
    model: 'gpt-5-codex',
    input: instruction,
    stream: true,
    store: false,
    tools: [],
  });
  expect(instruction).toContain(reference);
  expect(response.headers.get('content-type')).toBe(
    'text/event-stream; charset=utf-8',
  );
  const reader = response.body?.getReader();
  const controller = upstream.controller;
  if (!reader || !controller)
    throw new Error('Expected a live upstream stream');
  const decoder = new TextDecoder();
  try {
    expect(decoder.decode((await reader.read()).value)).toBe('data: first\n\n');
    controller.enqueue(encoder.encode('data: second\n\n'));
    controller.close();
    expect(decoder.decode((await reader.read()).value)).toBe(
      'data: second\n\n',
    );
    expect((await reader.read()).done).toBe(true);
  } finally {
    await reader.cancel();
  }
});

test('ignores signed inline PR comments authored by the configured GitHub bot', async () => {
  const payload = {
    action: 'created',
    repository: { id: 42, full_name: 'owner/repository' },
    pull_request: { number: 7, head: { sha: 'a'.repeat(40) } },
    comment: {
      id: 100,
      body: '@deepauto fix this null access',
      user: { id: 1234 },
      path: 'apps/gateway/src/app.ts',
      side: 'RIGHT',
      line: 42,
      commit_id: 'b'.repeat(40),
    },
  };
  const body = JSON.stringify(payload);
  const botSignature = `sha256=${createHmac('sha256', 'secret')
    .update(body)
    .digest('hex')}`;
  const app = createGatewayApp({
    prisma: {} as never,
    githubWebhookSecret: 'secret',
    githubWorkspaceId: 'workspace-1',
    githubBotMention: '@deepauto',
    githubBotUserId: '1234',
  });

  const response = await app.request('/github/webhooks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-delivery': 'delivery-inline-1',
      'x-github-event': 'pull_request_review_comment',
      'x-hub-signature-256': botSignature,
    },
    body,
  });

  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ status: 'ignored' });
});

function questionFixture(profile: 'smoke' | 'feishu') {
  const started = new Date('2026-12-19T00:00:00.000Z');
  let current = started;
  let active = true;
  let attemptId = 'attempt';
  let instruction = codexSmokeInstruction('synthetic-1');
  const checks: { at?: Date; run?: ExecutionRunIdentity }[] = [];
  const calls: RequestInit[] = [];
  const events: SmokeProxyResponse[] = [];
  let consumes = 0;
  let callbacks = 0;
  let upstream: Response | Error = Response.json({ id: 'fixture' });
  const boundRun = { runId: '73', runAttempt: 1 };
  const secret = 's'.repeat(48);
  const policy = {
    audience:
      profile === 'smoke'
        ? 'deepauto-codex-smoke-v1'
        : 'deepauto-codex-feishu-v1',
    repository: 'liaowenjie15/DeepAuto-Agent',
    repositoryId: '1423344804',
    workflowRef: `liaowenjie15/DeepAuto-Agent/.github/workflows/${profile === 'smoke' ? 'codex.yml' : 'deepauto-feishu-codex.yml'}@refs/heads/main`,
    ref: 'refs/heads/main',
    eventName: 'workflow_dispatch',
  };
  const claims = {
    repository: policy.repository,
    repository_id: policy.repositoryId,
    workflow_ref: policy.workflowRef,
    ref: policy.ref,
    event_name: policy.eventName,
    run_id: '73',
    run_attempt: 1,
  };
  const workflow = {
    oidcTrustPolicy: policy,
    verifyOidcToken: async () => claims,
    proxy: {
      publicBaseUrl: 'https://gateway.example.test/codex/proxy/v1',
      upstreamResponsesUrl: 'https://upstream.example.test/responses',
      upstreamApiKey: 'fixture-sensitive-upstream',
      model: 'fixture-model',
      sessionTokenSecret: secret,
      sessionTtlMilliseconds: 600_000,
      fetch: async (_input: string | URL | Request, init?: RequestInit) => {
        calls.push(init ?? {});
        if (upstream instanceof Error) throw upstream;
        return upstream;
      },
    },
  };
  const configuration: GatewayConfiguration = {
    prisma: {} as never,
    githubWebhookSecret: 'fixture',
    githubWorkspaceId: 'synthetic',
    githubBotMention: '@fixture',
    now: () => current,
    ...(profile === 'smoke'
      ? { codexSmoke: { ...workflow, workspaceId: 'synthetic' } }
      : {
          codexFeishu: {
            ...workflow,
            scope: {
              workspaceId: 'synthetic',
              appId: 'app',
              tenantKey: 'tenant',
            },
          },
        }),
    executionService: {
      async consumeExecutionBootstrapCapability() {
        consumes++;
        return true;
      },
      async bindExecutionToExternalRun() {
        return false;
      },
      async getActiveExecutionBootstrap(_prisma, id, at, _cipher, run) {
        checks.push({ at, run });
        const expected =
          profile === 'smoke'
            ? run?.smokeWorkspaceId === 'synthetic'
            : run?.feishu?.workspaceId === 'synthetic' &&
              run.feishu.appId === 'app' &&
              run.feishu.tenantKey === 'tenant';
        return active &&
          id === 'synthetic' &&
          expected &&
          run?.externalRunId === 73n &&
          run.externalRunAttempt === 1
          ? { executionId: id, attemptId, instruction }
          : null;
      },
      async acceptExecutionCallbackByExecutionId() {
        return { accepted: false };
      },
      async acceptCodexSmokeCallback() {
        callbacks++;
        return { accepted: true };
      },
      async acceptCodexFeishuCallback() {
        callbacks++;
        return { accepted: true };
      },
      async prepareLarkCodexQuestion() {
        return { kind: 'legacy' };
      },
    },
  };
  const token = (run = boundRun) =>
    issueExecutionProxyToken({
      executionId: 'synthetic',
      secret,
      now: started,
      expiresAt: new Date(started.getTime() + 60_000),
      ...(profile === 'smoke' ? { smokeRun: run } : { feishuRun: run }),
    });
  return {
    configuration,
    checks,
    calls,
    events,
    started,
    token,
    claims,
    change(patch: {
      current?: Date;
      active?: boolean;
      attemptId?: string;
      instruction?: string;
      upstream?: Response | Error;
    }) {
      current = patch.current ?? current;
      active = patch.active ?? active;
      attemptId = patch.attemptId ?? attemptId;
      instruction = patch.instruction ?? instruction;
      upstream = patch.upstream ?? upstream;
    },
    counts: () => ({ consumes, callbacks }),
  };
}

const safeProxyErrorBody = '{"error":"Codex upstream is unavailable"}';

test('飞书问答只在工作流声明支持且试点已启用时协商补充，身份范围取自服务端', async () => {
  const pilot = { memberId: 'owner', groupChatId: 'group' };
  for (const [enabled, version] of [
    [true, 1],
    [true, undefined],
    [false, 1],
    [true, 2],
  ] as const) {
    const fixture = questionFixture('feishu');
    const { codexFeishu, executionService } = fixture.configuration;
    if (!codexFeishu || !executionService) throw new Error('缺少合成配置');
    if (enabled) codexFeishu.supplementPilot = pilot;
    const calls: unknown[] = [];
    executionService.consumeExecutionBootstrapCapability = async (...args) => {
      calls.push(args[7]);
      return true;
    };
    const app = createGatewayApp(fixture.configuration);
    const response = await app.request(
      '/github/actions/executions/synthetic/bootstrap',
      {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic' },
        body: JSON.stringify({
          capability: 'x'.repeat(43),
          supplementVersion: version,
          supplementPilot: { memberId: 'other', groupChatId: 'other' },
        }),
      },
    );
    if (version === 2) {
      expect(response.status).toBe(400);
      expect(calls).toHaveLength(0);
      continue;
    }
    const negotiated = enabled && version === 1;
    expect(response.status).toBe(200);
    expect(calls).toEqual([negotiated ? pilot : undefined]);
    expect(await response.json()).toEqual({
      executionId: 'synthetic',
      attemptId: 'attempt',
      instruction: codexSmokeInstruction('synthetic-1'),
      ...(negotiated && { supplementVersion: 1 }),
    });
  }
});

test('飞书新会话只向上游交付受信输入，拒绝错轮凭证、错误尝试和伪造补充', async () => {
  const fixture = questionFixture('feishu');
  const { codexFeishu, executionService } = fixture.configuration;
  if (!codexFeishu || !executionService) throw new Error('缺少合成配置');
  const pilot = { memberId: 'owner', groupChatId: 'group' };
  codexFeishu.supplementPilot = pilot;
  let next = 1;
  const supplements = ['按步骤说明', '补充边界情况'];
  fixture.change({ instruction: '合成原问题' });
  executionService.prepareLarkCodexQuestion = async (_db, request) => {
    expect(request).toMatchObject({
      executionId: 'synthetic',
      attemptId: 'attempt',
      pilot,
      run: { externalRunId: 73n, externalRunAttempt: 1 },
    });
    if (request.action === 'session') return { kind: 'session', generation: 1 };
    if (request.action === 'after-first')
      return { kind: 'session', generation: 2 };
    if (request.action !== 'generate' || request.generation !== next)
      return null;
    expect(request.fitsInput(supplements)).toBe(true);
    expect(request.fitsInput(['字'.repeat(400_000)])).toBe(false);
    return { kind: 'generate', supplements: supplements.slice(0, next++) };
  };
  const app = createGatewayApp(fixture.configuration);
  const session = (body?: object) =>
    app.request('/github/actions/executions/synthetic/codex/session', {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic' },
      body: body && JSON.stringify(body),
    });
  const model = (access: string) =>
    app.request('/codex/proxy/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${access}` },
      body: JSON.stringify({
        input: '伪造补充',
        generation: 2,
        tools: [{}],
        store: true,
      }),
    });
  const afterFirst = { attemptId: 'attempt', completedGeneration: 1 };
  for (const invalid of [
    { ...afterFirst, attemptId: 'other' },
    { ...afterFirst, supplements },
    { generation: 2 },
  ])
    expect((await session(invalid)).status).toBe(400);
  expect((await model(await fixture.token())).status).toBe(403);
  for (const generation of [1, 2]) {
    const response = await session(generation === 1 ? undefined : afterFirst);
    expect(response.status).toBe(200);
    const value: unknown = await response.json();
    expect(value).toMatchObject({ generation });
    expect(JSON.stringify(value)).not.toContain(supplements[0]);
    if (
      !value ||
      typeof value !== 'object' ||
      !('accessToken' in value) ||
      typeof value.accessToken !== 'string'
    )
      throw new Error('缺少合成会话');
    expect((await model(value.accessToken)).status).toBe(200);
    expect((await model(value.accessToken)).status).toBe(403);
    expect(JSON.parse(String(fixture.calls.at(-1)?.body))).toEqual({
      model: 'fixture-model',
      store: false,
      tools: [],
      stream: false,
      input: ['合成原问题', ...supplements.slice(0, generation)].map(
        (text) => ({
          role: 'user',
          content: [{ type: 'input_text', text }],
        }),
      ),
    });
    fixture.change({ upstream: Response.json({ id: 'next' }) });
  }
  expect(fixture.calls).toHaveLength(2);
  expect(fixture.events).toHaveLength(0);
});

for (const profile of ['smoke', 'feishu'] as const) {
  test(`D05 ${profile} rechecks expiration and active execution after bounded body reading`, async () => {
    const invalidations = ['expiry', 'terminal'];
    if (profile === 'smoke') invalidations.push('attempt');
    for (const invalid of invalidations) {
      const fixture = questionFixture(profile);
      if (fixture.configuration.codexSmoke)
        fixture.configuration.codexSmoke.trace = (event) =>
          fixture.events.push(event);
      const app = createGatewayApp(fixture.configuration);
      const access = await fixture.token();
      let bodyReads = 0;
      const response = await app.fetch(
        new Request('http://localhost/codex/proxy/v1/responses', {
          method: 'POST',
          headers: { authorization: `Bearer ${access}` },
          body: new ReadableStream(
            {
              pull(controller) {
                bodyReads++;
                if (profile === 'smoke') expect(fixture.checks).toHaveLength(1);
                fixture.change(
                  invalid === 'expiry'
                    ? { current: new Date(fixture.started.getTime() + 60_000) }
                    : invalid === 'attempt'
                      ? { attemptId: 'other-attempt' }
                      : { active: false },
                );
                controller.enqueue(new TextEncoder().encode('{"stream":true}'));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        }),
      );
      expect(response.status).toBe(403);
      expect(bodyReads).toBe(1);
      expect(fixture.calls).toHaveLength(0);
      expect(fixture.events).toHaveLength(0);
    }
  });

  test(`D05–D06 ${profile} uses the latest trusted instruction and fixed upstream policy`, async () => {
    const fixture = questionFixture(profile);
    const app = createGatewayApp(fixture.configuration);
    const access = await fixture.token();
    const latest = codexSmokeInstruction('synthetic-2');
    const request = new Request('http://localhost/codex/proxy/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${access}` },
      body: new ReadableStream(
        {
          pull(controller) {
            fixture.change({
              instruction: latest,
              current: new Date(fixture.started.getTime() + 500),
            });
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  model: 'untrusted',
                  input: 'untrusted',
                  tools: [{ name: 'untrusted' }],
                  store: true,
                  stream: true,
                }),
              ),
            );
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    });
    const response = await app.fetch(request);
    expect(response.status).toBe(200);
    expect(fixture.calls).toHaveLength(1);
    expect(JSON.parse(String(fixture.calls[0]?.body))).toEqual({
      model: 'fixture-model',
      input: latest,
      tools: [],
      store: false,
      stream: true,
    });
    expect(fixture.calls[0]?.signal === request.signal).toBe(true);
    expect(fixture.checks.at(-1)?.at?.getTime()).toBe(
      fixture.started.getTime() + 500,
    );
    if (profile === 'smoke')
      expect(fixture.checks[0]?.run).toEqual(fixture.checks[1]?.run);
  });

  test(`D02–D04 ${profile} denies a wrong workspace, Run, attempt or workflow before upstream access`, async () => {
    for (const run of [
      { runId: '74', runAttempt: 1 },
      { runId: '73', runAttempt: 2 },
    ]) {
      const fixture = questionFixture(profile);
      const app = createGatewayApp(fixture.configuration);
      const response = await app.request('/codex/proxy/v1/responses', {
        method: 'POST',
        body: '{}',
        headers: { authorization: `Bearer ${await fixture.token(run)}` },
      });
      expect(response.status).toBe(403);
      expect(fixture.calls).toHaveLength(0);
    }
    for (const change of [
      { repository: 'other/repository' },
      { repository_id: '42' },
      { workflow_ref: 'other' },
      { ref: 'refs/heads/other' },
      { event_name: 'push' },
      { run_attempt: 2 },
    ]) {
      const fixture = questionFixture(profile);
      Object.assign(fixture.claims, change);
      const app = createGatewayApp(fixture.configuration);
      for (const suffix of ['bootstrap', 'codex/session', 'callback']) {
        const response = await app.request(
          `/github/actions/executions/synthetic/${suffix}`,
          {
            method: 'POST',
            body: JSON.stringify({ capability: 'f'.repeat(43) }),
            headers: { authorization: 'Bearer synthetic' },
          },
        );
        expect(response.status).toBe(401);
      }
      expect(fixture.checks).toHaveLength(0);
      expect(fixture.calls).toHaveLength(0);
      expect(fixture.counts()).toEqual({ consumes: 0, callbacks: 0 });
    }
    const scoped = questionFixture(profile);
    if (scoped.configuration.codexSmoke)
      scoped.configuration.codexSmoke.workspaceId = 'other';
    if (scoped.configuration.codexFeishu)
      scoped.configuration.codexFeishu.scope.workspaceId = 'other';
    const response = await createGatewayApp(scoped.configuration).request(
      '/codex/proxy/v1/responses',
      {
        method: 'POST',
        body: '{}',
        headers: { authorization: `Bearer ${await scoped.token()}` },
      },
    );
    expect(response.status).toBe(403);
    expect(scoped.calls).toHaveLength(0);
  });

  test(`B06 and C07 ${profile} preserves failure status without exposing upstream details (P2-E09)`, async () => {
    for (const tracing of [false, true]) {
      const fixture = questionFixture(profile);
      if (tracing) {
        if (fixture.configuration.codexSmoke)
          fixture.configuration.codexSmoke.trace = (event) =>
            fixture.events.push(event);
        else {
          // A configured smoke logger cannot observe the Feishu branch.
          const smoke = questionFixture('smoke').configuration.codexSmoke;
          if (!smoke) throw new Error('Missing synthetic configuration');
          fixture.configuration.codexSmoke = {
            ...smoke,
            trace: (event) => fixture.events.push(event),
          };
          fixture.configuration.codexSmoke.verifyOidcToken = async () => {
            throw new Error('Other audience');
          };
        }
      }
      const marker = `fixture-body-${profile}-${tracing}`;
      fixture.change({
        upstream: new Response(JSON.stringify({ detail: marker }), {
          status: 429,
          headers: { 'content-type': 'application/problem+json' },
        }),
      });
      const app = createGatewayApp(fixture.configuration);
      const request = () =>
        app.request('/codex/proxy/v1/responses', {
          method: 'POST',
          body: '{"stream":true}',
          headers: { authorization: `Bearer ${access}` },
        });
      const access = await fixture.token();
      const response = await request();
      expect(response.status).toBe(429);
      expect(response.headers.get('content-type')).toBe(
        'application/problem+json',
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      const errorBody = await response.text();
      expect(errorBody.includes(marker)).toBe(false);
      expect(errorBody).toBe(safeProxyErrorBody);
      expect(fixture.events).toHaveLength(
        tracing && profile === 'smoke' ? 1 : 0,
      );
      if (fixture.events[0]) {
        expect(Object.keys(fixture.events[0]).sort()).toEqual([
          'durationMs',
          'event',
          'executionId',
          'isEventStream',
          'status',
          'streamRequested',
        ]);
        expect(fixture.events[0]).toMatchObject({
          event: 'smoke_proxy_response',
          executionId: 'synthetic',
          status: 429,
          streamRequested: true,
          isEventStream: false,
        });
        expect(JSON.stringify(fixture.events)).not.toContain('fixture-body');
        expect(JSON.stringify(fixture.events)).not.toContain(
          'fixture-sensitive-upstream',
        );
      }
      fixture.change({ upstream: new Error('fixture-sensitive-upstream') });
      const failed = await request();
      expect(failed.status).toBe(502);
      expect(failed.headers.get('cache-control')).toBe('no-store');
      expect(failed.headers.get('content-type')).toBe('application/json');
      const failedBody = await failed.text();
      expect(failedBody).not.toContain('fixture-sensitive-upstream');
      expect(failedBody).toBe(safeProxyErrorBody);
      expect(fixture.calls).toHaveLength(2);
      expect(fixture.events).toHaveLength(
        tracing && profile === 'smoke' ? 1 : 0,
      );
    }
  });

  test(`P2-E09 ${profile} discards an open error stream and untrusted response metadata`, async () => {
    const fixture = questionFixture(profile);
    let cancellations = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('fixture-body'));
      },
      cancel() {
        cancellations++;
      },
    });
    fixture.change({
      upstream: new Response(stream, {
        status: 503,
        statusText: 'fixture-status',
        headers: {
          'content-type': 'text/event-stream; detail=fixture-detail',
          'x-upstream-note': 'fixture-header',
        },
      }),
    });
    const app = createGatewayApp(fixture.configuration);
    const access = await fixture.token();
    const request = () =>
      app.request('/codex/proxy/v1/responses', {
        method: 'POST',
        body: '{}',
        headers: { authorization: `Bearer ${access}` },
      });
    const response = await request();
    expect(cancellations).toBe(1);
    expect(response.status).toBe(503);
    expect(response.statusText).not.toContain('fixture-status');
    expect(response.headers.has('x-upstream-note')).toBe(false);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe(safeProxyErrorBody);

    fixture.change({
      upstream: new Response(null, {
        status: 307,
        headers: {
          location: 'https://example.test/fixture-redirect',
          'content-type': 'application/problem+json; detail=fixture-detail',
        },
      }),
    });
    const redirect = await request();
    expect(redirect.status).toBe(307);
    expect(redirect.headers.has('location')).toBe(false);
    expect(redirect.headers.get('content-type')).toBe(
      'application/problem+json',
    );
    expect(await redirect.text()).toBe(safeProxyErrorBody);

    for (const upstream of [
      Response.error(),
      new Response(null, { status: 304 }),
    ]) {
      fixture.change({ upstream });
      const failed = await request();
      expect(failed.status).toBe(502);
      expect(await failed.text()).toBe(safeProxyErrorBody);
    }
  });
}

test('C07 a diagnostic failure leaves the authorized response unchanged', async () => {
  const fixture = questionFixture('smoke');
  const smoke = fixture.configuration.codexSmoke;
  if (!smoke) throw new Error('Missing synthetic configuration');
  smoke.trace = () => {
    throw new Error('Fixture logger failure');
  };
  const response = await createGatewayApp(fixture.configuration).request(
    '/codex/proxy/v1/responses',
    {
      method: 'POST',
      body: '{}',
      headers: { authorization: `Bearer ${await fixture.token()}` },
    },
  );
  expect(response.status).toBe(200);
  expect(fixture.calls).toHaveLength(1);
});

test('D07 smoke reads a fresh callback time after a delayed request body', async () => {
  const fixture = questionFixture('smoke');
  const service = fixture.configuration.executionService;
  if (!service) throw new Error('Missing execution service');
  const deadline = new Date(fixture.started.getTime() + 17 * 60_000);
  let checkedAt: Date | undefined;
  service.acceptCodexSmokeCallback = async (_prisma, input) => {
    checkedAt = input.now;
    return { accepted: Boolean(checkedAt && checkedAt < deadline) };
  };
  const app = createGatewayApp(fixture.configuration);
  const response = await app.fetch(
    new Request(
      'http://localhost/github/actions/executions/synthetic/callback',
      {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic' },
        body: new ReadableStream(
          {
            pull(controller) {
              fixture.change({ current: deadline });
              const data = {
                attemptId: 'attempt',
                result: { status: 'COMPLETED', answerText: '42 | synthetic' },
              };
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify(data)),
              );
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      },
    ),
  );
  expect(checkedAt).toEqual(deadline);
  expect(response.status).toBe(409);
  expect(fixture.calls).toHaveLength(0);
});

test('P2-E01/E02: matching audience alone cannot authorize a different workflow', async () => {
  const fixture = questionFixture('feishu');
  const qa = fixture.configuration.codexFeishu;
  if (!qa) throw new Error('Missing Feishu fixture');
  const analysis = `${qa.oidcTrustPolicy.repository}/.github/workflows/deepauto-analyze.yml@refs/heads/main`;
  const code = {
    oidcTrustPolicy: {
      ...qa.oidcTrustPolicy,
      audience: 'deepauto-actions',
      workflowRef: analysis.replace('deepauto-analyze', 'deepauto-execute'),
    },
    verifyOidcToken: async () => ({
      ...fixture.claims,
      workflow_ref: analysis,
    }),
  };
  expect(() =>
    createGatewayApp({
      ...fixture.configuration,
      githubActions: {
        ...code,
        oidcTrustPolicy: { ...code.oidcTrustPolicy, workflowRef: analysis },
      },
    }),
  ).toThrow('code workflow OIDC policy');
  const gateway = createGatewayApp({
    ...fixture.configuration,
    githubActions: code,
  });
  fixture.claims.workflow_ref = analysis;
  for (const suffix of ['bootstrap', 'codex/session', 'callback']) {
    const response = await gateway.fetch(
      new Request(
        `http://localhost/github/actions/executions/synthetic/${suffix}`,
        {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic' },
          body: '{}',
        },
      ),
    );
    expect(response.status).toBe(401);
  }
  expect(fixture.counts()).toEqual({ consumes: 0, callbacks: 0 });
  expect(fixture.checks).toHaveLength(0);
  expect(fixture.calls).toHaveLength(0);
});

test('工具和收尾标记只会替换为本次执行的用户数据，拒绝错批和重复标记', () => {
  const marker = 'DEEPAUTO_CODE_BATCH_' + 'a'.repeat(64);
  const next = 'DEEPAUTO_CODE_BATCH_' + 'b'.repeat(64);
  const batches = [
    { marker, supplements: ['合成文字'] },
    { marker: next, supplements: ['第二批'] },
  ];
  const message = (role: string, text: string) => ({
    type: 'message',
    role,
    content: [{ type: 'input_text', text }],
  });
  const post = message('developer', marker);
  const stop = message(
    'user',
    '<hook_prompt hook_run_id="stop:1:/synthetic/config.toml">' +
      next +
      '</hook_prompt>',
  );
  expect(injectCodeBatches([post, stop], batches)).toEqual({
    latest: true,
    messages: batches.map(({ supplements }) =>
      message('user', JSON.stringify({ supplements })),
    ),
  });
  expect(injectCodeBatches([post], batches)?.latest).toBe(false);
  expect(injectCodeBatches([post], [])).toBeNull();
  expect(injectCodeBatches([post, post], batches)).toBeNull();
  expect(injectCodeBatches([stop, post], batches)).toBeNull();
  expect(injectCodeBatches([stop], batches)?.latest).toBe(true);
  expect(injectCodeBatches([message('user', marker)], batches)?.latest).toBe(
    false,
  );
});

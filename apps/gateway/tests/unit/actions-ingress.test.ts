import { expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { codexSmokeInstruction } from '@deepauto/contracts';
import {
  createActionsIngress,
  GatewayListenerError,
  startGatewayListeners,
} from '../../src/actions-ingress';
import { createGatewayApp, type SmokeProxyResponse } from '../../src/app';
import {
  type GatewayRuntime,
  parseGatewayConfiguration,
  startGatewayRuntime,
} from '../../src/gateway-bootstrap';

const host = '127.0.0.1';
const proxyPath = '/codex/proxy/v1/responses';
const officePath = '/codex/proxy/v1/lark-office/tool';
const agentPath = '/codex/proxy/v1/feishu-agent/tool';
const prefix = '/github/actions/executions/';
const executionId = 'synthetic_1-A';
const base = {
  DATABASE_URL: 'postgresql://127.0.0.1/deepauto_test',
  GITHUB_WEBHOOK_SECRET: 'w'.repeat(48),
  GITHUB_WORKSPACE_ID: 'synthetic',
  GITHUB_BOT_MENTION: '@fixture',
  DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: 'synthetic',
  DEEPAUTO_CODEX_SMOKE_GATEWAY_URL: 'https://gateway.example.test',
  DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL:
    'https://upstream.example.test/responses',
  DEEPAUTO_CODEX_UPSTREAM_API_KEY: 'synthetic',
  DEEPAUTO_CODEX_MODEL: 'fixture',
  DEEPAUTO_CODEX_SESSION_TOKEN_SECRET: 's'.repeat(48),
  DEEPAUTO_ACTIONS_INGRESS_PORT: '7682',
};

function configuration(extra: NodeJS.ProcessEnv = {}) {
  const config = parseGatewayConfiguration({ ...base, ...extra });
  // Ask the OS for private ephemeral test ports only after parsing the real contract.
  return { ...config, port: 0, actionsIngressPort: 0 };
}

const feishu = {
  REDIS_URL: 'redis://127.0.0.1',
  DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: 'https://gateway.example.test',
  LARK_APP_ID: 'cli_Synthetic',
  LARK_APP_SECRET: 'synthetic',
  LARK_TENANT_KEY: 'tenant',
  LARK_WORKSPACE_ID: 'synthetic',
  LARK_ALLOWED_GROUP_CHAT_IDS: 'oc_Synthetic',
  LARK_BOT_OPEN_ID: 'ou_Bot',
  LARK_OAUTH_REDIRECT_URI: 'http://127.0.0.1:3000/callback',
  LARK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
};

function localUrl(port: number | undefined, path = '/healthz') {
  if (!port) throw new Error('Missing test listener');
  return `http://${host}:${port}${path}`;
}

test('A01 and B01 use one runtime, Prisma connection and leader for both listeners', async () => {
  for (const enabled of [false, true]) {
    const counts = { starts: 0, connects: 0, closes: 0, leases: 0 };
    const config = configuration(feishu);
    const listeners = await startGatewayListeners(
      { ...config, actionsIngressPort: enabled ? 0 : undefined },
      async (options) => {
        counts.starts++;
        return startGatewayRuntime(options, {
          prisma: {
            async $connect() {
              counts.connects++;
            },
            async $disconnect() {
              counts.closes++;
            },
          } as never,
          larkIngressLeaseStore: {
            async set() {
              counts.leases++;
              return null;
            },
            async eval() {
              throw new Error('No lease owned');
            },
            async quit() {},
          },
        });
      },
    );
    try {
      const main = await fetch(localUrl(listeners.mainPort));
      expect(main.status).toBe(200);
      expect(await main.json()).toEqual({ status: 'ok' });
      expect(main.headers.has('X-DeepAuto-Ingress')).toBe(false);
      if (enabled) {
        const ingress = await fetch(localUrl(listeners.actionsIngressPort));
        expect(ingress.status).toBe(200);
        expect(await ingress.json()).toEqual({ status: 'ok' });
        expect(ingress.headers.get('X-DeepAuto-Ingress')).toBe('actions-v1');
        expect(ingress.headers.get('cache-control')).toBe('no-store');
        const unauthorized = await fetch(
          localUrl(listeners.actionsIngressPort, proxyPath),
          { method: 'POST' },
        );
        expect(unauthorized.status).toBe(401);
        await unauthorized.body?.cancel();
      } else expect(listeners.actionsIngressPort).toBeUndefined();
    } finally {
      await Promise.all([listeners.stop(), listeners.stop()]);
    }
    expect(counts).toEqual({ starts: 1, connects: 1, closes: 1, leases: 1 });
  }
});

test('B02–B04 forward the same Request and Response exactly once only on allowed paths', async () => {
  let received: Request | undefined;
  let calls = 0;
  const timeouts: number[] = [];
  const server = {
    timeout(_request: Request, seconds: number) {
      timeouts.push(seconds);
    },
  };
  const result = new Response(null, { status: 202 });
  const runtime: GatewayRuntime = {
    fetch(request) {
      received = request;
      calls++;
      return result;
    },
    async close() {},
  };
  const handle = createActionsIngress(runtime, false);
  for (const path of [
    `${prefix}${executionId}/bootstrap`,
    `${prefix}${'a'.repeat(128)}/codex/session`,
    `${prefix}b/callback`,
    proxyPath,
  ]) {
    const request = new Request(localUrl(1, path), {
      method: 'POST',
      headers: { authorization: 'synthetic' },
      body: '{}',
      signal: new AbortController().signal,
    });
    expect((await handle(request, server)) === result).toBe(true);
    expect(received === request && !request.bodyUsed).toBe(true);
  }
  expect(calls).toBe(4);
  expect(timeouts).toEqual([120]);
  for (const [method, path] of [
    ['POST', '/healthz'],
    ['GET', '/healthz?probe=1'],
    ['HEAD', '/healthz'],
    ['GET', proxyPath],
    ['PUT', proxyPath],
    ['OPTIONS', proxyPath],
    ['POST', `${proxyPath}?`],
    ['POST', `${proxyPath}/`],
    ['POST', `${prefix}a/callback?extra=1`],
    ['POST', `${prefix}a/callback/extra`],
    ['POST', `${prefix}a%2Fb/bootstrap`],
    ['POST', `${prefix}a.b/bootstrap`],
    ['POST', `${prefix}/bootstrap`],
    ['POST', `${prefix}${'a'.repeat(129)}/bootstrap`],
    ['POST', '/github/actions/pr-reviews/a/bootstrap'],
    ['POST', '/github/webhooks'],
    ['GET', '/github/oauth/callback'],
    ['GET', '/callback'],
    ['POST', '/codex/proxy/v1/files'],
    ['GET', '/debug'],
    ['GET', '/'],
    ['POST', officePath],
    ['POST', agentPath],
  ] as const) {
    const response = await handle(
      new Request(localUrl(1, path), { method }),
      server,
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  }
  expect(calls).toBe(4);
  const officeRequest = new Request(localUrl(1, officePath), {
    method: 'POST',
  });
  await createActionsIngress(runtime, true)(officeRequest, server);
  expect(received === officeRequest).toBe(true);
  expect(timeouts).toEqual([120, 230]);
  expect(calls).toBe(5);
  const agentRequest = new Request(localUrl(1, agentPath), { method: 'POST' });
  expect(
    (await createActionsIngress(runtime, true)(agentRequest, server)).status,
  ).toBe(404);
  const agent = createActionsIngress(runtime, false, true);
  expect((await agent(officeRequest, server)).status).toBe(404);
  expect(await agent(agentRequest, server)).toBe(result);
  expect(received).toBe(agentRequest);
  const native = createActionsIngress(runtime, false, false, true);
  for (const route of ['claim', 'responses']) {
    const path = `${prefix}${executionId}/native/${route}`;
    const post = new Request(localUrl(1, path), { method: 'POST' });
    expect((await agent(post, server)).status).toBe(404);
    expect(await native(post, server)).toBe(result);
    expect(received).toBe(post);
    for (const request of [
      new Request(localUrl(1, path)),
      new Request(localUrl(1, `${path}?extra=1`), { method: 'POST' }),
      new Request(localUrl(1, `${path}/sub`), { method: 'POST' }),
    ])
      expect((await native(request, server)).status).toBe(404);
  }
  expect(timeouts).toEqual([120, 230, 120, 120]);
  expect(calls).toBe(8);
});

test('B04 and F06 only configured office routes reach original authorization', async () => {
  for (const enabled of [false, true]) {
    const config = configuration({
      ...feishu,
      LARK_CODEX_OFFICE_ENABLED: String(enabled),
      LARK_CODEX_PILOT_MEMBER_ID: 'member',
      LARK_CODEX_PILOT_CHAT_ID: 'oc_Synthetic',
      LARK_CODEX_OFFICE_CLI_PATH: '/fixture/cli',
      LARK_CODEX_OFFICE_CLI_CONFIG_DIR: '/fixture/config',
      LARK_CODEX_OFFICE_CLI_PROFILE: 'fixture',
      LARK_CODEX_OFFICE_REQUESTS: JSON.stringify([
        {
          operation: 'create',
          text: 'Synthetic document',
          title: 'Synthetic',
          format: 'markdown',
          content: 'Fixture',
          folderToken: 'DemoFolder01',
        },
      ]),
    });
    const listeners = await startGatewayListeners(
      config,
      async ({ appConfiguration }) => ({
        fetch: createGatewayApp(appConfiguration).fetch,
        async close() {},
      }),
    );
    try {
      const response = await fetch(
        localUrl(listeners.actionsIngressPort, officePath),
        { method: 'POST' },
      );
      expect(response.status).toBe(enabled ? 401 : 404);
      await response.body?.cancel();
    } finally {
      await listeners.stop();
    }
  }
});

test('B07 initialization failures release the runtime without closing a borrowed lease store', async () => {
  for (const failure of ['connect', 'app', 'lease']) {
    const config = configuration(feishu);
    const smoke = config.appConfiguration.codexSmoke;
    if (!smoke) throw new Error('Missing smoke fixture');
    if (failure === 'app') smoke.proxy.sessionTokenSecret = 'too-short';
    const calls: string[] = [];
    await expect(
      startGatewayListeners(config, (options) =>
        startGatewayRuntime(options, {
          prisma: {
            async $connect() {
              calls.push('connect');
              if (failure === 'connect') throw new Error('Fixture error');
            },
            async $disconnect() {
              calls.push('disconnect');
            },
          } as never,
          larkIngressLeaseStore: {
            async set() {
              calls.push('lease');
              throw new Error('Fixture error');
            },
            async eval() {
              calls.push('release');
            },
            async quit() {
              calls.push('quit');
            },
          },
        }),
      ),
    ).rejects.toThrow('Lark message ingress failed to start');
    expect(calls).toEqual(
      failure === 'lease'
        ? ['connect', 'lease', 'disconnect']
        : ['connect', 'disconnect'],
    );
  }
});

test('B07 a busy second port closes the main port and runtime, then both ports can restart', async () => {
  const reserve = () =>
    Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
  const main = reserve();
  const busy = reserve();
  const config = {
    ...configuration(),
    port: main.port ?? 0,
    actionsIngressPort: busy.port,
  };
  let closes = 0;
  const factory = async () => ({
    fetch: () => new Response(),
    async close() {
      closes++;
    },
  });
  try {
    await main.stop(true);
    await expect(startGatewayListeners(config, factory)).rejects.toBeInstanceOf(
      GatewayListenerError,
    );
    expect(closes).toBe(1);
  } finally {
    await busy.stop(true);
  }
  for (let index = 0; index < 2; index++) {
    const listeners = await startGatewayListeners(config, factory);
    await Promise.all([listeners.stop(), listeners.stop()]);
  }
  expect(closes).toBe(3);
});

type GatewayRole = 'gateway' | 'standby' | 'leader';

function ingressProcess(
  role: 'bun' | 'exclusive' | GatewayRole,
  mainPort: number,
  ingressPort: number,
) {
  const child = spawn(
    process.execPath,
    [
      '--no-env-file',
      join(import.meta.dir, '../helpers/ingress-process.ts'),
      role,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...base,
        ...((role === 'leader' || role === 'standby') && {
          ...feishu,
          LARK_OAUTH_REDIRECT_URI: localUrl(mainPort, '/callback'),
        }),
        DEEPAUTO_ENV_FILE: '/dev/null',
        DEEPAUTO_GATEWAY_HOST: host,
        DEEPAUTO_GATEWAY_PORT: String(mainPort),
        DEEPAUTO_ACTIONS_INGRESS_PORT: String(ingressPort),
      },
    },
  );
  let output = '';
  let errors = '';
  let finished = false;
  let childFailed = false;
  child.stdout.setEncoding('utf8').on('data', (text) => {
    output += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text) => {
    errors += text;
  });
  child.on('error', () => {
    // A signal delivery error is not proof that the child has exited.
    childFailed = true;
  });
  child.on('close', () => {
    finished = true;
  });
  async function waitFor(condition: () => boolean) {
    const deadline = performance.now() + 4_000;
    while (!condition()) {
      if (finished || performance.now() >= deadline)
        throw new Error('Listener fixture did not reach the expected state');
      await Bun.sleep(10);
    }
  }
  const count = (name: string) =>
    output.split(/\r?\n/).filter((line) => line === name).length;
  return {
    ready: () => waitFor(() => count('ready') === 1),
    async expectExit(code: number) {
      // Never count a child killed by the cleanup path as a successful refusal.
      await waitFor(() => finished);
      expect(childFailed).toBe(false);
      expect(child.exitCode).toBe(code);
      expect(child.signalCode).toBeNull();
      expect(count('ready')).toBe(code === 0 ? 1 : 0);
      for (const mark of ['start', 'connect', 'close', 'disconnect'])
        expect(count(mark)).toBe(1);
      expect(count('lease-attempt')).toBe(role === 'gateway' ? 0 : 1);
      for (const mark of [
        'ws-start',
        'lease-renew',
        'ws-close',
        'lease-release',
      ])
        expect(count(mark)).toBe(role === 'leader' ? 1 : 0);
      expect(count('unexpected-lease') + count('unexpected-quit')).toBe(0);
      expect(
        errors.trim() ===
          (code === 0 ? '' : 'Gateway listener failed to start'),
      ).toBe(true);
    },
    expectListening(port: number) {
      expect(childFailed).toBe(false);
      expect(finished).toBe(false);
      expect(child.pid).toBeDefined();
      if (process.platform !== 'darwin') return;
      // Count only this test's process and endpoint, never enumerate unrelated listeners.
      const pids = execFileSync(
        '/usr/sbin/lsof',
        [
          '-nP',
          '-t',
          '-a',
          '-p',
          String(child.pid),
          `-iTCP@${host}:${port}`,
          '-sTCP:LISTEN',
        ],
        {
          encoding: 'utf8',
          timeout: 1_500,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      expect(new Set(pids.trim().split(/\s+/)).size).toBe(1);
      expect(pids.trim() === String(child.pid)).toBe(true);
    },
    async shutdown(first: 'SIGINT' | 'SIGTERM', second?: 'SIGINT' | 'SIGTERM') {
      expect(child.kill(first)).toBe(true);
      if (second) {
        await waitFor(() => count('close') === 1);
        expect(child.kill(second)).toBe(true);
      }
    },
    async cleanup() {
      if (
        !finished &&
        child.pid &&
        child.exitCode === null &&
        child.signalCode === null
      )
        child.kill('SIGKILL');
      await waitFor(() => finished);
    },
  };
}

function expectPortFree(port: number) {
  const reservation = Bun.listen({
    hostname: host,
    port,
    exclusive: true,
    socket: {
      data: (socket) => {
        socket.end();
      },
    },
  });
  reservation.stop(true);
}

async function freePortPair() {
  const first = Bun.serve({
    hostname: host,
    port: 0,
    fetch: () => new Response(),
  });
  try {
    const second = Bun.serve({
      hostname: host,
      port: 0,
      fetch: () => new Response(),
    });
    try {
      if (!first.port || !second.port || first.port === second.port)
        throw new Error('Missing independent test ports');
      return { mainPort: first.port, ingressPort: second.port };
    } finally {
      await second.stop(true);
    }
  } finally {
    await first.stop(true);
  }
}

test('B07 rolls back a main listener if the second bind fails after the port check', async () => {
  const { mainPort } = await freePortPair();
  let closes = 0;
  // Force a collision after checking an unused port, using the main listener
  // itself as the holder. Normal configuration parsing rejects equal ports.
  const pending = startGatewayListeners(
    { ...configuration(), port: mainPort, actionsIngressPort: mainPort },
    async () => ({
      fetch: () => new Response(),
      async close() {
        closes++;
      },
    }),
  );
  try {
    await expect(pending).rejects.toBeInstanceOf(GatewayListenerError);
    expect(closes).toBe(1);
    expectPortFree(mainPort);
  } finally {
    const listeners = await pending.catch(() => undefined);
    await listeners?.stop();
  }
});

for (const role of ['gateway', 'standby', 'leader'] as const) {
  test(`B07 ${role} exits on port conflict and after single or paired signals`, async () => {
    const { mainPort, ingressPort } = await freePortPair();
    for (const holder of ['bun', 'exclusive'] as const) {
      const occupied = ingressProcess(holder, mainPort, ingressPort);
      try {
        await occupied.ready();
        occupied.expectListening(ingressPort);
        const conflict = ingressProcess(role, mainPort, ingressPort);
        try {
          await conflict.expectExit(1);
          occupied.expectListening(ingressPort);
          await expect(
            fetch(localUrl(mainPort), {
              signal: AbortSignal.timeout(1_000),
              redirect: 'error',
            }),
          ).rejects.toThrow();
          expectPortFree(mainPort);
        } finally {
          await conflict.cleanup();
        }
      } finally {
        await occupied.cleanup();
      }
      expectPortFree(ingressPort);
    }
    for (const [first, second] of [
      ['SIGTERM'],
      ['SIGTERM', 'SIGINT'],
      ['SIGINT', 'SIGTERM'],
    ] as const) {
      const gateway = ingressProcess(role, mainPort, ingressPort);
      try {
        await gateway.ready();
        for (const port of [mainPort, ingressPort]) {
          gateway.expectListening(port);
          const response = await fetch(localUrl(port), {
            signal: AbortSignal.timeout(1_000),
            redirect: 'error',
          });
          expect(response.status).toBe(200);
          expect(response.headers.get('x-deepauto-ingress')).toBe(
            port === mainPort ? null : 'actions-v1',
          );
          await response.body?.cancel();
        }
        await gateway.shutdown(first, second);
        await gateway.expectExit(0);
      } finally {
        await gateway.cleanup();
      }
      expectPortFree(mainPort);
      expectPortFree(ingressPort);
    }
  }, 30_000);
}

for (const cancel of [false, true]) {
  test(`B05–B06 stream through the real Actions listener, cancel=${cancel}`, async () => {
    const config = configuration();
    const smoke = config.appConfiguration.codexSmoke;
    if (!smoke) throw new Error('Missing smoke fixture');
    const encoder = new TextEncoder();
    const gate: { release?: () => void } = {};
    const events: SmokeProxyResponse[] = [];
    smoke.trace = (event) => events.push(event);
    let calls = 0;
    let upstreamFinished = false;
    let aborted = false;
    const client = new AbortController();
    const deadline = AbortSignal.timeout(3000);
    const signal = AbortSignal.any([deadline, client.signal]);
    smoke.verifyOidcToken = async (_token, policy) => ({
      repository: policy.repository,
      repository_id: policy.repositoryId,
      workflow_ref: policy.workflowRef,
      ref: policy.ref,
      event_name: policy.eventName,
      run_id: '73',
      run_attempt: 1,
    });
    config.appConfiguration.executionService = {
      consumeExecutionBootstrapCapability: async () => true,
      bindExecutionToExternalRun: async () => false,
      getActiveExecutionBootstrap: async (_prisma, id, _now, _cipher, run) =>
        id === executionId &&
        run?.externalRunId === 73n &&
        run.externalRunAttempt === 1 &&
        run.smokeWorkspaceId === smoke.workspaceId
          ? {
              executionId: id,
              attemptId: 'attempt',
              instruction: codexSmokeInstruction('fixture'),
            }
          : null,
      acceptExecutionCallbackByExecutionId: async () => ({ accepted: false }),
    };
    smoke.proxy.fetch = async (_input, init) => {
      calls++;
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: fir'));
            controller.enqueue(encoder.encode('st\n\n'));
            gate.release = () => {
              gate.release = undefined;
              controller.enqueue(encoder.encode('data: second\n\n'));
              controller.close();
              upstreamFinished = true;
            };
          },
          cancel() {
            gate.release = undefined;
          },
        }),
        {
          status: 201,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        },
      );
    };
    const listeners = await startGatewayListeners(
      config,
      async ({ appConfiguration }) => ({
        fetch: createGatewayApp(appConfiguration).fetch,
        async close() {},
      }),
    );
    const url = (path: string) => localUrl(listeners.actionsIngressPort, path);
    try {
      const denied = await fetch(url(proxyPath), {
        method: 'POST',
        body: '{"stream":true}',
        signal,
      });
      expect(denied.status).toBe(401);
      await denied.body?.cancel();
      expect(calls).toBe(0);
      expect(events).toHaveLength(0);
      const session = await fetch(
        url(`${prefix}${executionId}/codex/session`),
        {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic' },
          signal,
        },
      );
      expect(session.status).toBe(200);
      const { accessToken } = (await session.json()) as { accessToken: string };
      const response = await fetch(url(proxyPath), {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ stream: true }),
        signal,
      });
      expect(response.status).toBe(201);
      expect(response.headers.get('content-type')).toStartWith(
        'text/event-stream',
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Missing response stream');
      const decoder = new TextDecoder();
      let received = '';
      while (!received.includes('\n\n')) {
        const part = await reader.read();
        if (part.done) throw new Error('Unexpected end of stream');
        received += decoder.decode(part.value, { stream: true });
      }
      expect(received).toBe('data: first\n\n');
      expect(upstreamFinished).toBe(false);
      expect(events).toEqual([
        {
          event: 'smoke_proxy_response',
          executionId,
          status: 201,
          streamRequested: true,
          isEventStream: true,
          durationMs: expect.any(Number),
        },
      ]);
      if (cancel) {
        client.abort();
        await reader.cancel().catch(() => undefined);
        while (!aborted && !deadline.aborted) await Bun.sleep(5);
        expect(aborted).toBe(true);
      } else {
        gate.release?.();
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          received += decoder.decode(part.value, { stream: true });
        }
        expect(received).toBe('data: first\n\ndata: second\n\n');
      }
      expect(calls).toBe(1);
      expect(events).toHaveLength(1);
    } finally {
      try {
        gate.release?.();
      } finally {
        client.abort();
        await listeners.stop();
      }
    }
  }, 5000);
}

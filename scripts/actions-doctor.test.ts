import { expect, test } from 'bun:test';
import {
  type DatabaseResult,
  type DoctorDependencies,
  runActionsDoctor,
  type VariableResult,
} from './actions-doctor';

const sentinel = 'fixture-material-never-print';
const origin = 'https://gateway.example.test';
const config = ['--profile', 'smoke'];
const local = [...config, '--scope', 'local'];
const remote = [...config, '--scope', 'public', '--compare-actions'];
const db = 'postgresql://127.0.0.1:5433/deepauto_test';
const cache = 'redis://127.0.0.1:6380/2';

function health(ingress: boolean) {
  return Response.json(
    { status: 'ok' },
    {
      headers: ingress
        ? { 'X-DeepAuto-Ingress': 'actions-v1', 'Cache-Control': 'no-store' }
        : {},
    },
  );
}

function fixture(feishu = false) {
  const common = feishu
    ? {
        LARK_APP_ID: 'app',
        LARK_APP_SECRET: sentinel,
        LARK_TENANT_KEY: 'tenant',
        LARK_WORKSPACE_ID: 'workspace',
        LARK_ALLOWED_GROUP_CHAT_IDS: 'oc_One,oc_Two',
        LARK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
        DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: origin,
      }
    : { DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: 'workspace' };
  const gateway: NodeJS.ProcessEnv = {
    ...common,
    DATABASE_URL: db,
    GITHUB_WEBHOOK_SECRET: 's'.repeat(48),
    GITHUB_WORKSPACE_ID: 'webhooks',
    GITHUB_BOT_MENTION: '@fixture',
    DEEPAUTO_GATEWAY_PORT: '7681',
    DEEPAUTO_ACTIONS_INGRESS_PORT: '7682',
    DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL:
      'https://model.example.test/responses',
    DEEPAUTO_CODEX_UPSTREAM_API_KEY: sentinel,
    DEEPAUTO_CODEX_MODEL: 'fixture',
    DEEPAUTO_CODEX_SESSION_TOKEN_SECRET: 's'.repeat(48),
    ...(feishu
      ? {
          REDIS_URL: cache,
          LARK_BOT_OPEN_ID: 'ou_Bot',
          LARK_OAUTH_REDIRECT_URI: 'http://127.0.0.1:7681/callback',
        }
      : { DEEPAUTO_CODEX_SMOKE_GATEWAY_URL: origin }),
  };
  const worker: NodeJS.ProcessEnv = {
    ...common,
    DATABASE_URL: db,
    REDIS_URL: cache,
    GITHUB_APP_ID: '1',
    GITHUB_APP_INSTALLATION_ID: '2',
    GITHUB_APP_PRIVATE_KEY: sentinel,
    GITHUB_BOT_USER_ID: '3',
    DEEPAUTO_GITHUB_REPOSITORY: 'liaowenjie15/DeepAuto-Agent',
    DEEPAUTO_GITHUB_REPOSITORY_ID: '1423344804',
  };
  const smoke: NodeJS.ProcessEnv = {
    DATABASE_URL: db,
    DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID: 'workspace',
  };
  const files = new Map([
    ['.env.gateway.local', gateway],
    ['.env.worker.local', worker],
    ['.env.smoke.local', smoke],
  ]);
  const reads: string[] = [];
  const requests: string[] = [];
  const variables: string[] = [];
  const deadlines: number[] = [];
  let clock = 0;
  const deps: DoctorDependencies = {
    now: () => clock++,
    deadline(ms) {
      deadlines.push(ms);
      return AbortSignal.timeout(ms);
    },
    async readFile(path) {
      reads.push(path);
      const environment = files.get(path);
      if (!environment) throw new Error(sentinel);
      return Object.entries(environment)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
    },
    async database(input) {
      requests.push('database');
      expect(input.workspaceId === 'workspace').toBe(true);
      expect(input.schema === 'public').toBe(true);
      return 'OK';
    },
    async redis() {
      requests.push('redis');
      return true;
    },
    async http(url, init) {
      requests.push(url);
      expect(Object.keys(init).sort()).toEqual([
        'method',
        'redirect',
        'signal',
      ]);
      expect(init.method).toBe('GET');
      expect(init.redirect).toBe('error');
      return health(!url.includes(':7681/'));
    },
    async variable(repository, name) {
      variables.push(`${repository}/${name}`);
      return { kind: 'value', value: `${origin}/` };
    },
  };
  return {
    gateway,
    worker,
    smoke,
    files,
    deps,
    requests,
    variables,
    reads,
    deadlines,
  };
}

test('C01 config reads exactly the selected files, with no IO to services or implicit fallback', async () => {
  const f = fixture();
  const output = await runActionsDoctor(config, f.deps);
  expect(output.exitCode).toBe(0);
  expect(output.report.scope).toBe('config');
  expect(f.reads).toEqual([...f.files.keys()]);
  f.reads.length = 0;
  const paths = [
    '--gateway-env',
    'gateway',
    '--worker-env',
    'worker',
    '--smoke-env',
    'cli',
  ];
  f.files.set('gateway', f.gateway);
  f.files.set('worker', f.worker);
  const missing = await runActionsDoctor([...config, ...paths], f.deps);
  expect(missing.exitCode).toBe(2);
  expect(f.reads).toEqual(['gateway', 'worker', 'cli']);
  f.files.set('cli', f.smoke);
  expect((await runActionsDoctor([...config, ...paths], f.deps)).exitCode).toBe(
    0,
  );
  expect(f.requests).toHaveLength(0);
  expect(f.variables).toHaveLength(0);
  expect(f.deadlines).toHaveLength(0);
});

test('A04–A05 and C02 fail before any probe for inconsistent roles or unsafe targets', async () => {
  for (const [role, field, value, check] of [
    ['gateway', 'DEEPAUTO_CODEX_MODEL', '', 'gateway.proxy'],
    ['gateway', 'DEEPAUTO_ACTIONS_INGRESS_PORT', '7681', 'gateway.ports'],
    [
      'gateway',
      'DEEPAUTO_CODEX_SMOKE_GATEWAY_URL',
      `${origin}/other`,
      'gateway.origin',
    ],
    ['worker', 'DEEPAUTO_GITHUB_REPOSITORY_ID', '99', 'worker.repository'],
    [
      'worker',
      'DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID',
      'other',
      'worker.workspace',
    ],
    ['smoke', 'DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID', 'other', 'smoke.workspace'],
    ['smoke', 'DATABASE_URL', `${db}?schema=other`, 'smoke.databaseTarget'],
    ['smoke', 'DATABASE_URL', `${db}_other`, 'smoke.databaseTarget'],
    [
      'worker',
      'DATABASE_URL',
      db.replace('5433', '5434'),
      'worker.databaseTarget',
    ],
    [
      'worker',
      'DATABASE_URL',
      `${db}?host=example.test`,
      'worker.databaseTarget',
    ],
    ['worker', 'REDIS_URL', 'redis://example.test/2', 'worker.redisTarget'],
    [
      'worker',
      'DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME',
      'deepauto-execute',
      'worker.queues',
    ],
    ['gateway', 'DEEPAUTO_EXECUTION_QUEUE_NAME', 'other', 'worker.queues'],
  ] as const) {
    const f = fixture();
    f[role][field] = value;
    const output = await runActionsDoctor(remote, f.deps);
    expect(output.exitCode).toBe(1);
    expect(
      output.report.checks.find((entry) => entry.name === check)?.status,
    ).toBe('FAIL');
    expect(f.requests).toHaveLength(0);
    expect(f.variables).toHaveLength(0);
  }
  const f = fixture();
  f.worker.DATABASE_URL = `${db.replace('127.0.0.1', 'separate@localhost')}?schema=public`;
  expect((await runActionsDoctor(config, f.deps)).exitCode).toBe(0);
  const inherited = await runActionsDoctor(local, f.deps, {
    DEEPAUTO_GATEWAY_PORT: '7682',
  });
  expect(inherited.exitCode).toBe(1);
  expect(f.gateway.DEEPAUTO_GATEWAY_PORT).toBe('7681');
  expect(f.requests).toHaveLength(0);
});

test('A03–A04 C02 report a broken field group without cascading unrelated errors', async () => {
  for (const [role, field, value, group] of [
    ['gateway', 'DEEPAUTO_CODEX_MODEL', '', 'gateway.proxy'],
    ['gateway', 'DEEPAUTO_ACTIONS_INGRESS_PORT', '7681', 'gateway.ports'],
    ['gateway', 'GITHUB_WEBHOOK_SECRET', '', 'gateway.webhook'],
    ['worker', 'GITHUB_APP_PRIVATE_KEY', '', 'worker.identity'],
    ['worker', 'DEEPAUTO_GITHUB_REPOSITORY', '', 'worker.repository'],
  ] as const) {
    const f = fixture();
    f[role][field] = value;
    const { report, exitCode } = await runActionsDoctor(remote, f.deps);
    expect(exitCode).toBe(1);
    expect(
      report.checks
        .filter(({ status }) => status === 'FAIL')
        .map(({ name }) => name),
    ).toEqual([`${role}.config`, group]);
    expect(f.requests).toHaveLength(0);
    expect(f.variables).toHaveLength(0);
    expect(JSON.stringify(report)).not.toContain(sentinel);
  }
});

test('C03 and C06 local checks use only role-specific loopback dependencies and do not infer consumption', async () => {
  const f = fixture();
  const output = await runActionsDoctor(local, f.deps);
  expect(output.exitCode).toBe(0);
  expect(output.report.workerConsumption).toBe('UNVERIFIED');
  expect(f.requests).toEqual([
    'database',
    'database',
    'database',
    'redis',
    'http://127.0.0.1:7681/healthz',
    'http://127.0.0.1:7682/healthz',
  ]);
  expect(f.deadlines).toEqual(Array(6).fill(3000));
  expect(f.variables).toHaveLength(0);
  for (const reason of [
    'DATABASE_UNAVAILABLE',
    'SCHEMA_MISSING',
    'REPOSITORY_DISABLED',
    'READ_DENIED',
  ] as const) {
    f.deps.database = async () => reason;
    const failed = await runActionsDoctor(local, f.deps);
    expect(failed.exitCode).toBe(reason === 'READ_DENIED' ? 2 : 1);
    expect(failed.report.checks.some((check) => check.reason === reason)).toBe(
      true,
    );
  }
  const broken = fixture();
  broken.deps.redis = async () => false;
  broken.deps.http = async (url) => {
    if (url.includes(':7681/')) throw new Error(sentinel);
    return health(false);
  };
  const failures = (
    await runActionsDoctor(local, broken.deps)
  ).report.checks.filter((check) => check.status === 'FAIL');
  expect(failures.map((check) => check.reason)).toEqual([
    'REDIS_UNAVAILABLE',
    'HEALTH_UNAVAILABLE',
    'INGRESS_MARKER',
  ]);
});

test('C04 public makes one credential-free GET and rejects non-ingress responses and network errors', async () => {
  for (const response of [
    () => health(false),
    () => new Response(sentinel, { headers: { 'content-type': 'text/html' } }),
    () => new Response(null, { status: 302 }),
    () =>
      Response.json(
        { status: 'other' },
        { headers: { 'X-DeepAuto-Ingress': 'actions-v1' } },
      ),
    () => {
      throw new Error(sentinel);
    },
  ]) {
    const f = fixture();
    const get = f.deps.http;
    f.deps.http = async (url, init) => {
      if (!url.startsWith('https:')) return get(url, init);
      f.requests.push(url);
      return response();
    };
    const output = await runActionsDoctor(
      [...config, '--scope', 'public'],
      f.deps,
    );
    expect(output.exitCode).toBe(1);
    expect(
      output.report.checks.find((check) => check.name === 'public.health')
        ?.status,
    ).toBe('FAIL');
    expect(f.requests.filter((url) => url.startsWith('https:'))).toEqual([
      `${origin}/healthz`,
    ]);
    expect(f.variables).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(sentinel);
  }
});

test('C05 only compares the single same-name variable on the fixed repository', async () => {
  const f = fixture();
  const output = await runActionsDoctor(remote, f.deps);
  expect(output.exitCode).toBe(0);
  expect(f.variables).toEqual([
    'liaowenjie15/DeepAuto-Agent/DEEPAUTO_CODEX_SMOKE_GATEWAY_URL',
  ]);
  expect(f.deadlines.slice(-2)).toEqual([5000, 10000]);
  const cases: [VariableResult, number][] = [
    [{ kind: 'value', value: 'https://other.example.test' }, 1],
    [{ kind: 'value', value: `${origin}/path` }, 1],
    [{ kind: 'missing' }, 1],
    [{ kind: 'unavailable' }, 2],
  ];
  for (const [value, code] of cases) {
    f.deps.variable = async () => value;
    expect((await runActionsDoctor(remote, f.deps)).exitCode).toBe(code);
  }
});

test('C06 Feishu compares both identities, Redis DB and admission independently of smoke', async () => {
  const f = fixture(true);
  const args = [
    '--profile',
    'feishu',
    '--scope',
    'public',
    '--compare-actions',
  ];
  f.worker.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL = `${origin}:443/`;
  f.worker.LARK_ALLOWED_GROUP_CHAT_IDS = 'oc_Two,oc_One';
  f.worker.REDIS_URL = cache.replace('/2', '/?db=2');
  const disabled = await runActionsDoctor(args, f.deps);
  expect(disabled.exitCode).toBe(0);
  expect(disabled.report.pilotAdmission).toBe('disabled');
  expect(f.reads).toEqual(['.env.gateway.local', '.env.worker.local']);
  expect(f.requests.slice(0, 4)).toEqual([
    'database',
    'database',
    'redis',
    'redis',
  ]);
  expect(f.variables).toEqual([
    'liaowenjie15/DeepAuto-Agent/DEEPAUTO_CODEX_FEISHU_GATEWAY_URL',
  ]);
  Object.assign(f.gateway, {
    LARK_CODEX_PILOT_ENABLED: 'true',
    LARK_CODEX_PILOT_MEMBER_ID: 'member',
    LARK_CODEX_PILOT_CHAT_ID: 'oc_One',
    LARK_CODEX_PILOT_TEXT: 'synthetic',
  });
  f.deps.database = async (input) =>
    input.memberId === 'member' ? 'OK' : 'MEMBER_UNAVAILABLE';
  const withoutResponder = await runActionsDoctor(args, f.deps);
  expect(withoutResponder.exitCode).toBe(1);
  Object.assign(f.worker, {
    LARK_OAUTH_REDIRECT_URI: f.gateway.LARK_OAUTH_REDIRECT_URI,
    DEEPAUTO_CODEX_MODEL: 'synthetic-responder',
    DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL:
      'https://model.example.test/responses',
    DEEPAUTO_CODEX_UPSTREAM_API_KEY: sentinel,
  });
  const enabled = await runActionsDoctor(args, f.deps);
  expect(enabled.exitCode).toBe(0);
  expect(enabled.report.pilotAdmission).toBe('enabled');
  for (const changed of [
    { LARK_TENANT_KEY: 'other' },
    { LARK_APP_ID: 'other' },
    { LARK_APP_SECRET: 'other' },
    { LARK_WORKSPACE_ID: 'other' },
    { LARK_ALLOWED_GROUP_CHAT_IDS: 'oc_Two' },
    { REDIS_URL: cache.replace('/2', '/3') },
    { REDIS_URL: cache.replace('6380', '6381') },
    { DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: 'https://other.example.test' },
    { DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: 'http://other.example.test' },
  ]) {
    const mismatch = fixture(true);
    Object.assign(mismatch.worker, changed);
    expect((await runActionsDoctor(args, mismatch.deps)).exitCode).toBe(1);
    expect(mismatch.requests).toHaveLength(0);
  }
});

test('C03–C05 deadlines bound stuck checks even when a dependency does not settle', async () => {
  for (const limit of [3000, 5000, 10000]) {
    const f = fixture();
    f.deps.deadline = (ms) => AbortSignal.timeout(ms === limit ? 5 : ms);
    const pending = () => new Promise<never>(() => {});
    if (limit === 3000) f.deps.redis = pending;
    if (limit === 5000) {
      const localHealth = f.deps.http;
      f.deps.http = (url, init) =>
        url.startsWith('https:') ? pending() : localHealth(url, init);
    }
    if (limit === 10000) f.deps.variable = pending;
    const output = await runActionsDoctor(remote, f.deps);
    expect(output.exitCode).toBe(limit === 10000 ? 2 : 1);
    expect(
      output.report.checks.some(({ reason }) => reason === 'TIMEOUT'),
    ).toBe(true);
  }
});

test('C07–C08 redact all inputs, reject unknown states and give definite failures precedence', async () => {
  const f = fixture();
  f.deps.variable = async () => {
    throw new Error(sentinel);
  };
  f.deps.database = async () => sentinel as DatabaseResult;
  expect((await runActionsDoctor(remote, f.deps)).exitCode).toBe(2);
  f.deps.redis = async () => {
    throw new Error(sentinel);
  };
  const output = await runActionsDoctor(remote, f.deps);
  expect(output.exitCode).toBe(1);
  const json = JSON.stringify(output);
  for (const forbidden of [
    sentinel,
    origin,
    'workspace-id',
    db,
    cache,
    '.env.',
    'END_TO_END_PASS',
  ])
    expect(json).not.toContain(forbidden);
  for (const check of output.report.checks) {
    expect(Object.keys(check).sort()).toEqual([
      'durationMs',
      'name',
      'reason',
      'status',
    ]);
    expect(['PASS', 'FAIL', 'BLOCKED', 'SKIPPED']).toContain(check.status);
    expect(check.durationMs).toBeGreaterThanOrEqual(0);
  }
  const invalid = fixture();
  for (const args of [
    [],
    ['--profile', sentinel],
    [...config, '--scope', 'other'],
    [...local, '--compare-actions'],
    [...config, '--gateway-env', origin],
    [...config, '--profile', 'feishu'],
    [...remote, '--url', origin],
  ]) {
    const result = await runActionsDoctor(args, invalid.deps);
    expect(result.exitCode).toBe(2);
    expect(JSON.stringify(result)).not.toContain(sentinel);
  }
  expect(invalid.reads).toHaveLength(0);
  expect(invalid.requests).toHaveLength(0);
});

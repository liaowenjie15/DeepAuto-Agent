import { parse } from 'dotenv';
import { configuredCodexProxy } from '../apps/gateway/src/app';
import {
  gatewayWebhookSchema,
  parseGatewayConfiguration,
  parseGatewayPorts,
} from '../apps/gateway/src/gateway-bootstrap';
import {
  parseWorkerConfiguration,
  workerGitHubIdentitySchema,
  workerQueueSchema,
} from '../apps/worker/src/worker-bootstrap';
import {
  codexGatewayOrigin,
  codexSmokeRepository,
  codexSmokeRepositoryId,
} from '../packages/contracts/src/index';

export type Profile = 'smoke' | 'feishu';
export type Role = 'gateway' | 'worker' | 'smoke';
export type VariableName =
  | 'DEEPAUTO_CODEX_SMOKE_GATEWAY_URL'
  | 'DEEPAUTO_CODEX_FEISHU_GATEWAY_URL';

export type DatabaseTarget = {
  url: string;
  database: string;
  schema: string;
};
export type LocalConfiguration = {
  profile: Profile;
  variable: VariableName;
  origin: string;
  workspaceId: string;
  memberId?: string;
  port: number;
  ingressPort: number;
  databases: Map<Role, DatabaseTarget>;
  redis: Map<Role, string>;
};

export type ConfigurationCheck = (
  name: string,
  result: boolean | undefined,
  failure:
    | 'INVALID_CONFIGURATION'
    | 'INVALID_PORTS'
    | 'INVALID_PROXY'
    | 'INVALID_ORIGIN'
    | 'INVALID_IDENTITY'
    | 'INVALID_REPOSITORY'
    | 'INVALID_QUEUES'
    | 'INVALID_LOCAL_TARGET'
    | 'WORKSPACE_MISMATCH'
    | 'ORIGIN_MISMATCH'
    | 'TARGET_MISMATCH',
) => void;

export function roleEnvironment(contents: string, shell: NodeJS.ProcessEnv) {
  const environment: NodeJS.ProcessEnv = parse(contents);
  // dotenv override:false gives inherited values precedence, even empty strings.
  for (const key of Object.keys(shell)) {
    if (
      /^(?:DATABASE_URL$|REDIS_URL$|GITHUB_|LARK_|DEEPAUTO_)/.test(key) &&
      shell[key] !== undefined
    )
      environment[key] = shell[key];
  }
  return environment;
}

function localTarget(raw: string, service: 'database' | 'redis') {
  const url = new URL(raw);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.hash ||
    url.port === '0' ||
    !/^\/[^/]*$/.test(url.pathname || '/')
  )
    throw new Error();
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  // Do not let driver-specific connection options override a loopback target.
  const allowed =
    service === 'database'
      ? [
          'schema',
          'sslmode',
          'connect_timeout',
          'connection_limit',
          'pool_timeout',
        ]
      : ['db'];
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1)
      throw new Error();
  }
  return url;
}

function databaseTarget(raw: string) {
  const url = localTarget(raw, 'database');
  const database = decodeURIComponent(url.pathname.slice(1));
  const schema = url.searchParams.get('schema') ?? 'public';
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !database ||
    /[\s/\\]/.test(database) ||
    database.includes('\0') ||
    !/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(schema)
  )
    throw new Error();
  url.port ||= '5432';
  const key = JSON.stringify([
    url.hostname,
    url.port || '5432',
    database,
    schema,
  ]);
  for (const option of [
    'schema',
    'connect_timeout',
    'connection_limit',
    'pool_timeout',
  ])
    url.searchParams.delete(option);
  return { key, target: { url: url.href, database, schema } };
}

function redisTarget(raw: string) {
  const url = localTarget(raw, 'redis');
  const path = url.pathname.slice(1);
  const query = url.searchParams.get('db');
  const db = path || (query ?? '0');
  if (
    !['redis:', 'rediss:'].includes(url.protocol) ||
    (path && query !== null && path !== query) ||
    !/^\d+$/.test(db) ||
    !Number.isSafeInteger(Number(db))
  )
    throw new Error();
  url.port ||= '6379';
  url.search = '';
  url.pathname = `/${Number(db)}`;
  return {
    key: JSON.stringify([
      url.protocol,
      url.hostname,
      url.port || '6379',
      Number(db),
    ]),
    target: url.href,
  };
}

function attempt<T>(parseValue: () => T): T | undefined {
  try {
    return parseValue();
  } catch {
    return undefined;
  }
}

function groups(value?: string) {
  return [
    ...new Set(
      value
        ?.split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ].sort();
}

export function inspectConfiguration(
  profile: Profile,
  files: Record<Role, NodeJS.ProcessEnv>,
  record: ConfigurationCheck,
): LocalConfiguration | undefined {
  let invalid = false;
  const check: ConfigurationCheck = (name, result, failure) => {
    if (result === false) invalid = true;
    record(name, result, failure);
  };
  const { gateway, worker, smoke } = files;
  const main = attempt(() => parseGatewayConfiguration(gateway));
  const consumer = attempt(() => parseWorkerConfiguration(worker));
  check('gateway.config', Boolean(main), 'INVALID_CONFIGURATION');
  check('worker.config', Boolean(consumer), 'INVALID_CONFIGURATION');
  // Diagnose each group independently. A missing model setting must not
  // invalidate a correctly configured listener, queue or workspace.
  check(
    'gateway.webhook',
    gatewayWebhookSchema.safeParse(gateway).success,
    'INVALID_IDENTITY',
  );
  check(
    'worker.identity',
    workerGitHubIdentitySchema.safeParse(worker).success,
    'INVALID_IDENTITY',
  );
  const ports = main ?? attempt(() => parseGatewayPorts(gateway));
  const port = ports?.port;
  const ingressPort = ports?.actionsIngressPort;
  check('gateway.ports', Boolean(ingressPort), 'INVALID_PORTS');
  const variable =
    profile === 'smoke'
      ? 'DEEPAUTO_CODEX_SMOKE_GATEWAY_URL'
      : 'DEEPAUTO_CODEX_FEISHU_GATEWAY_URL';
  const origin = codexGatewayOrigin(gateway[variable]?.trim() ?? '');
  check('gateway.origin', Boolean(origin), 'INVALID_ORIGIN');
  const proxy =
    origin &&
    attempt(() =>
      configuredCodexProxy({
        publicBaseUrl: `${origin}/codex/proxy/v1`,
        upstreamResponsesUrl:
          gateway.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL?.trim() ?? '',
        upstreamApiKey: gateway.DEEPAUTO_CODEX_UPSTREAM_API_KEY?.trim() ?? '',
        model: gateway.DEEPAUTO_CODEX_MODEL?.trim() ?? '',
        sessionTokenSecret:
          gateway.DEEPAUTO_CODEX_SESSION_TOKEN_SECRET?.trim() ?? '',
      }),
    );
  check('gateway.proxy', Boolean(proxy), 'INVALID_PROXY');
  check(
    'worker.repository',
    Boolean(
      worker.DEEPAUTO_GITHUB_REPOSITORY?.trim() === codexSmokeRepository &&
        worker.DEEPAUTO_GITHUB_REPOSITORY_ID?.trim() === codexSmokeRepositoryId,
    ),
    'INVALID_REPOSITORY',
  );
  const queues = consumer ?? attempt(() => workerQueueSchema.parse(worker));
  const queue = queues?.DEEPAUTO_EXECUTION_QUEUE_NAME;
  const control = queues?.DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME;
  check(
    'worker.queues',
    Boolean(
      queue &&
        control &&
        queue !== control &&
        !/[:\s]/.test(queue + control) &&
        (!gateway.DEEPAUTO_EXECUTION_QUEUE_NAME?.trim() ||
          gateway.DEEPAUTO_EXECUTION_QUEUE_NAME.trim() === queue) &&
        (!gateway.DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME?.trim() ||
          gateway.DEEPAUTO_EXECUTION_CONTROL_QUEUE_NAME.trim() === control),
    ),
    'INVALID_QUEUES',
  );

  const workspaceField =
    profile === 'smoke'
      ? 'DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID'
      : 'LARK_WORKSPACE_ID';
  const workspaceId = gateway[workspaceField]?.trim();
  const workerWorkspace = worker[workspaceField]?.trim();
  check('gateway.workspace', Boolean(workspaceId), 'INVALID_IDENTITY');
  check(
    'worker.workspace',
    Boolean(workspaceId && workerWorkspace === workspaceId),
    'WORKSPACE_MISMATCH',
  );
  check(
    'smoke.workspace',
    profile === 'smoke'
      ? Boolean(
          workspaceId &&
            smoke.DEEPAUTO_CODEX_SMOKE_WORKSPACE_ID?.trim() === workspaceId,
        )
      : undefined,
    'WORKSPACE_MISMATCH',
  );
  if (profile === 'feishu') {
    const workerOrigin = codexGatewayOrigin(
      worker.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL?.trim() ?? '',
    );
    check(
      'worker.origin',
      Boolean(origin && origin === workerOrigin),
      workerOrigin ? 'ORIGIN_MISMATCH' : 'INVALID_ORIGIN',
    );
    const authorized = groups(worker.LARK_ALLOWED_GROUP_CHAT_IDS);
    const pilotEnabled = gateway.LARK_CODEX_PILOT_ENABLED === 'true';
    check(
      'worker.responder',
      pilotEnabled
        ? Boolean(
            consumer?.LARK_OAUTH_REDIRECT_URI &&
              consumer.DEEPAUTO_CODEX_MODEL &&
              consumer.DEEPAUTO_CODEX_UPSTREAM_API_KEY &&
              /\/responses\/?$/.test(
                consumer.DEEPAUTO_CODEX_UPSTREAM_RESPONSES_URL ?? '',
              ),
          )
        : undefined,
      'INVALID_CONFIGURATION',
    );
    check(
      'feishu.identity',
      [
        'LARK_APP_ID',
        'LARK_APP_SECRET',
        'LARK_TENANT_KEY',
        'LARK_TOKEN_ENCRYPTION_KEY',
      ].every(
        (key) =>
          Boolean(gateway[key]?.trim()) &&
          gateway[key]?.trim() === worker[key]?.trim(),
      ) &&
        Boolean(
          gateway.LARK_BOT_OPEN_ID?.trim() &&
            gateway.LARK_OAUTH_REDIRECT_URI?.trim(),
        ) &&
        JSON.stringify(groups(gateway.LARK_ALLOWED_GROUP_CHAT_IDS)) ===
          JSON.stringify(authorized) &&
        (!pilotEnabled ||
          Boolean(
            gateway.LARK_CODEX_PILOT_MEMBER_ID?.trim() &&
              authorized.includes(
                gateway.LARK_CODEX_PILOT_CHAT_ID?.trim() ?? '',
              ),
          )),
      'INVALID_IDENTITY',
    );
  }
  const databases = new Map<Role, DatabaseTarget>();
  const redis = new Map<Role, string>();
  let databaseKey: string | undefined;
  let redisKey: string | undefined;
  const roles: Role[] =
    profile === 'smoke'
      ? ['gateway', 'worker', 'smoke']
      : ['gateway', 'worker'];
  for (const role of roles) {
    const db = attempt(() => databaseTarget(files[role].DATABASE_URL ?? ''));
    databaseKey ??= db?.key;
    check(
      `${role}.databaseTarget`,
      Boolean(db && db.key === databaseKey),
      db ? 'TARGET_MISMATCH' : 'INVALID_LOCAL_TARGET',
    );
    if (db) databases.set(role, db.target);
    if (role === 'smoke') continue;
    const raw = files[role].REDIS_URL?.trim();
    if (role === 'gateway' && !main?.lark && profile === 'smoke' && !raw) {
      check('gateway.redisTarget', undefined, 'INVALID_LOCAL_TARGET');
      continue;
    }
    const cache = attempt(() => redisTarget(raw ?? ''));
    redisKey ??= cache?.key;
    check(
      `${role}.redisTarget`,
      Boolean(cache && cache.key === redisKey),
      cache ? 'TARGET_MISMATCH' : 'INVALID_LOCAL_TARGET',
    );
    if (cache) redis.set(role, cache.target);
  }
  if (
    invalid ||
    !main ||
    !consumer ||
    !origin ||
    !proxy ||
    !workspaceId ||
    !port ||
    !ingressPort ||
    !(profile === 'smoke'
      ? main.appConfiguration.codexSmoke
      : main.appConfiguration.codexFeishu)
  )
    return undefined;
  return {
    profile,
    origin,
    variable,
    port,
    ingressPort,
    workspaceId,
    memberId:
      profile === 'feishu' ? main.lark?.codexPilot?.memberId : undefined,
    databases,
    redis,
  };
}

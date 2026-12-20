import {
  codexGatewayOrigin,
  codexSmokeRepository,
} from '../packages/contracts/src/index';
import type {
  ConfigurationCheck,
  DatabaseTarget,
  LocalConfiguration,
  Profile,
  Role,
  VariableName,
} from './actions-doctor-config';

type Scope = 'config' | 'local' | 'public';
type Status = 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIPPED';
type Reason =
  | Parameters<ConfigurationCheck>[2]
  | 'OK'
  | 'NOT_APPLICABLE'
  | 'INVALID_ARGUMENTS'
  | 'CONFIG_UNREADABLE'
  | 'DATABASE_UNAVAILABLE'
  | 'SCHEMA_MISSING'
  | 'REPOSITORY_DISABLED'
  | 'MEMBER_UNAVAILABLE'
  | 'READ_DENIED'
  | 'REDIS_UNAVAILABLE'
  | 'HEALTH_UNAVAILABLE'
  | 'HEALTH_RESPONSE'
  | 'INGRESS_MARKER'
  | 'VARIABLE_MISSING'
  | 'VARIABLE_MISMATCH'
  | 'VARIABLE_UNAVAILABLE'
  | 'TIMEOUT'
  | 'INDETERMINATE'
  | 'DOCTOR_UNAVAILABLE';
type Check = {
  name: string;
  status: Status;
  reason: Reason;
  durationMs: number;
};
type Report = {
  profile: Profile | null;
  scope: Scope | null;
  workerConsumption: 'UNVERIFIED';
  pilotAdmission: 'enabled' | 'disabled' | 'UNVERIFIED' | 'N/A';
  checks: Check[];
};
type Options = {
  profile: Profile;
  scope: Scope;
  compare: boolean;
  paths: Record<Role, string>;
};
export type DatabaseProbe = DatabaseTarget & {
  profile: Profile;
  workspaceId: string;
  memberId?: string;
};
export type DatabaseResult =
  | 'OK'
  | 'SCHEMA_MISSING'
  | 'REPOSITORY_DISABLED'
  | 'MEMBER_UNAVAILABLE'
  | 'READ_DENIED'
  | 'DATABASE_UNAVAILABLE';
export type VariableResult =
  | { kind: 'value'; value: string }
  | { kind: 'missing' | 'unavailable' };
export type DoctorDependencies = {
  now(): number;
  deadline?(milliseconds: number): AbortSignal;
  readFile(path: string): Promise<string>;
  database(input: DatabaseProbe, signal: AbortSignal): Promise<DatabaseResult>;
  redis(url: string, signal: AbortSignal): Promise<boolean>;
  http(
    url: string,
    init: { method: 'GET'; redirect: 'error'; signal: AbortSignal },
  ): Promise<Response>;
  variable(
    repository: typeof codexSmokeRepository,
    name: VariableName,
    signal: AbortSignal,
  ): Promise<VariableResult>;
};

function options(args: readonly string[]): Options | undefined {
  const paths = {
    gateway: '.env.gateway.local',
    worker: '.env.worker.local',
    smoke: '.env.smoke.local',
  };
  const seen = new Set<string>();
  let profile: Profile | undefined;
  let scope: Scope = 'config';
  let compare = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!flag || seen.has(flag)) return undefined;
    seen.add(flag);
    if (flag === '--compare-actions') {
      compare = true;
      continue;
    }
    const value = args[++i];
    if (!value?.trim() || value.startsWith('-')) return undefined;
    if (flag === '--profile' && (value === 'smoke' || value === 'feishu'))
      profile = value;
    else if (
      flag === '--scope' &&
      (value === 'config' || value === 'local' || value === 'public')
    )
      scope = value;
    else if (
      flag === '--gateway-env' ||
      flag === '--worker-env' ||
      flag === '--smoke-env'
    ) {
      if (/^[a-z][a-z0-9+.-]*:|[\r\n]/i.test(value) || value.includes('\0'))
        return undefined;
      if (flag === '--gateway-env') paths.gateway = value;
      else if (flag === '--worker-env') paths.worker = value;
      else paths.smoke = value;
    } else return undefined;
  }
  if (!profile || (compare && scope !== 'public')) return undefined;
  return { profile, scope, compare, paths };
}

function result(report: Report) {
  const code = report.checks.some(({ status }) => status === 'FAIL')
    ? 1
    : report.checks.some(({ status }) => status === 'BLOCKED')
      ? 2
      : 0;
  return { report, exitCode: code };
}

function unavailable(reason: 'INVALID_ARGUMENTS' | 'DOCTOR_UNAVAILABLE') {
  return result({
    profile: null,
    scope: null,
    workerConsumption: 'UNVERIFIED',
    pilotAdmission: 'UNVERIFIED',
    checks: [{ name: 'doctor', status: 'BLOCKED', reason, durationMs: 0 }],
  });
}

async function health(response: Response, ingress: boolean): Promise<Reason> {
  if (
    response.status !== 200 ||
    response.redirected ||
    response.headers
      .get('content-type')
      ?.split(';')[0]
      ?.trim()
      .toLowerCase() !== 'application/json'
  ) {
    await response.body?.cancel();
    return 'HEALTH_RESPONSE';
  }
  const marker = response.headers.get('x-deepauto-ingress');
  if (ingress ? marker !== 'actions-v1' : marker !== null) {
    await response.body?.cancel();
    return 'INGRESS_MARKER';
  }
  const reader = response.body?.getReader();
  if (!reader) return 'HEALTH_RESPONSE';
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 1024) return 'HEALTH_RESPONSE';
      chunks.push(part.value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return body?.status === 'ok' && Object.keys(body).length === 1
      ? 'OK'
      : 'HEALTH_RESPONSE';
  } catch {
    return 'HEALTH_RESPONSE';
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function databaseReason(value: DatabaseResult): Reason {
  switch (value) {
    case 'OK':
    case 'SCHEMA_MISSING':
    case 'REPOSITORY_DISABLED':
    case 'MEMBER_UNAVAILABLE':
    case 'READ_DENIED':
    case 'DATABASE_UNAVAILABLE':
      return value;
    default:
      return 'INDETERMINATE';
  }
}

async function probeConnections(
  config: LocalConfiguration,
  args: Options,
  deps: DoctorDependencies,
  checks: Check[],
) {
  async function probe(
    name: string,
    timeout: number,
    failure: Reason,
    run: (signal: AbortSignal) => Promise<Reason>,
  ) {
    const start = deps.now();
    const signal = deps.deadline?.(timeout) ?? AbortSignal.timeout(timeout);
    let onTimeout: () => void = () => {};
    let reason: Reason;
    try {
      reason = await Promise.race([
        new Promise<Reason>((resolve) => {
          onTimeout = () => resolve('TIMEOUT');
          if (signal.aborted) onTimeout();
          else signal.addEventListener('abort', onTimeout, { once: true });
        }),
        run(signal),
      ]);
    } catch {
      reason = signal.aborted ? 'TIMEOUT' : failure;
    } finally {
      signal.removeEventListener('abort', onTimeout);
    }
    const blocked =
      reason === 'READ_DENIED' ||
      reason === 'VARIABLE_UNAVAILABLE' ||
      reason === 'INDETERMINATE' ||
      (reason === 'TIMEOUT' && name === 'actions.variable');
    checks.push({
      name,
      reason,
      status: reason === 'OK' ? 'PASS' : blocked ? 'BLOCKED' : 'FAIL',
      durationMs: Math.max(0, Math.round(deps.now() - start)),
    });
  }

  for (const [role, target] of config.databases) {
    await probe(
      `${role}.database`,
      3000,
      'DATABASE_UNAVAILABLE',
      async (signal) =>
        databaseReason(
          await deps.database(
            {
              ...target,
              profile: config.profile,
              workspaceId: config.workspaceId,
              memberId: config.memberId,
            },
            signal,
          ),
        ),
    );
  }
  for (const [role, target] of config.redis) {
    await probe(`${role}.redis`, 3000, 'REDIS_UNAVAILABLE', async (signal) => {
      const ok = await deps.redis(target, signal);
      return ok === true
        ? 'OK'
        : ok === false
          ? 'REDIS_UNAVAILABLE'
          : 'INDETERMINATE';
    });
  }
  const get = (
    name: string,
    origin: string,
    ingress: boolean,
    timeout: number,
  ) =>
    probe(name, timeout, 'HEALTH_UNAVAILABLE', async (signal) =>
      health(
        await deps.http(`${origin}/healthz`, {
          method: 'GET',
          redirect: 'error',
          signal,
        }),
        ingress,
      ),
    );
  await get('gateway.health', `http://127.0.0.1:${config.port}`, false, 3000);
  await get(
    'ingress.health',
    `http://127.0.0.1:${config.ingressPort}`,
    true,
    3000,
  );
  if (args.scope !== 'public') return;
  await get('public.health', config.origin, true, 5000);
  if (!args.compare) {
    checks.push({
      name: 'actions.variable',
      status: 'SKIPPED',
      reason: 'NOT_APPLICABLE',
      durationMs: 0,
    });
    return;
  }
  await probe(
    'actions.variable',
    10_000,
    'VARIABLE_UNAVAILABLE',
    async (signal) => {
      const value = await deps.variable(
        codexSmokeRepository,
        config.variable,
        signal,
      );
      if (value.kind === 'missing') return 'VARIABLE_MISSING';
      if (value.kind !== 'value') return 'VARIABLE_UNAVAILABLE';
      return codexGatewayOrigin(value.value) === config.origin
        ? 'OK'
        : 'VARIABLE_MISMATCH';
    },
  );
}

export async function runActionsDoctor(
  argv: readonly string[],
  deps: DoctorDependencies,
  shell: NodeJS.ProcessEnv = {},
) {
  const args = options(argv);
  if (!args) return unavailable('INVALID_ARGUMENTS');
  // Keep missing application builds inside the CLI's redacted error boundary.
  const { inspectConfiguration, roleEnvironment } = await import(
    './actions-doctor-config'
  );
  const report: Report = {
    profile: args.profile,
    scope: args.scope,
    workerConsumption: 'UNVERIFIED',
    pilotAdmission: args.profile === 'feishu' ? 'UNVERIFIED' : 'N/A',
    checks: [],
  };
  const { checks } = report;
  const files: Record<Role, NodeJS.ProcessEnv> = {
    gateway: {},
    worker: {},
    smoke: {},
  };
  const roles: Role[] =
    args.profile === 'smoke'
      ? ['gateway', 'worker', 'smoke']
      : ['gateway', 'worker'];
  for (const role of roles) {
    const start = deps.now();
    let read = false;
    try {
      files[role] = roleEnvironment(
        await deps.readFile(args.paths[role]),
        shell,
      );
      read = true;
    } catch {
      // No path, exception text, environment values or fallback files.
    }
    checks.push({
      name: `${role}.file`,
      status: read ? 'PASS' : 'BLOCKED',
      reason: read ? 'OK' : 'CONFIG_UNREADABLE',
      durationMs: Math.max(0, Math.round(deps.now() - start)),
    });
  }
  if (result(report).exitCode !== 0) return result(report);
  let start = deps.now();
  const config = inspectConfiguration(
    args.profile,
    files,
    (name, ok, failure) => {
      const end = deps.now();
      checks.push({
        name,
        status: ok === undefined ? 'SKIPPED' : ok ? 'PASS' : 'FAIL',
        reason: ok === undefined ? 'NOT_APPLICABLE' : ok ? 'OK' : failure,
        durationMs: Math.max(0, Math.round(end - start)),
      });
      start = end;
    },
  );
  if (result(report).exitCode !== 0) return result(report);
  if (!config) return unavailable('DOCTOR_UNAVAILABLE');
  if (args.profile === 'feishu')
    report.pilotAdmission = config.memberId ? 'enabled' : 'disabled';
  if (args.scope !== 'config')
    await probeConnections(config, args, deps, checks);
  return result(report);
}

if (import.meta.main) {
  let output: ReturnType<typeof result>;
  try {
    const { localDependencies } = await import('./actions-doctor-io');
    output = await runActionsDoctor(
      process.argv.slice(2),
      localDependencies,
      process.env,
    );
  } catch {
    output = unavailable('DOCTOR_UNAVAILABLE');
  }
  console.log(JSON.stringify(output.report));
  process.exitCode = output.exitCode;
}

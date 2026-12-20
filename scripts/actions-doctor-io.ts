import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { promisify } from 'node:util';
import { RedisClient, SQL } from 'bun';
import { codexSmokeRepositoryId } from '../packages/contracts/src/index';
import type {
  DatabaseProbe,
  DatabaseResult,
  DoctorDependencies,
} from './actions-doctor';

const requiredColumns: Record<string, string[]> = {
  WorkspaceRepository: ['workspaceId', 'providerRepositoryId', 'enabled'],
  Invocation: [
    'id',
    'workspaceId',
    'actorId',
    'repositoryId',
    'source',
    'sourceEventId',
    'conversationKey',
    'instruction',
  ],
  Job: [
    'id',
    'invocationId',
    'conversationKey',
    'idempotencyKey',
    'status',
    'capabilityId',
    'capabilityPolicy',
    'capabilityPolicyHash',
    'currentAttemptNumber',
  ],
  JobAttempt: ['id', 'jobId', 'number', 'status', 'finishedAt'],
  Execution: [
    'id',
    'attemptId',
    'status',
    'capabilityId',
    'capabilityPolicy',
    'capabilityPolicyHash',
    'externalRunId',
    'externalRunAttempt',
    'bootstrapCapabilityHash',
    'bootstrapExpiresAt',
    'bootstrapUsedAt',
    'answerText',
    'reason',
    'failureCategory',
    'retryable',
    'finishedAt',
  ],
  ExecutionCallbackClaim: ['executionId', 'expiresAt', 'usedAt'],
  ExecutionCancellationRequest: ['executionId', 'status'],
  OutboxEvent: ['jobId', 'kind', 'queueSequence', 'publishedAt', 'availableAt'],
};
const feishuColumns = {
  WorkspaceMember: ['workspaceId', 'id', 'active', 'larkOpenId'],
  LarkMessage: [
    'invocationId',
    'appId',
    'tenantKey',
    'chatId',
    'chatType',
    'senderOpenId',
    'messageId',
    'kind',
    'acknowledgement',
    'codexCardStage',
    'codexCardDelivery',
    'codexCardMessageId',
    'finalReply',
    'finalReplyMessageId',
  ],
};

async function inspectDatabase(
  input: DatabaseProbe,
  signal: AbortSignal,
): Promise<DatabaseResult> {
  const client = new SQL(input.url, {
    max: 1,
    connectionTimeout: 3,
    idleTimeout: 3,
  });
  const close = () => client.close({ timeout: 0 });
  const abort = () => void close().catch(() => undefined);
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    return await client.begin(
      'READ ONLY',
      async (sql): Promise<DatabaseResult> => {
        const expected =
          input.profile === 'feishu'
            ? { ...requiredColumns, ...feishuColumns }
            : requiredColumns;
        // Read column names only. The list is derived solely from the selected
        // profile's fixed schema, without touching any message or result rows.
        const columns = await sql<
          { table_name: string; column_name: string }[]
        >`
          SELECT table_name, column_name FROM information_schema.columns
          WHERE table_catalog = ${input.database} AND table_schema = ${input.schema}
            AND table_name IN ${sql(Object.keys(expected))}
        `;
        const found = new Set(
          columns.map((column) => `${column.table_name}.${column.column_name}`),
        );
        if (
          Object.entries(expected).some(([table, names]) =>
            names.some((name) => !found.has(`${table}.${name}`)),
          )
        )
          return 'SCHEMA_MISSING';

        const [repository] = await sql<{ enabled: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM ${sql(input.schema)}."WorkspaceRepository"
          WHERE "workspaceId" = ${input.workspaceId}
            AND "providerRepositoryId" = ${codexSmokeRepositoryId} AND "enabled" = TRUE
        ) AS enabled
      `;
        if (repository?.enabled !== true) return 'REPOSITORY_DISABLED';
        if (input.profile === 'feishu' && input.memberId) {
          const [member] = await sql<{ active: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM ${sql(input.schema)}."WorkspaceMember"
            WHERE "workspaceId" = ${input.workspaceId} AND id = ${input.memberId}
              AND active = TRUE AND NULLIF(btrim("larkOpenId"), '') IS NOT NULL
          ) AS active
        `;
          if (member?.active !== true) return 'MEMBER_UNAVAILABLE';
        }
        return 'OK';
      },
    );
  } catch (error) {
    const code = (error as { errno?: string })?.errno;
    return code === '42501' || code === '28P01' || code === '28000'
      ? 'READ_DENIED'
      : 'DATABASE_UNAVAILABLE';
  } finally {
    signal.removeEventListener('abort', abort);
    if (!signal.aborted) await close();
  }
}

// Native requests never follow redirects, inherit cookies or consult proxy variables.
const getHealth: DoctorDependencies['http'] = (url, { signal, method }) =>
  new Promise<Response>((resolve, reject) => {
    const request = url.startsWith('https://') ? https : http;
    const options = {
      method,
      agent: false as const,
      signal,
      rejectUnauthorized: true,
    };
    const operation = request(url, options, (message) => {
      message.on('error', reject);
      if (message.statusCode !== 200) {
        message.destroy();
        reject(new Error());
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      message.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024) {
          message.destroy();
          reject(new Error());
        } else chunks.push(chunk);
      });
      message.on('end', () => {
        const headers = new Headers();
        for (const key of ['content-type', 'x-deepauto-ingress']) {
          const value = message.headers[key];
          if (typeof value === 'string') headers.set(key, value);
        }
        resolve(new Response(Buffer.concat(chunks), { headers }));
      });
    });
    operation.on('error', reject);
    operation.end();
  });

const runFile = promisify(execFile);
export const localDependencies: DoctorDependencies = {
  now: () => performance.now(),
  async readFile(path) {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 256 * 1024) throw new Error();
      return await file.readFile('utf8');
    } finally {
      await file.close();
    }
  },
  database: inspectDatabase,
  async redis(url, signal) {
    const client = new RedisClient(url, {
      autoReconnect: false,
      maxRetries: 0,
      enableOfflineQueue: false,
      connectionTimeout: 3000,
    });
    const close = () => client.close();
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      await client.connect();
      return (await client.ping()) === 'PONG';
    } finally {
      signal.removeEventListener('abort', close);
      if (!signal.aborted) close();
    }
  },
  http: getHealth,
  async variable(repository, name, signal) {
    try {
      const { stdout } = await runFile(
        'gh',
        ['variable', 'get', name, '--repo', repository],
        {
          timeout: 10_000,
          signal,
          maxBuffer: 8192,
          encoding: 'utf8',
          killSignal: 'SIGKILL',
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
            GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
            GH_TOKEN: process.env.GH_TOKEN,
            GITHUB_TOKEN: process.env.GITHUB_TOKEN,
            GH_HOST: 'github.com',
            GH_PROMPT_DISABLED: '1',
            GH_NO_UPDATE_NOTIFIER: '1',
            GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
            NO_COLOR: '1',
          },
        },
      );
      return { kind: 'value', value: stdout.replace(/\r?\n$/, '') };
    } catch (error) {
      // An ambiguous repository 404 can be a permission failure.
      const stderr = (error as { stderr?: unknown })?.stderr;
      if (
        typeof stderr === 'string' &&
        /\bvariable (?:\S+ )?(?:not found|does not exist)\b/i.test(stderr)
      )
        return { kind: 'missing' };
      return { kind: 'unavailable' };
    }
  },
};

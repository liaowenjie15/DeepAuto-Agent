import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { larkOfficeCliVersion } from '@deepauto/contracts';
import { z } from 'zod';

const outputLimit = 64 * 1024;
const pagination = z.object({
  complete: z.boolean(),
  next_token: z.string().optional(),
});
const success = z.object({
  ok: z.literal(true),
  identity: z.enum(['bot', 'user']),
  data: z.unknown(),
  meta: z.object({ pagination: pagination.optional() }).optional(),
});
const failure = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.number().int().optional(),
    subtype: z.string().optional(),
  }),
});

export type OfficeCliResult =
  | { status: 'ok'; data: unknown; pagination?: z.infer<typeof pagination> }
  | { status: 'unknown'; identityMismatch?: true }
  | { status: 'denied' | 'timeout' | 'oversize' | 'aborted' };

export type OfficeCliIdentity = 'bot' | { userAccessToken: string };

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createLarkOfficeCli(
  configuration: {
    executable: string;
    appId: string;
  } & (
    | { configDir: string; profile: string }
    | { configDir?: never; profile?: never }
  ),
) {
  if (
    !isAbsolute(configuration.executable) ||
    (configuration.configDir !== undefined &&
      !isAbsolute(configuration.configDir))
  )
    throw new Error('Lark office CLI must use absolute paths');

  function run(
    args: string[],
    configDir: string,
    userAccessToken?: string,
    signal?: AbortSignal,
  ) {
    return new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
      stopped?: 'timeout' | 'oversize' | 'aborted' | 'unknown';
    }>((resolve) => {
      signal?.throwIfAborted();
      const child = spawn(configuration.executable, args, {
        cwd: configDir,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
          HOME: configDir,
          LANG: 'C.UTF-8',
          TZ: 'Asia/Shanghai',
          LARKSUITE_CLI_CONFIG_DIR: configDir,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
          ...(userAccessToken
            ? {
                LARKSUITE_CLI_USER_ACCESS_TOKEN: userAccessToken,
                LARKSUITE_CLI_APP_ID: configuration.appId,
                LARKSUITE_CLI_STRICT_MODE: 'user',
                LARKSUITE_CLI_BRAND: 'feishu',
              }
            : {}),
        },
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let bytes = 0;
      let stopped = false;
      const abort = () => stop('aborted');
      const stop = (reason: 'timeout' | 'oversize' | 'aborted' | 'unknown') => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ code: null, stdout: '', stderr: '', stopped: reason });
      };
      const timer = setTimeout(() => stop('timeout'), signal ? 30_000 : 10_000);
      signal?.addEventListener('abort', abort, { once: true });
      const collect = (target: Buffer[], chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > outputLimit) stop('oversize');
        else if (!stopped) target.push(chunk);
      };
      child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk));
      child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk));
      child.once('error', () => stop('unknown'));
      child.once('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (!stopped)
          resolve({
            code,
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8'),
          });
      });
    });
  }

  async function runUserCommand(
    args: string[],
    userAccessToken?: string,
    signal?: AbortSignal,
  ) {
    const dir = await mkdtemp(join(tmpdir(), 'deepauto-office-user-'));
    try {
      return await run(args, dir, userAccessToken, signal);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }

  const profileArg = '--profile=' + configuration.profile;

  return {
    async verified(requireBot: boolean, signal?: AbortSignal) {
      const version = await runUserCommand(['--version'], undefined, signal);
      const installed = version.stdout
        .trim()
        .replace(/^lark-cli(?: version)?\s+/i, '')
        .replace(/^v/, '');
      if (version.code !== 0 || installed !== larkOfficeCliVersion)
        return false;
      if (!requireBot) return true;
      if (!configuration.configDir) return false;
      const profile = await run(
        [profileArg, 'config', 'show'],
        configuration.configDir,
      );
      const parsed = z
        .object({
          appId: z.literal(configuration.appId),
          brand: z.literal('feishu'),
          profileSource: z.literal('flag'),
          users: z.literal('(no logged-in users)'),
        })
        .safeParse(parseJson(profile.stdout));
      return profile.code === 0 && parsed.success;
    },

    // 调用方只传服务端校验并重建的参数，身份由当前执行决定。
    async execute(
      args: readonly string[],
      identity: OfficeCliIdentity,
      signal?: AbortSignal,
    ): Promise<OfficeCliResult> {
      const bot = identity === 'bot';
      if (!bot && !identity.userAccessToken) return { status: 'denied' };
      const command = [
        ...(bot ? [profileArg] : []),
        ...args,
        '--as',
        bot ? 'bot' : 'user',
        '--format=json',
      ];
      let result: Awaited<ReturnType<typeof run>>;
      if (bot) {
        if (!configuration.configDir) return { status: 'denied' };
        result = await run(command, configuration.configDir);
      } else {
        result = await runUserCommand(
          command,
          identity.userAccessToken,
          signal,
        );
        if (signal && result.stopped) return { status: result.stopped };
      }
      const parsed = success.safeParse(parseJson(result.stdout));
      if (signal && !bot && parsed.success && parsed.data.identity !== 'user')
        return { status: 'unknown', identityMismatch: true };
      if (
        result.code === 0 &&
        parsed.success &&
        parsed.data.identity === (bot ? 'bot' : 'user')
      )
        return {
          status: 'ok',
          data: parsed.data.data,
          ...(parsed.data.meta?.pagination && {
            pagination: parsed.data.meta.pagination,
          }),
        };
      const error = failure.safeParse(
        parseJson(result.stderr) ?? parseJson(result.stdout),
      );
      if (
        result.code !== null &&
        error.success &&
        (error.data.error.subtype === 'missing_scope' ||
          [99991672, 99991679, 91403, 1061004].includes(
            error.data.error.code ?? 0,
          ))
      )
        return { status: 'denied' };
      return { status: 'unknown' };
    },
  };
}

export type LarkOfficeCli = ReturnType<typeof createLarkOfficeCli>;

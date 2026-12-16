import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { larkOfficeCliVersion } from '@deepauto/contracts';
import { z } from 'zod';

const outputLimit = 64 * 1024;
const success = z.object({
  ok: z.literal(true),
  identity: z.enum(['bot', 'user']),
  data: z.unknown(),
});
const failure = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.number().int().optional(),
    subtype: z.string().optional(),
  }),
});

export type OfficeCliResult =
  | { status: 'ok'; data: unknown }
  | { status: 'denied' | 'unknown' };

export type OfficeCliIdentity = 'bot' | { userAccessToken: string };

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createLarkOfficeCli(configuration: {
  executable: string;
  configDir: string;
  profile: string;
  appId: string;
}) {
  if (
    !isAbsolute(configuration.executable) ||
    !isAbsolute(configuration.configDir)
  )
    throw new Error('Lark office CLI must use absolute paths');

  function run(
    args: string[],
    configDir = configuration.configDir,
    userAccessToken?: string,
  ) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        const child = spawn(configuration.executable, args, {
          cwd: configDir,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
            HOME: configDir,
            LANG: 'C.UTF-8',
            LARKSUITE_CLI_CONFIG_DIR: configDir,
            LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
            LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
            ...(userAccessToken
              ? {
                  LARKSUITE_CLI_USER_ACCESS_TOKEN: userAccessToken,
                  LARKSUITE_CLI_APP_ID: configuration.appId,
                }
              : {}),
          },
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let bytes = 0;
        let stopped = false;
        const stop = () => {
          if (stopped) return;
          stopped = true;
          clearTimeout(timer);
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
          child.stdout.destroy();
          child.stderr.destroy();
          resolve({ code: null, stdout: '', stderr: '' });
        };
        const timer = setTimeout(stop, 10_000);
        const collect = (target: Buffer[], chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > outputLimit) stop();
          else if (!stopped) target.push(chunk);
        };
        child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk));
        child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk));
        child.once('error', stop);
        child.once('close', (code) => {
          clearTimeout(timer);
          if (!stopped)
            resolve({
              code,
              stdout: Buffer.concat(stdout).toString('utf8'),
              stderr: Buffer.concat(stderr).toString('utf8'),
            });
        });
      },
    );
  }

  async function runUserCommand(args: string[], userAccessToken: string) {
    const dir = await mkdtemp(join(tmpdir(), 'deepauto-office-user-'));
    try {
      return await run(args, dir, userAccessToken);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  }

  const profileArg = '--profile=' + configuration.profile;

  return {
    async verified(requireBot: boolean) {
      const version = await run(['--version']);
      const installed = version.stdout
        .trim()
        .replace(/^lark-cli(?: version)?\s+/i, '')
        .replace(/^v/, '');
      if (version.code !== 0 || installed !== larkOfficeCliVersion)
        return false;
      if (!requireBot) return true;
      const profile = await run([profileArg, 'config', 'show']);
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

    // Only server-built argument arrays reach this method. No command output
    // or external token is forwarded to the runner.
    async execute(
      args: readonly string[],
      identity: OfficeCliIdentity,
    ): Promise<OfficeCliResult> {
      const bot = identity === 'bot';
      const command = [
        ...(bot ? [profileArg] : []),
        ...args,
        '--as',
        bot ? 'bot' : 'user',
        '--format=json',
      ];
      const result = bot
        ? await run(command)
        : await runUserCommand(command, identity.userAccessToken);
      const parsed = success.safeParse(parseJson(result.stdout));
      if (
        result.code === 0 &&
        parsed.success &&
        parsed.data.identity === (bot ? 'bot' : 'user')
      )
        return { status: 'ok', data: parsed.data.data };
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

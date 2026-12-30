import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codexConfig,
  createGatewayPost,
  gatewayOrigin,
  readDispatch,
  runCodex,
  serveOfficeMcp,
  sessionToken,
  textResult,
} from './feishu-codex-runtime.mjs';

const larkVersion = '1.0.98';
const larkArchiveHash =
  '4a12dcb7a0aab25986d8bcd046cb45b08278531a9aac3a12b53cf3d94738fe80';
const skillCount = 27;
const audience = 'deepauto-codex-feishu-office-v1';
const launchFile = fileURLToPath(import.meta.url);
const skillName = /^lark-[a-z][a-z-]+$/;
const commands = [
  ['api'],
  ['docs', '+create'],
  ['base', '+field-create'],
  ['drive', 'permission.members', 'transfer_owner'],
];

const post = createGatewayPost(audience);

function runQuiet(executable, args, cwd, env, timeout = 60_000) {
  const result = spawnSync(executable, args, {
    cwd,
    env,
    stdio: 'ignore',
    timeout,
    killSignal: 'SIGKILL',
  });
  if (result.status !== 0) throw new Error();
}

async function install(state, env) {
  const installDir = join(state, 'install');
  await mkdir(installDir, { mode: 0o700 });
  runQuiet(
    'npm',
    [
      'install',
      '--global',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--prefix',
      installDir,
      '@openai/codex@0.163.0',
    ],
    state,
    env,
  );
  const asset = `lark-cli-${larkVersion}-linux-amd64.tar.gz`;
  const archive = join(installDir, asset);
  runQuiet(
    'curl',
    [
      '--fail',
      '--silent',
      '--location',
      '--max-redirs',
      '3',
      '--proto',
      '=https',
      '--max-time',
      '45',
      '--output',
      archive,
      `https://github.com/larksuite/cli/releases/download/v${larkVersion}/${asset}`,
    ],
    state,
    env,
  );
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== larkArchiveHash) throw new Error();
  runQuiet('tar', ['-xzf', archive, '-C', installDir, 'lark-cli'], state, env);
  await chmod(join(installDir, 'lark-cli'), 0o700);
  return {
    codex: join(installDir, 'bin', 'codex'),
    lark: join(installDir, 'lark-cli'),
  };
}

async function inventory(root, folder = root, files = new Map()) {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await inventory(root, path, files);
    else if (entry.isFile()) files.set(relative(root, path), path);
    else throw new Error();
  }
  return files;
}

async function assembleSkills(source, target) {
  const entries = (await readdir(source, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && skillName.test(entry.name),
  );
  if (entries.length !== skillCount) throw new Error();
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const root = join(source, entry.name);
    const files = await inventory(root);
    if (!files.has('SKILL.md')) throw new Error();
    await cp(root, join(target, entry.name), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  }
  const files = await inventory(target);
  for (const [key, file] of files) {
    if (!key.endsWith('.md')) continue;
    const md = (await readFile(file, 'utf8'))
      .replace(
        /^([ \t]*)(?:```|~~~)[^\n]*\n[\s\S]*?^\1(?:```|~~~)[^\n]*$/gm,
        '',
      )
      .replace(/`+[^`\n]+`+/g, '');
    for (const [, link] of md.matchAll(
      /\]\(<?([^<>\s)]+)>?(?:\s+"[^"]*")?\)/g,
    )) {
      const targetPath = link.split('#', 1)[0];
      if (
        !targetPath ||
        /^[a-z][a-z\d+.-]*:/i.test(targetPath) ||
        targetPath.startsWith('//')
      )
        continue;
      if (!targetPath.includes('/') && !/\.[a-z\d]+$/i.test(targetPath))
        continue;
      const resolved = resolve(dirname(file), decodeURIComponent(targetPath));
      const local = relative(target, resolved);
      if (
        local === '..' ||
        local.startsWith('../') ||
        isAbsolute(local) ||
        !(
          files.has(local) ||
          (await stat(resolved).catch(() => null))?.isDirectory()
        )
      )
        throw new Error();
    }
  }
}

const tools = [
  {
    name: 'read_skill',
    description:
      'Read a vendored Feishu skill file by relative path such as lark-doc/SKILL.md. Resolve its references relative to that file. If the result has nextOffset, read the next page with offset.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'cli_help',
    description:
      'Inspect the installed lark-cli help for a pilot command. Pass command words only, e.g. ["api"] or ["docs","+create"].',
    inputSchema: {
      type: 'object',
      properties: { command: { type: 'array', items: { type: 'string' } } },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'lark_cli',
    description:
      'Submit one approved lark-cli command with its argument array. Omit the executable and global --profile, --as, and --format flags. The Gateway fixes the identity and checks the target and flags.',
    inputSchema: {
      type: 'object',
      properties: { args: { type: 'array', items: { type: 'string' } } },
      required: ['args'],
      additionalProperties: false,
    },
  },
];

async function mcp() {
  const {
    DEEPAUTO_OFFICE_SKILLS: root,
    DEEPAUTO_OFFICE_LARK_CLI: lark,
    DEEPAUTO_CODEX_PROXY_TOKEN: token,
  } = process.env;
  const gateway = gatewayOrigin();
  if (!root || !lark || !sessionToken.test(token ?? '')) throw new Error();
  const files = await inventory(root);
  await serveOfficeMcp(tools, async (name, args) => {
    if (name === 'read_skill') {
      const file = files.get(args?.path);
      const offset = args?.offset ?? 0;
      if (
        !file ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        (await stat(file)).size > 512 * 1024
      )
        throw new Error();
      const content = new TextDecoder('utf-8', { fatal: true }).decode(
        await readFile(file),
      );
      if (content.includes('\0') || offset > content.length) throw new Error();
      const next = offset + 16_000;
      return textResult(
        JSON.stringify({
          content: content.slice(offset, next),
          ...(next < content.length ? { nextOffset: next } : {}),
        }),
      );
    } else if (name === 'cli_help') {
      if (!Array.isArray(args?.command)) throw new Error();
      const command = commands.find(
        (item) =>
          item.length === args.command.length &&
          item.every((value, index) => args.command[index] === value),
      );
      if (!command) throw new Error();
      const help = spawnSync(lark, [...command, '--help'], {
        cwd: process.cwd(),
        env: {
          PATH: '/usr/bin:/bin',
          HOME: process.env.HOME,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 64 * 1024,
        timeout: 5_000,
        killSignal: 'SIGKILL',
      });
      if (help.status !== 0 || !help.stdout) throw new Error();
      return textResult(help.stdout);
    } else if (name === 'lark_cli') {
      if (
        !Array.isArray(args?.args) ||
        args.args.length < 2 ||
        args.args.length > 10 ||
        args.args.some(
          (arg) => typeof arg !== 'string' || !arg || arg.length > 1_024,
        )
      )
        throw new Error();
      const response = await fetch(
        new URL('/codex/proxy/v1/lark-office/tool', gateway),
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(215_000),
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ args: args.args }),
        },
      );
      if (!response.ok) throw new Error();
      const payload = await response.json();
      const sharedDocument =
        payload.kind === 'shared_document' && payload.ok === true;
      const maximumBytes = sharedDocument ? 25 * 1024 : 4_000;
      if (
        typeof payload.text !== 'string' ||
        Buffer.byteLength(payload.text) > maximumBytes
      )
        throw new Error();
      return textResult(payload.text, payload.ok !== true);
    } else throw new Error();
  });
}

async function main() {
  let state;
  let phase = 'configuration';
  try {
    const gateway = gatewayOrigin();
    const { executionId, capability } = await readDispatch();

    phase = 'bootstrap';
    const bootstrap = await post(gateway, executionId, 'bootstrap', {
      capability,
    });
    if (
      bootstrap.executionId !== executionId ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(bootstrap.attemptId ?? '') ||
      typeof bootstrap.expectsAnswer !== 'boolean'
    )
      throw new Error();

    let result;
    try {
      phase = 'INSTALL_CLI';
      state = await mkdtemp(
        join(process.env.RUNNER_TEMP, 'deepauto-feishu-office-'),
      );
      const [work, home, codexHome] = ['work', 'home', 'codex-home'].map(
        (name) => join(state, name),
      );
      await Promise.all(
        [work, home, codexHome].map((folder) => mkdir(folder, { mode: 0o700 })),
      );
      const env = { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' };
      const skills = join(state, '.agents', 'skills');
      await assembleSkills(
        resolve(dirname(launchFile), '../../.agents/skills'),
        skills,
      );
      const { codex, lark } = await install(state, env);

      phase = 'MODEL_SESSION';
      const session = await post(gateway, executionId, 'codex/session');
      const proxyUrl = new URL('/codex/proxy/v1', gateway).href;
      if (
        session.baseUrl !== proxyUrl ||
        typeof session.model !== 'string' ||
        !session.model ||
        !sessionToken.test(session.accessToken ?? '')
      )
        throw new Error();
      await writeFile(
        join(codexHome, 'config.toml'),
        [
          ...codexConfig(session.model, proxyUrl),
          `command = ${JSON.stringify(process.execPath)}`,
          `args = ${JSON.stringify([launchFile, '--mcp'])}`,
          'required = true',
          'enabled_tools = ["read_skill", "cli_help", "lark_cli"]',
          'default_tools_approval_mode = "approve"',
          'tool_timeout_sec = 220',
          'env_vars = ["DEEPAUTO_CODEX_PROXY_TOKEN", "DEEPAUTO_CODEX_FEISHU_GATEWAY_URL", "DEEPAUTO_OFFICE_SKILLS", "DEEPAUTO_OFFICE_LARK_CLI"]',
          '',
          '[mcp_servers.office.tools.lark_cli]',
          'output_token_limit = 32768',
          '',
        ].join('\n'),
        { mode: 0o600 },
      );

      phase = 'EXECUTE_CLI';
      const exit = await runCodex(
        codex,
        work,
        {
          ...env,
          CODEX_HOME: codexHome,
          DEEPAUTO_CODEX_PROXY_TOKEN: session.accessToken,
          DEEPAUTO_CODEX_FEISHU_GATEWAY_URL: gateway.href,
          DEEPAUTO_OFFICE_SKILLS: skills,
          DEEPAUTO_OFFICE_LARK_CLI: lark,
        },
        'Run the authorized Feishu office request using the installed Skills.',
        bootstrap.expectsAnswer,
      );
      result = exit.timedOut
        ? { status: 'TIMED_OUT' }
        : exit.code !== 0
          ? { status: 'FAILED', failureStage: phase }
          : bootstrap.expectsAnswer
            ? exit.answerText
              ? { status: 'COMPLETED', answerText: exit.answerText }
              : { status: 'FAILED', failureStage: 'VALIDATE_ANSWER' }
            : { status: 'COMPLETED' };
    } catch {
      result = { status: 'FAILED', failureStage: phase };
    }

    phase = 'callback';
    const callback = await post(gateway, executionId, 'callback', {
      attemptId: bootstrap.attemptId,
      result,
    });
    if (callback.status !== 'accepted') throw new Error();
    if (callback.executionStatus !== 'COMPLETED') process.exitCode = 1;
  } catch {
    console.error(`Feishu office runner failed during ${phase}`);
    process.exitCode = 1;
  } finally {
    if (state)
      await rm(state, { recursive: true, force: true }).catch(() => {
        process.exitCode = 1;
      });
  }
}

if (process.argv[2] === '--mcp') {
  await mcp().catch(() => {
    process.exitCode = 1;
  });
} else {
  await main();
}

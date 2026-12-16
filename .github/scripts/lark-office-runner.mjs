import { spawn, spawnSync } from 'node:child_process';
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
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const larkVersion = '1.0.98';
const larkArchiveHash =
  '4a12dcb7a0aab25986d8bcd046cb45b08278531a9aac3a12b53cf3d94738fe80';
const skillCount = 27;
const audience = 'deepauto-codex-feishu-office-v1';
const launchFile = fileURLToPath(import.meta.url);
const skillName = /^lark-[a-z][a-z-]+$/;
const sessionToken = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const commands = [
  ['api'],
  ['docs', '+create'],
  ['base', '+field-create'],
  ['drive', 'permission.members', 'transfer_owner'],
];

function gatewayOrigin() {
  const gateway = new URL(process.env.DEEPAUTO_CODEX_FEISHU_GATEWAY_URL);
  if (gateway.protocol !== 'https:' || gateway.href !== gateway.origin + '/')
    throw new Error();
  return gateway;
}

async function post(gateway, executionId, endpoint, payload) {
  const oidcUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  oidcUrl.searchParams.set('audience', audience);
  const oidc = await fetch(oidcUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
    },
  });
  if (!oidc.ok) throw new Error();
  const { value } = await oidc.json();
  if (typeof value !== 'string' || !sessionToken.test(value)) throw new Error();
  const response = await fetch(
    new URL(`/github/actions/executions/${executionId}/${endpoint}`, gateway),
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        authorization: `Bearer ${value}`,
        'content-type': 'application/json',
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    },
  );
  if (!response.ok) throw new Error();
  return response.json();
}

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

const textResult = (text, error = false) => ({
  content: [{ type: 'text', text }],
  ...(error ? { isError: true } : {}),
});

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
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (Buffer.byteLength(line) > 64 * 1024) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      continue;
    }
    if (!request || request.jsonrpc !== '2.0' || request.id === undefined)
      continue;
    let result;
    try {
      if (request.method === 'initialize') {
        const supported = [
          '2024-11-05',
          '2025-03-26',
          '2025-06-18',
          '2025-11-25',
        ];
        const requested = request.params?.protocolVersion;
        result = {
          protocolVersion: supported.includes(requested)
            ? requested
            : '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'deepauto-feishu-office', version: '1.0.0' },
        };
      } else if (request.method === 'ping') result = {};
      else if (request.method === 'tools/list') result = { tools };
      else if (request.method === 'tools/call') {
        const { name, arguments: args } = request.params;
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
          if (content.includes('\0') || offset > content.length)
            throw new Error();
          const next = offset + 16_000;
          result = textResult(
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
          result = textResult(help.stdout);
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
          result = textResult(payload.text, payload.ok !== true);
        } else throw new Error();
      } else {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: 'Unsupported method' },
          }) + '\n',
        );
        continue;
      }
    } catch {
      result = textResult('Office tool unavailable for this request.', true);
    }
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n',
    );
  }
}

async function readCodexFinal(output) {
  const lines = createInterface({ input: output, crlfDelay: Infinity });
  let answerText;
  let completed = false;
  let bytes = 0;
  for await (const line of lines) {
    bytes += Buffer.byteLength(line);
    if (bytes > 2 * 1024 * 1024) return undefined;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type === 'turn.completed') completed = true;
    if (
      event?.type !== 'item.completed' ||
      event.item?.type !== 'agent_message'
    )
      continue;
    const text =
      typeof event.item.text === 'string' ? event.item.text.trim() : '';
    answerText = text && text.length <= 3_500 ? text : undefined;
  }
  return completed ? answerText : undefined;
}

async function runCodex(codex, work, env, prompt, expectsAnswer) {
  const child = spawn(
    codex,
    [
      'exec',
      '--ephemeral',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '--json',
      '-',
    ],
    { cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, 7 * 60_000);
  const exit = new Promise((resolveExit) => {
    child.once('error', () => resolveExit(null));
    child.once('close', resolveExit);
  });

  // Consume JSON events in memory. Never forward Codex stdout to Actions.
  let answer;
  if (expectsAnswer) {
    answer = readCodexFinal(child.stdout)
      .catch(() => undefined)
      .finally(() => child.stdout.resume());
  } else {
    child.stdout.resume();
  }
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  try {
    const [code, answerText] = await Promise.all([exit, answer]);
    return { code, timedOut, answerText };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  let state;
  let phase = 'configuration';
  try {
    const gateway = gatewayOrigin();
    const executionId = process.env.EXECUTION_ID;
    const event = JSON.parse(
      await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'),
    );
    const capability = event.inputs?.bootstrap_capability;
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(executionId ?? '') ||
      !/^[A-Za-z0-9_-]{43}$/.test(capability ?? '')
    )
      throw new Error();
    console.log(`::add-mask::${capability}`);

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
          'model_provider = "deepauto"',
          `model = ${JSON.stringify(session.model)}`,
          'approval_policy = "never"',
          'web_search = "disabled"',
          'project_doc_max_bytes = 0',
          '[features]',
          'shell_tool = false',
          'unified_exec = false',
          'apply_patch_freeform = false',
          'hooks = false',
          'codex_hooks = false',
          'plugins = false',
          'apps = false',
          'multi_agent = false',
          'request_permissions = false',
          'request_permissions_tool = false',
          '[model_providers.deepauto]',
          'name = "DeepAuto office execution proxy"',
          'wire_api = "responses"',
          'requires_openai_auth = false',
          'supports_websockets = false',
          'request_max_retries = 0',
          'stream_max_retries = 0',
          `base_url = ${JSON.stringify(proxyUrl)}`,
          'env_key = "DEEPAUTO_CODEX_PROXY_TOKEN"',
          '[shell_environment_policy]',
          'inherit = "none"',
          'exclude = ["DEEPAUTO_CODEX_PROXY_TOKEN"]',
          '[mcp_servers.office]',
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

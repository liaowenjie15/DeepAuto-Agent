import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const [mode, state, enabled, command, ...args] = process.argv.slice(2);
const file = fileURLToPath(import.meta.url);
const socketPath = join(process.env.CODEX_HOME, 'supplement.sock');
const marker = /^DEEPAUTO_CODE_BATCH_[a-f0-9]{64}$/;
function fail() {
  throw new Error('Code task supplement protocol unavailable');
}

// Hook 不接触 OIDC、执行标识或消息原文，只把当前会话的检查点发给父进程。
async function hook() {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  if (
    event.hook_event_name !== (mode === 'post' ? 'PostToolUse' : 'Stop') ||
    !event.session_id ||
    !event.turn_id
  )
    fail();
  const socket = createConnection(socketPath);
  socket.write(JSON.stringify({ mode, session: event.session_id }) + '\n');
  let response = '';
  for await (const chunk of socket) response += chunk;
  if (response === 'idle') return {};
  if (!marker.test(response)) fail();
  return mode === 'post'
    ? {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: response,
        },
      }
    : { decision: 'block', reason: response };
}

// 只使用 app-server 读取固定版本 CLI 解析后的 Hook 元数据。执行仍由单个临时 exec 会话负责。
async function listHooks(env) {
  const child = spawn(command, ['app-server', '--stdio'], {
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdin.on('error', () => child.kill());
  const timer = setTimeout(() => child.kill(), 10000);
  const send = (data) => child.stdin.write(JSON.stringify(data) + '\n');
  try {
    send({
      method: 'initialize',
      id: 1,
      params: {
        clientInfo: { name: 'deepauto', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      },
    });
    for await (const line of createInterface({ input: child.stdout })) {
      const reply = JSON.parse(line);
      if (reply.error) fail();
      if (reply.id === 1) {
        send({ method: 'initialized', params: {} });
        send({
          method: 'hooks/list',
          id: 2,
          params: { cwds: [process.cwd()] },
        });
      } else if (reply.id === 2) {
        const { data } = reply.result;
        if (
          data.length !== 1 ||
          data[0].cwd !== process.cwd() ||
          data[0].errors.length ||
          data[0].warnings.length ||
          data[0].hooks.length !== 2
        )
          fail();
        return data[0].hooks;
      }
    }
    fail();
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
  }
}

async function configure(env) {
  const config = join(env.CODEX_HOME, 'config.toml');
  if (
    ![file, process.execPath].every((path) => /^\/[A-Za-z0-9_./-]+$/.test(path))
  )
    fail();
  const trusted = process.execPath + ' ' + file;
  // 不读取工作区（尤其是 PR head）的项目配置、Hook 和执行策略。
  appendFileSync(
    config,
    [
      '',
      '[projects.' + JSON.stringify(process.cwd()) + ']',
      'trust_level = "untrusted"',
      '[features]',
      'hooks = true',
      '[[hooks.PostToolUse]]',
      'matcher = "*"',
      '[[hooks.PostToolUse.hooks]]',
      'type = "command"',
      'command = ' + JSON.stringify(trusted + ' post'),
      'timeout = 60',
      '[[hooks.Stop]]',
      '[[hooks.Stop.hooks]]',
      'type = "command"',
      'command = ' + JSON.stringify(trusted + ' stop'),
      'timeout = 60',
      '',
    ].join('\n'),
  );
  const hashes = new Map();
  for (const verify of [false, true]) {
    const seen = new Set();
    for (const item of await listHooks(env)) {
      const post = item.eventName === 'postToolUse';
      if (
        (!post && item.eventName !== 'stop') ||
        seen.has(item.eventName) ||
        item.command !== trusted + (post ? ' post' : ' stop') ||
        item.source !== 'user' ||
        item.sourcePath !== config ||
        item.matcher !== (post ? '*' : null) ||
        item.pluginId !== null ||
        item.handlerType !== 'command' ||
        !item.enabled ||
        item.async ||
        item.isManaged ||
        item.timeoutSec !== 60 ||
        !/^sha256:[a-f0-9]{64}$/.test(item.currentHash)
      )
        fail();
      seen.add(item.eventName);
      if (verify) {
        if (
          hashes.get(item.key) !== item.currentHash ||
          item.trustStatus !== 'trusted'
        )
          fail();
      } else {
        if (item.trustStatus !== 'untrusted' || hashes.has(item.key)) fail();
        hashes.set(item.key, item.currentHash);
      }
    }
    if (!verify) {
      for (const [key, hash] of hashes) {
        appendFileSync(
          config,
          '\n[hooks.state.' +
            JSON.stringify(key) +
            ']\ntrusted_hash = ' +
            JSON.stringify(hash) +
            '\n',
        );
      }
    }
  }
}

async function checkpoint(action, batch, signal) {
  const {
    DEEPAUTO_GATEWAY_URL: base,
    EXECUTION_ID: executionId,
    ACTIONS_ID_TOKEN_REQUEST_URL: url,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: token,
  } = process.env;
  if (
    !base?.startsWith('https://') ||
    !executionId ||
    !url?.startsWith('https://') ||
    !token
  )
    fail();
  const request = new URL(url);
  request.searchParams.set('audience', 'deepauto-actions');
  const identity = await fetch(request, {
    headers: { Authorization: 'Bearer ' + token },
    redirect: 'error',
    signal,
  });
  if (!identity.ok) fail();
  const jwt = (await identity.json()).value;
  if (typeof jwt !== 'string' || !jwt) fail();
  const attemptId = readFileSync(join(state, 'attempt-id'), 'utf8');
  const endpoint =
    base.replace(/\/$/, '') +
    '/github/actions/executions/' +
    encodeURIComponent(executionId) +
    '/code-supplements';
  const result = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      Authorization: 'Bearer ' + jwt,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ attemptId, action, batch }),
  });
  if (!result.ok) fail();
  return result.json();
}

async function execute() {
  if (command !== 'codex' || !['true', 'false'].includes(enabled)) fail();
  const env = {
    PATH: process.env.PATH,
    LANG: process.env.LANG,
    HOME: join(state, 'model-home'),
    CODEX_HOME: process.env.CODEX_HOME,
    DEEPAUTO_CODEX_PROXY_TOKEN: readFileSync(
      join(state, 'proxy-token'),
      'utf8',
    ),
  };
  const active = enabled === 'true';
  let batch = 0;
  let lastPoll = 0;
  let closed = false;
  let failed = false;
  let session;
  let serial = Promise.resolve();
  async function handle(event) {
    if (
      failed ||
      closed ||
      !session ||
      event.session !== session ||
      !['post', 'stop'].includes(event.mode)
    )
      fail();
    const post = event.mode === 'post';
    if (post && Date.now() - lastPoll < 5000) return 'idle';
    lastPoll = Date.now();
    const signal = AbortSignal.timeout(45000);
    for (;;) {
      const result = await checkpoint(post ? 'poll' : 'stop', batch, signal);
      if (
        result.kind === 'pending' &&
        result.batch === batch + 1 &&
        marker.test(result.marker)
      ) {
        batch = result.batch;
        return result.marker;
      }
      if (result.batch !== batch) fail();
      // 只有服务端明确表示复核期间收到新消息，才再次读取。网络未知结果不得重试。
      if (result.kind === 'again') continue;
      if (!post && result.kind === 'closed') closed = true;
      else if (!post || result.kind !== 'idle') fail();
      return 'idle';
    }
  }
  const server = createServer((socket) => {
    socket.on('error', () => {
      failed = true;
    });
    socket.setTimeout(50000, () => {
      failed = true;
      socket.destroy();
    });
    createInterface({ input: socket }).once('line', (line) => {
      serial = serial
        .then(async () => {
          const response = await handle(JSON.parse(line));
          socket.end(response);
        })
        .catch(() => {
          failed = true;
          socket.destroy();
        });
    });
  });
  try {
    if (active) {
      await configure(env);
      server.listen(socketPath);
      await once(server, 'listening');
      chmodSync(socketPath, 0o600);
    }
    const child = spawn(command, args, {
      env,
      stdio: ['inherit', 'pipe', 'ignore'],
    });
    const exit = once(child, 'close');
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line);
      if (event.type === 'thread.started') {
        if (session || !event.thread_id) failed = true;
        session = event.thread_id;
      }
    }
    const [code] = await exit;
    await serial;
    if (code !== 0 || failed || (active && !closed)) fail();
    if (active)
      writeFileSync(join(state, 'code-batch'), String(batch), {
        flag: 'wx',
        mode: 0o600,
      });
  } finally {
    if (server.listening) server.close();
  }
}

try {
  if (mode === 'run') await execute();
  else if (mode === 'post' || mode === 'stop')
    process.stdout.write(JSON.stringify(await hook()));
  else fail();
} catch {
  // 不将 Hook 输入、上游错误或代理消息写入工作流日志。
  process.exitCode = 1;
}

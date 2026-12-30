import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createGatewayPost,
  gatewayOrigin,
  readDispatch,
} from './feishu-codex-runtime.mjs';
import { isReadCommand, readRequest } from './feishu-native-cli.mjs';
import { sendNativeReply } from './feishu-native-send.mjs';
import { assembleSkills, installLark, runQuiet } from './feishu-tools.mjs';

const audience = 'deepauto-codex-feishu-native-v1';
const post = createGatewayPost(audience);
const larkVersion = '1.0.98';
const skillCount = 27;
const image =
  'oven/bun@sha256:9114c058aeae42162ee16dd5084b95fe9473970bb6bcb5b232ab1630f0546895';
const mount = (src, dst) => [
  '--mount',
  `type=bind,src=${src},dst=${dst},readonly`,
];

async function install(state, env, deadline) {
  const bin = join(state, 'bin');
  const skills = join(state, 'skills');
  await mkdir(bin);
  await assembleSkills(
    join(process.cwd(), '.agents/skills'),
    skills,
    skillCount,
  );
  await writeFile(join(state, 'package.json'), '{"private":true}', {
    mode: 0o600,
  });
  // 冷启动需要下载平台二进制和镜像，仍受原执行的绝对截止时间约束。
  const downloadTimeout = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error();
    return Math.min(300_000, remaining);
  };
  runQuiet(
    process.execPath,
    [
      '--no-env-file',
      'add',
      '--ignore-scripts',
      '--no-save',
      '@openai/codex@0.163.0',
    ],
    state,
    env,
    downloadTimeout(),
  );
  const vendor = join(
    state,
    'node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl',
  );
  await copyFile(join(vendor, 'bin/codex'), join(bin, 'codex'));
  await copyFile(join(vendor, 'codex-path/rg'), join(bin, 'rg'));
  await installLark(state, env, state, larkVersion);
  await copyFile(join(state, 'lark-cli'), join(bin, 'lark-official'));
  for (const name of [
    'feishu-native-model.mjs',
    'feishu-native-cli.mjs',
    'feishu-codex-runtime.mjs',
  ])
    await copyFile(join(import.meta.dir, name), join(bin, name));
  await writeFile(
    join(bin, 'lark-cli'),
    '#!/bin/sh\nexec /usr/local/bin/bun --no-env-file /opt/bin/feishu-native-cli.mjs "$@"\n',
  );
  for (const file of ['lark-cli', 'codex', 'rg', 'lark-official'])
    await chmod(join(bin, file), 0o755);
  await chmod(bin, 0o755);
  await chmod(skills, 0o755);
  runQuiet('docker', ['pull', image], state, env, downloadTimeout());
  return { bin, skills };
}

// Docker 参数永远不含原问题、答案或身份。一次性 CLI 与无外网模型容器不共享进程、目录和环境。
async function isolated(state, env, options, entry, body, timeout) {
  if (timeout <= 0) throw new Error();
  const name = `deepauto-native-${randomUUID()}`;
  const child = spawn(
    'docker',
    [
      'run',
      '--rm',
      '--pull=never',
      '--name',
      name,
      '--log-driver',
      'none',
      '--read-only',
      '--user',
      '65534:65534',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '1536m',
      '--pids-limit',
      '128',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=128m,mode=1777',
      ...options,
      '--entrypoint',
      '/usr/local/bin/bun',
      '-i',
      image,
      '--no-env-file',
      ...entry,
    ],
    { env, cwd: state, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const completion = new Promise((resolve) => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  const abort = () => child.kill('SIGKILL');
  const timer = setTimeout(abort, timeout);
  child.stdin.on('error', abort);
  child.stdin.end(JSON.stringify(body));
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of child.stdout) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) {
        abort();
        break;
      }
      chunks.push(chunk);
    }
    if ((await completion) !== 0 || bytes > 1024 * 1024) throw new Error();
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    if (child.killed) runQuiet('docker', ['rm', '-f', name], state, env, 15000);
  }
}

export async function serveNativeBridge(
  socket,
  task,
  claim,
  respond,
  executable,
  read,
) {
  let active = false;
  const unavailable = () =>
    Response.json(
      {
        ok: false,
        text: 'Read unavailable. Do not substitute another identity.',
      },
      { status: 409 },
    );
  const bridge = Bun.serve({
    unix: socket,
    idleTimeout: 130,
    maxRequestBodySize: 1024 * 1024,
    async fetch(req) {
      if (req.method !== 'POST' || active || Date.now() >= task.deadline)
        return unavailable();
      const path = new URL(req.url).pathname;
      active = true;
      try {
        if (path === '/responses') return await respond(await req.json());
        if (path !== '/read') return unavailable();
        const command = readRequest(await req.json(), task);
        if (!command) return unavailable();
        if (!(await isReadCommand(executable, command.command)))
          return Response.json({
            ok: false,
            text: 'Only typed read commands are available.',
          });
        const auth = await claim(command.identity);
        if (command.identity === 'user' && !auth.authorized)
          return Response.json({
            ok: false,
            text: 'Requester read authorization unavailable. Ask the requester to privately send 授权飞书. Do not retry as bot.',
          });
        const started = performance.now();
        let outcome = 'UNKNOWN';
        let result;
        let receipt;
        try {
          result = await read(command, auth);
          if (
            typeof result.ok !== 'boolean' ||
            typeof result.text !== 'string' ||
            result.text.includes(auth.accessToken)
          )
            return unavailable();
          outcome = result.ok ? 'RETURNED' : 'ERROR';
        } finally {
          // 回传脱敏执行事实后才把输出交给 Shell。取消、审计或身份复核失败都会阻止这次读取。
          receipt = await claim('read_finished', {
            readId: auth.readId,
            command: command.command.join(' '),
            elapsedMs: Math.round(performance.now() - started),
            outcome,
          });
        }
        if (receipt.status !== 'accepted') return unavailable();
        return Response.json({ ok: result.ok, text: result.text });
      } finally {
        active = false;
      }
    },
    error: unavailable,
  });
  await chmod(socket, 0o666);
  return bridge;
}

export async function runNativeTask(task, claim, generate, deliver) {
  let claimed = false;
  try {
    const text = (await generate()).trim();
    if (
      !text ||
      text.length > 3500 ||
      /-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|\b(?:sk-|ghp_|github_pat_)[\w-]{12,}/i.test(
        text,
      )
    )
      throw new Error();
    // 等待本轮唯一的初始卡投递收尾，不创建第二张卡，也不重试交付领取。
    while ((await claim('context')).cardPending) {
      if (Date.now() + 1000 >= task.deadline) return { status: 'TIMED_OUT' };
      await delay(1000);
    }
    if (Date.now() >= task.deadline) return { status: 'TIMED_OUT' };
    const delivery = await claim('delivery');
    claimed = true;
    return await deliver(delivery, text);
  } catch {
    return {
      status: claimed
        ? 'UNKNOWN'
        : Date.now() >= task.deadline
          ? 'TIMED_OUT'
          : 'FAILED',
    };
  }
}

async function main() {
  const started = Date.now();
  const gateway = gatewayOrigin();
  const { executionId, capability } = await readDispatch();
  const bootstrap = await post(gateway, executionId, 'bootstrap', {
    capability,
  });
  const { attemptId } = bootstrap;
  if (
    bootstrap.executionId !== executionId ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(attemptId ?? '')
  )
    throw new Error();
  const claim = (action, receipt) =>
    post(gateway, executionId, 'native/claim', {
      attemptId,
      action,
      ...receipt,
    });
  let state;
  let result;
  try {
    const task = await claim('context');
    task.deadline = Math.min(task.deadline, started + 88 * 60_000);
    if (!Number.isSafeInteger(task.deadline) || !task.instruction)
      throw new Error();
    state = await mkdtemp(join(process.env.RUNNER_TEMP, 'deepauto-native-'));
    const env = { PATH: process.env.PATH, HOME: state, LANG: 'C.UTF-8' };
    const { bin, skills } = await install(state, env, task.deadline);
    const dir = join(state, 'bridge');
    await mkdir(dir, { mode: 0o755 });
    const bridge = await serveNativeBridge(
      join(dir, 'native.sock'),
      task,
      claim,
      (request) =>
        post(
          gateway,
          executionId,
          'native/responses',
          { attemptId, request },
          true,
        ),
      join(bin, 'lark-official'),
      async (request, auth) =>
        JSON.parse(
          await isolated(
            state,
            env,
            [
              ...mount(join(bin, 'lark-official'), '/opt/lark-cli'),
              ...mount(join(bin, 'feishu-native-cli.mjs'), '/opt/read.mjs'),
            ],
            ['/opt/read.mjs', '--isolated-read'],
            { request, auth },
            Math.min(45000, task.deadline - Date.now()),
          ),
        ),
    );
    try {
      result = await runNativeTask(
        task,
        claim,
        () =>
          isolated(
            state,
            env,
            [
              '--network',
              'none',
              '--tmpfs',
              '/work:rw,nosuid,nodev,size=128m,mode=1777',
              ...mount(bin, '/opt/bin'),
              ...mount(skills, '/work/.agents/skills'),
              ...mount(dir, '/bridge'),
            ],
            ['/opt/bin/feishu-native-model.mjs'],
            task,
            task.deadline - Date.now(),
          ),
        (delivery, text) =>
          sendNativeReply(join(state, 'lark-cli'), executionId, delivery, text),
      );
    } finally {
      bridge.stop(true);
    }
  } catch {
    result ??= { status: 'FAILED' };
  } finally {
    if (state) await rm(state, { recursive: true, force: true });
  }
  const callback = await post(gateway, executionId, 'callback', {
    version: 'codex-feishu-native-result.v1',
    attemptId,
    result,
  });
  if (callback.status !== 'accepted' || result.status !== 'COMPLETED')
    throw new Error();
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Native Feishu execution did not confirm delivery.');
    process.exitCode = 1;
  });
}

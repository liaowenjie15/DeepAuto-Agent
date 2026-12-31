import { spawn, spawnSync } from 'node:child_process';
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
import {
  isReadCommand,
  localCommand,
  readRequest,
} from './feishu-native-cli.mjs';
import { nativeSearchAcceptance } from './feishu-native-search-acceptance.mjs';
import { sendNativeReply } from './feishu-native-send.mjs';
import { nativeWriter } from './feishu-native-write.mjs';
import { assembleSkills, installLark, runQuiet } from './feishu-tools.mjs';

const profiles = {
  v1: {
    audience: 'deepauto-codex-feishu-native-v1',
    version: 'codex-feishu-native-result.v1',
  },
  v2: {
    audience: 'deepauto-codex-feishu-native-v2',
    version: 'codex-feishu-native-result.v2',
  },
};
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
async function isolated(
  state,
  env,
  options,
  entry,
  body,
  timeout,
  signal,
  unconfirmed,
) {
  signal.throwIfAborted();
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
  signal.addEventListener('abort', abort, { once: true });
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
    if ((await completion) !== 0 || child.killed || bytes > 1024 * 1024)
      throw new Error();
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    const code = await completion;
    if (child.killed || code !== 0) {
      // 仅结束客户端不足以证明容器停止。异常中断必须取得本次容器的移除回执。
      const docker = (args) =>
        spawnSync('docker', args, {
          env,
          cwd: state,
          timeout: 15000,
          killSignal: 'SIGKILL',
          stdio: ['ignore', 'pipe', 'ignore'],
          encoding: 'utf8',
        });
      const removed = docker(['rm', '-f', name]);
      if (removed.status !== 0 || removed.stdout.trim() !== name) {
        // 模型收到拒绝可能自行退出并被 --rm 清理。仅在收到容器退出码时按原名复核。
        const exited = !child.killed && code !== null && code < 125;
        const current =
          exited && docker(['ps', '-aq', '--filter', `name=^/${name}$`]);
        if (!current || current.status !== 0 || current.stdout.trim())
          unconfirmed();
      }
    }
  }
}

// 关闭时先阻止新启动，再等待模型和所有独立命令都完成清理。未确认不能提交取消证明。
export function nativeContainers(state, env) {
  const controller = new AbortController();
  const active = new Set();
  let confirmed = true;
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    async run(options, entry, body, timeout) {
      const work = isolated(
        state,
        env,
        options,
        entry,
        body,
        timeout,
        controller.signal,
        () => {
          confirmed = false;
        },
      );
      active.add(work);
      try {
        return await work;
      } finally {
        active.delete(work);
      }
    },
    async close() {
      controller.abort();
      await Promise.allSettled([...active]);
      return confirmed;
    },
  };
}

export async function serveNativeBridge(
  socket,
  task,
  claim,
  respond,
  executable,
  read,
  search,
) {
  const write =
    task.nativeVersion === 2 && !search
      ? nativeWriter(task, claim, read, executable)
      : null;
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
    idleTimeout: 200,
    maxRequestBodySize: 1024 * 1024,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== 'POST' || active || Date.now() >= task.deadline) {
        if (search && path === '/read') search.close();
        return unavailable();
      }
      active = true;
      let allowContinuation = false;
      try {
        if (path === '/responses') return await respond(await req.json());
        if (path !== '/read') return unavailable();
        const body = await req.json();
        const args = Array.isArray(body) ? body : body?.args;
        if (
          !Array.isArray(args) ||
          args.some((a) => typeof a !== 'string') ||
          localCommand(args)
        )
          return unavailable();
        const command = readRequest(args, task);
        if (!command && write) {
          const occurrence = Array.isArray(body) ? 1 : body.occurrence;
          if (
            !Number.isSafeInteger(occurrence) ||
            occurrence < 1 ||
            occurrence > 300
          )
            return unavailable();
          return Response.json(await write(args, occurrence));
        }
        if (
          !command ||
          !Array.isArray(body) ||
          (write && !write.permitsRead(command))
        )
          return unavailable();
        if (!(await isReadCommand(executable, command.command)))
          return Response.json({
            ok: false,
            text: 'Only typed read commands are available.',
          });
        const page = search ? search.page(command) : null;
        if (page === 0) return unavailable();
        const auth = await claim(
          command.identity,
          page === null ? undefined : { searchAcceptancePage: page },
        );
        if (command.identity === 'user' && !auth.authorized)
          return Response.json({
            ok: false,
            text: 'Requester read access is unavailable for this task. Ask the requester to privately send 飞书授权状态 for guidance. Do not retry as bot.',
          });
        const started = performance.now();
        let outcome = 'UNKNOWN';
        let result;
        let receipt;
        try {
          if (search?.stopped()) return unavailable();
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
        if (receipt.status !== 'accepted' || search?.stopped())
          return unavailable();
        // 只有首次命令成功且本次审计已确认，才允许尝试同一检索的下一页。
        if (page === 1 && result.ok)
          allowContinuation = search.remember(result.text);
        return Response.json({ ok: result.ok, text: result.text });
      } finally {
        if (search && path === '/read' && !allowContinuation) search.close();
        active = false;
      }
    },
    error: unavailable,
  });
  await chmod(socket, 0o666);
  return bridge;
}

async function checkControl(claim) {
  try {
    const { status } = await claim('control');
    if (status === 'continue' || status === 'stop') return status;
  } catch {
    // 无法证明原运行仍有效时，停止新增操作，也不能确认取消。
    return 'unknown';
  }
  return 'unknown';
}

export async function runNativeTask(
  task,
  claim,
  generate,
  deliver,
  containers,
) {
  let claimed = false;
  let stopped = false;
  let control = 'continue';
  const done = new AbortController();
  // 控制请求只发给本次执行。即使 Shell 长时间没有输出也能独立停止，查询失败时禁止继续工作。
  async function watch() {
    while (!done.signal.aborted) {
      try {
        await delay(5000, undefined, { signal: done.signal });
      } catch (error) {
        if (done.signal.aborted) return;
        throw error;
      }
      if (Date.now() >= task.deadline) return;
      control = await checkControl(claim);
      if (control !== 'continue') {
        containers.abort();
        return;
      }
    }
  }
  try {
    control = await checkControl(claim);
    if (control !== 'continue') {
      stopped = await containers.close();
      throw new Error();
    }
    let text;
    const monitor = watch();
    try {
      text = (await generate()).trim();
    } finally {
      done.abort();
      await monitor;
      stopped = await containers.close();
    }
    if (
      control !== 'continue' ||
      !stopped ||
      !text ||
      text.length > 3500 ||
      /-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|\b(?:sk-|ghp_|github_pat_)[\w-]{12,}/i.test(
        text,
      )
    )
      throw new Error();
    // 仅在卡片占用且服务端明确证明未取得交付权时等待。网络异常、普通冲突都不能重发。
    while (Date.now() < task.deadline) {
      if (!(await claim('context')).cardPending && Date.now() < task.deadline) {
        const delivery = await claim('delivery');
        if (delivery.status !== 'card_pending') {
          claimed = true;
          return await deliver(delivery, text);
        }
      }
      if (Date.now() + 1000 >= task.deadline) return { status: 'TIMED_OUT' };
      await delay(1000);
    }
    return { status: 'TIMED_OUT' };
  } catch {
    // 模型代理或发送领取可能比下一次控制查询更早看到取消。普通冲突本身不证明发生过取消。
    if (!claimed && stopped) {
      if (control === 'continue') control = await checkControl(claim);
      if (control === 'stop') return { status: 'CANCELLED', stopped: true };
    }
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
  const version = process.argv[2] ?? 'v1';
  if (!Object.hasOwn(profiles, version)) throw new Error();
  const { audience, version: callbackVersion } = profiles[version];
  const post = createGatewayPost(audience);
  const started = Date.now();
  const gateway = gatewayOrigin();
  const { executionId, capability } = await readDispatch();
  const bootstrap = await post(gateway, executionId, 'bootstrap', {
    capability,
  });
  const { attemptId } = bootstrap;
  if (
    (version === 'v2'
      ? bootstrap.nativeVersion !== 2
      : bootstrap.nativeVersion !== undefined) ||
    bootstrap.executionId !== executionId ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(attemptId ?? '')
  )
    throw new Error();
  const claim = (action, receipt, signal) =>
    post(
      gateway,
      executionId,
      'native/claim',
      {
        attemptId,
        action,
        ...receipt,
      },
      false,
      action === 'control' || action === 'write_finished'
        ? AbortSignal.timeout(10000)
        : signal,
    );
  let state;
  let result;
  let containers;
  try {
    const task = await claim('context');
    task.nativeVersion = version === 'v2' ? 2 : 1;
    task.deadline = Math.min(task.deadline, started + 88 * 60_000);
    if (!Number.isSafeInteger(task.deadline) || !task.instruction)
      throw new Error();
    const search = nativeSearchAcceptance(bootstrap.searchAcceptance, task);
    state = await mkdtemp(join(process.env.RUNNER_TEMP, 'deepauto-native-'));
    const env = { PATH: process.env.PATH, HOME: state, LANG: 'C.UTF-8' };
    const { bin, skills } = await install(state, env, task.deadline);
    const dir = join(state, 'bridge');
    await mkdir(dir, { mode: 0o755 });
    containers = nativeContainers(state, env);
    const bridge = await serveNativeBridge(
      join(dir, 'native.sock'),
      task,
      (action, receipt) => claim(action, receipt, containers.signal),
      (request) =>
        post(
          gateway,
          executionId,
          'native/responses',
          { attemptId, request },
          true,
          containers.signal,
        ),
      join(bin, 'lark-official'),
      async (request, auth) =>
        JSON.parse(
          await containers.run(
            [
              ...mount(join(bin, 'lark-official'), '/opt/lark-cli'),
              ...mount(join(bin, 'feishu-native-cli.mjs'), '/opt/command.mjs'),
            ],
            ['/opt/command.mjs', '--isolated-command'],
            { request, auth },
            Math.min(45000, task.deadline - Date.now()),
          ),
        ),
      search,
    );
    try {
      result = await runNativeTask(
        task,
        claim,
        () =>
          containers.run(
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
        containers,
      );
    } finally {
      bridge.stop(true);
    }
  } catch {
    // 启动前也可能收到取消，此时还没有创建任何模型或业务容器。
    result ??=
      !containers && (await checkControl(claim)) === 'stop'
        ? { status: 'CANCELLED', stopped: true }
        : { status: 'FAILED' };
  } finally {
    if (state) await rm(state, { recursive: true, force: true });
  }
  const callback = await post(gateway, executionId, 'callback', {
    version: callbackVersion,
    attemptId,
    result,
  });
  if (
    callback.status !== 'accepted' ||
    !['COMPLETED', 'CANCELLED'].includes(result.status)
  )
    throw new Error();
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Native Feishu execution did not confirm delivery.');
    process.exitCode = 1;
  });
}

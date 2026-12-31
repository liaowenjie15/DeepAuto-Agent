// Runner 上的进程边界。Shell 直接运行官方帮助；有身份的命令在独立的一次性工作区执行。
// 只有此文件的命令执行分支可接收单次访问身份，配置目录、输入和输出均不跨命令共享。
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const rawLimit = 128 * 1024;
const fail = (
  message = 'Command unavailable. Check the CLI help and read permissions.',
) => ({ ok: false, text: message });

export function readRequest(args, task) {
  if (
    !Array.isArray(args) ||
    args.length < 2 ||
    args.length > 100 ||
    !args.every(
      (a) =>
        typeof a === 'string' &&
        !a.includes('\0') &&
        Buffer.byteLength(a) < 16384,
    )
  )
    return null;
  const command = [];
  for (const arg of args) {
    if (arg.startsWith('-')) break;
    if (!/^[+]?[a-z][a-z0-9_.-]*$/.test(arg)) return null;
    command.push(arg);
  }
  if (
    command.length < 2 ||
    command.length > 3 ||
    [
      'auth',
      'config',
      'profile',
      'api',
      'apps',
      'update',
      'event',
      'doctor',
      'skills',
      'whoami',
      'help',
      'schema',
    ].includes(command[0])
  )
    return null;
  const flags = [];
  let identity;
  // 禁止配置重定向、文件输入输出、交互确认及传入第二个身份。只向子进程传 argv。
  for (let i = command.length; i < args.length; i++) {
    const arg = args[i];
    if (/^--as(?:=|$)/.test(arg)) {
      if (identity !== undefined) return null;
      identity = arg === '--as' ? args[++i] : arg.slice(5);
      if (identity !== 'user' && identity !== 'bot') return null;
    } else {
      if (
        /^(?:--(?:profile|file|output|download-resources|yes|debug|verbose|config|endpoint|base-url|proxy|help|dry-run|print-schema|version)(?:=|$)|-[^-]|--$|@)|=@/.test(
          arg,
        )
      )
        return null;
      flags.push(arg);
    }
  }
  if (identity === 'user')
    return { identity, command, args: [...command, ...flags] };
  // Bot 只允许原消息、已验签的引用和同话题。不能由命令追加其他消息、群或页游标。
  if (command[0] !== 'im' || command.length !== 2 || flags.length !== 2)
    return null;
  const [key, id] = flags;
  if (!/^om[t]?_[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  if (
    command[1] === '+messages-mget' &&
    key === '--message-ids' &&
    [task.messageId, task.parentId].includes(id)
  )
    return {
      identity: 'bot',
      command,
      args: [...command, key, id, '--no-reactions'],
    };
  if (
    command[1] === '+threads-messages-list' &&
    key === '--thread' &&
    [task.messageId, task.thread].includes(id)
  )
    return {
      identity: 'bot',
      command,
      args: [...command, key, id, '--no-reactions'],
    };
  return null;
}

// 空配置配合外部令牌时，CLI 1.0.98 无法自行解析“我”。只在一次性用户进程内填入网关核实的原始创建者。
export function userReadArguments(args, openId) {
  if (args[0] !== 'drive' || args[1] !== '+search') return args;
  let self = -1;
  let explicit = false;
  // 只转换独立的选项。查询词、页游标也可能恰好是选项名，不能把身份写入这些值。
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (/^--created-by-me(?:=|$)/.test(arg)) {
      if (self !== -1 || !/^--created-by-me(?:=(?:true|1|t))?$/i.test(arg))
        return null;
      self = i;
      continue;
    }
    if (/^--original-creator-ids(?:=|$)/.test(arg)) explicit = true;
    if (
      arg.startsWith('--') &&
      !arg.includes('=') &&
      !/^--(?:only-comment|only-title|mine|dry-run|json)$/.test(arg)
    )
      i++;
  }
  if (self === -1) return args;
  if (
    explicit ||
    typeof openId !== 'string' ||
    !/^ou_[A-Za-z0-9_-]+$/.test(openId)
  )
    return null;
  return args.with(self, `--original-creator-ids=${openId}`);
}

export async function invokeLark(executable, argv, identity, auth, stdin) {
  const dir = await mkdtemp(join(tmpdir(), 'lark-'));
  try {
    const env = {
      HOME: dir,
      PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      TZ: 'Asia/Shanghai',
      LARKSUITE_CLI_CONFIG_DIR: dir,
      LARKSUITE_CLI_LOG_DIR: dir,
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    };
    if (identity) {
      if (
        !auth?.appId ||
        !auth.accessToken ||
        !['bot', 'user'].includes(identity)
      )
        return fail();
      Object.assign(env, {
        LARKSUITE_CLI_APP_ID: auth.appId,
        LARKSUITE_CLI_BRAND: 'feishu',
        LARKSUITE_CLI_STRICT_MODE: identity,
        [identity === 'bot'
          ? 'LARKSUITE_CLI_TENANT_ACCESS_TOKEN'
          : 'LARKSUITE_CLI_USER_ACCESS_TOKEN']: auth.accessToken,
      });
    }
    const child = spawn(
      executable,
      identity
        ? [
            ...argv,
            '--as',
            identity,
            ...(argv[0] === 'docs' ? [] : ['--format=json']),
          ]
        : argv,
      {
        cwd: dir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30000,
        killSignal: 'SIGKILL',
      },
    );
    const finished = new Promise((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    child.stdin.on('error', () => child.kill('SIGKILL'));
    child.stdin.end(stdin);
    let bytes = 0;
    async function collect(stream) {
      const chunks = [];
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > rawLimit) {
          child.kill('SIGKILL');
          break;
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    const [text, errors, code] = await Promise.all([
      collect(child.stdout),
      collect(child.stderr),
      finished,
    ]);
    if (bytes > rawLimit)
      return fail('Output too large. Use a smaller page, range or selection.');
    const output = text + errors;
    if (
      (auth && output.includes(auth.accessToken)) ||
      /-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|(?:access_token|refresh_token|app_secret)["'\s]*[:=]/i.test(
        output,
      )
    )
      return fail('CLI output withheld. Do not repeat a possible write.');
    if (code !== 0 || !text) {
      // 诊断供模型判断，绝不用错误文案判定未出站。只转交有界且不含身份信息的诊断。
      const detail = errors.trim() || text.trim();
      const safe =
        detail.length <= 2048 &&
        ![...detail].some(
          (c) => c.charCodeAt(0) < 32 && !['\t', '\n'].includes(c),
        ) &&
        !/\b(?:authorization|credentials?|cookie|cli_|ou_|oc_|https?:\/\/|token[=:])/i.test(
          detail,
        );
      return fail(
        safe && detail
          ? detail
          : 'CLI command did not return a usable result. Check local help.',
      );
    }
    return { ok: true, text };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function isReadCommand(executable, command) {
  // 在领取身份前用固定版本官方帮助核对风险和完整命令名。权限仍由只读授权和 Bot 锚点限制。
  const name = command.join(' ');
  if (name.length > 96 || !(command.length === 3 || command[1].startsWith('+')))
    return false;
  const help = await invokeLark(executable, [...command, '--help']);
  return (
    help.ok &&
    /^Risk: read\s*$/m.test(help.text) &&
    help.text.includes(`Usage:\n  lark-cli ${name} [flags]`)
  );
}

const inputLimit = 64 * 1024;
function inputText(bytes) {
  if (!bytes.length || bytes.length > inputLimit || bytes.includes(0))
    throw new Error();
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// 文件只在无凭据的模型容器中打开一次。桥接和一次性进程只见冻结的字节，不再解析文件路径。
export async function freezeInput(
  args,
  root = '/work',
  stream = process.stdin,
) {
  let consumed = false;
  let total = 0;
  const frozen = [];
  for (let i = 0; i < args.length; i++) {
    const option =
      /^(--(?:json|fields|cells|content|data|writes|values))(?:=(.*))?$/s.exec(
        args[i],
      );
    if (!option) {
      frozen.push(args[i]);
      continue;
    }
    const value = option[2] ?? args[i + 1];
    if (value !== '-' && !value?.startsWith('@')) {
      frozen.push(args[i]);
      continue;
    }
    if (option[2] === undefined) i++;
    let text;
    if (value === '-') {
      if (consumed || stream.isTTY) throw new Error();
      consumed = true;
      const chunks = [];
      for await (const chunk of stream) {
        const bytes = Buffer.from(chunk);
        total += bytes.length;
        if (total > inputLimit) throw new Error();
        chunks.push(bytes);
      }
      text = inputText(Buffer.concat(chunks));
    } else {
      const relative = value.slice(1);
      if (
        !relative ||
        isAbsolute(relative) ||
        relative.split('/').includes('..')
      )
        throw new Error();
      const file = resolve(relative);
      if (!file.startsWith(`${root}/`) || (await realpath(file)) !== file)
        throw new Error();
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > inputLimit - total) throw new Error();
        const buffer = Buffer.alloc(inputLimit - total + 1);
        const { bytesRead } = await handle.read(buffer);
        if (bytesRead !== stat.size) throw new Error();
        total += bytesRead;
        text = inputText(buffer.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
    }
    if (text.startsWith('@') || text === '-') throw new Error();
    frozen.push(option[1], text);
  }
  return frozen;
}

export function localCommand(args) {
  return (
    !args.length ||
    ['help', 'schema', 'skills'].includes(args[0]) ||
    args.some(
      (a) =>
        [
          '--help',
          '-h',
          '--version',
          '-v',
          '--print-schema',
          '--dry-run',
        ].includes(a) || /^--(?:dry-run|print-schema|help|version)=/.test(a),
    )
  );
}

async function shell(args) {
  const local = localCommand(args);
  const help = local && !args.some((a) => a.startsWith('--dry-run'));
  let frozen;
  try {
    frozen = help ? args : await freezeInput(args);
  } catch {
    process.stdout.write(
      'Invalid local input. Use a bounded UTF-8 stream or a regular relative file in /work. Nothing was submitted.',
    );
    process.exitCode = 1;
    return;
  }
  if (local) {
    const result = await invokeLark('/opt/bin/lark-official', frozen);
    if (!result.ok && !help)
      result.text =
        'Offline preview only. Network resolution and identities are unavailable. ' +
        result.text;
    process.stdout.write(result.text);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const response = await fetch('http://localhost/read', {
    unix: '/bridge/native.sock',
    method: 'POST',
    body: JSON.stringify(
      process.env.DEEPAUTO_COPY_NUMBER === undefined
        ? frozen
        : {
            args: frozen,
            occurrence: Number(process.env.DEEPAUTO_COPY_NUMBER),
          },
    ),
    signal: AbortSignal.timeout(180000),
  });
  const result = await response.json();
  process.stdout.write(result.text);
  if (!result.ok) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (process.argv[2] === '--isolated-command') {
      const { request, auth } = JSON.parse(await Bun.stdin.text());
      const args =
        request.identity === 'user'
          ? userReadArguments(request.args, auth.openId)
          : request.args;
      process.stdout.write(
        JSON.stringify(
          args
            ? await invokeLark(
                '/opt/lark-cli',
                args,
                request.identity,
                auth,
                request.stdin,
              )
            : fail(
                'The original creator filter could not be verified. Do not broaden the search.',
              ),
        ),
      );
    } else await shell(process.argv.slice(2));
  } catch {
    process.exitCode = 1;
  }
}

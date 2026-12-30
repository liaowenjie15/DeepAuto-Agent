// 仅用于临时验收。目录摘要由经核验的本次启动响应提供，不能从消息、模型或工作流输入开启。
const digest = (value) =>
  new Bun.CryptoHasher('sha256').update(value).digest('hex');

export function approvedSearchFolder(instruction, folderDigest) {
  const links = instruction.match(/https?:\/\//gi);
  if (!links) return null;
  // 富文本可同时包含链接文字和地址。标识只含 ASCII，链接后直接接汉字也能识别。
  const folders = Array.from(
    instruction.matchAll(
      /https:\/\/(?:[a-z0-9-]+\.)+(?:feishu\.cn|larksuite\.com)\/drive\/folder\/([a-zA-Z0-9_-]{8,96})\/?(?=[?#\s，。！？；、）〉》\])<>]|\p{Script=Han}|$)/giu,
    ),
    (match) => match[1],
  );
  if (folders.length !== links.length || new Set(folders).size !== 1)
    return null;
  return digest(folders[0]) === folderDigest ? folders[0] : null;
}

const values = new Set([
  '--folder-tokens',
  '--doc-types',
  '--query',
  '--page-size',
  '--page-token',
  '--format',
]);

// readRequest 已经剥离并核对 --as。只读这一次传给独立进程的参数，不重建或执行 Shell 文本。
function matchesSearch({ identity, command, args }, folder, cursorDigest) {
  if (identity !== 'user' || command.join(' ') !== 'drive +search')
    return false;
  const flags = new Map();
  for (let i = command.length; i < args.length; i++) {
    const flag = args[i];
    const split = flag.indexOf('=');
    const name = split < 0 ? flag : flag.slice(0, split);
    if (flags.has(name)) return false;
    if (name === '--created-by-me' || name === '--json') {
      if (split >= 0 && !/^(true|1|t)$/i.test(flag.slice(split + 1)))
        return false;
      flags.set(name, true);
      continue;
    }
    if (!values.has(name)) return false;
    const value = split < 0 ? args[++i] : flag.slice(split + 1);
    if (value === undefined || (split < 0 && value.startsWith('--')))
      return false;
    flags.set(name, value);
  }
  if (
    flags.get('--folder-tokens') !== folder ||
    !flags.has('--created-by-me') ||
    flags.get('--doc-types') !== 'docx' ||
    (flags.has('--query') && flags.get('--query') !== '') ||
    flags.get('--page-size') !== '1' ||
    (flags.has('--format') &&
      (flags.get('--format') !== 'json' || flags.has('--json')))
  )
    return false;
  if (cursorDigest === null) return !flags.has('--page-token');
  return (
    flags.has('--page-token') &&
    digest(flags.get('--page-token')) === cursorDigest
  );
}

// 只保留传输游标的摘要以约束下一条命令。不读标题、条数或 has_more，也不替 Agent 决定是否翻页。
function continuation(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (Object.hasOwn(json, 'data') && Object.hasOwn(json, 'page_token'))
    return null;
  const page = Object.hasOwn(json, 'data') ? json.data : json;
  if (!page || typeof page.page_token !== 'string' || !page.page_token)
    return null;
  return digest(page.page_token);
}

export function nativeSearchAcceptance(config, task) {
  if (config === undefined) return null;
  if (
    !config ||
    config.version !== 1 ||
    Object.keys(config).length !== 2 ||
    task.chatType !== 'P2P' ||
    task.thread !== 'direct' ||
    task.parentId !== null ||
    !Number.isSafeInteger(task.deadline)
  )
    throw new Error('无效的检索验收范围');
  const folder = approvedSearchFolder(task.instruction, config.folderDigest);
  if (!folder) throw new Error('验收目录不匹配');
  let cursorDigest = null;
  let closed = false;
  const stopped = () => closed || Date.now() >= task.deadline;
  return {
    stopped,
    close() {
      closed = true;
      cursorDigest = null;
    },
    page(command) {
      if (stopped() || !matchesSearch(command, folder, cursorDigest)) return 0;
      return cursorDigest === null ? 1 : 2;
    },
    remember(text) {
      if (stopped() || cursorDigest !== null) return false;
      cursorDigest = continuation(text);
      return cursorDigest !== null;
    },
  };
}

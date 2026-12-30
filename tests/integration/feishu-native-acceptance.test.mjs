import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readRequest,
  userReadArguments,
} from '../../.github/scripts/feishu-native-cli.mjs';
import { serveNativeBridge } from '../../.github/scripts/feishu-native-runner.mjs';
import { nativeSearchAcceptance } from '../../.github/scripts/feishu-native-search-acceptance.mjs';
import {
  acceptsSearchMessage,
  nativeSearchWindow,
} from '../../scripts/feishu-native-search-window.mjs';

const folder = 'SyntheticFolder_2026';
const link = `https://synthetic.feishu.cn/drive/folder/${folder}`;
const folderDigest = new Bun.CryptoHasher('sha256')
  .update(folder)
  .digest('hex');
const config = { version: 1, folderDigest };
const binding = {
  workflowSha: 'c'.repeat(40),
  executionId: 'run',
  attemptId: 'attempt',
  folderDigest,
};
const proof = {
  feishu: { native: { workflowSha: binding.workflowSha } },
  externalRunAttempt: 1,
};
const cursor = '页 2 | +/%&;="合成"';
const first = [
  'drive',
  '+search',
  '--as',
  'user',
  '--folder-tokens',
  folder,
  '--created-by-me',
  '--query',
  '',
  '--doc-types',
  'docx',
  '--page-size',
  '1',
];
const second = [
  'drive',
  '+search',
  '--as=user',
  '--created-by-me=true',
  `--folder-tokens=${folder}`,
  '--page-size=1',
  '--doc-types=docx',
  '--format=json',
  `--page-token=${cursor}`,
];

function task() {
  return {
    deadline: Date.now() + 30000,
    instruction: `看看${link}里的文档`,
    chatType: 'P2P',
    thread: 'direct',
    parentId: null,
    messageId: 'om_synthetic',
  };
}

function request(step, body) {
  return new Request(
    `https://synthetic.invalid/github/actions/executions/run/${step}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

test('验收只核对已批准的唯一目录，汉字紧随链接和富文本重复链接均可用', () => {
  for (const instruction of [
    task().instruction,
    `${link}，请看`,
    `${link}?from=share`,
    `${link} ${link}`,
  ]) {
    expect(acceptsSearchMessage(instruction, folderDigest)).toBe(true);
    expect(
      nativeSearchAcceptance(config, { ...task(), instruction }),
    ).toBeTruthy();
  }
  for (const instruction of [
    '任意文字',
    `${link}a里`,
    `${link}/other`,
    `${link} https://other.invalid`,
    `${link} ${link}2`,
    link.replace('https:', 'http:'),
    link.replace('feishu.cn', 'feishu.cn.invalid'),
  ]) {
    expect(acceptsSearchMessage(instruction, folderDigest)).toBe(false);
    expect(() =>
      nativeSearchAcceptance(config, { ...task(), instruction }),
    ).toThrow();
  }
  for (const invalid of [
    null,
    {},
    { ...config, version: 2 },
    { ...config, extra: 1 },
  ])
    expect(() => nativeSearchAcceptance(invalid, task())).toThrow();
  for (const invalid of [
    { chatType: 'GROUP' },
    { parentId: 'om_parent' },
    { thread: 'om_thread' },
  ])
    expect(() =>
      nativeSearchAcceptance(config, { ...task(), ...invalid }),
    ).toThrow();
});

test('验收领取前拒绝扩大范围、重复和冲突参数，游标不可预填', () => {
  const search = nativeSearchAcceptance(config, task());
  const replace = (key, value) => first.with(first.indexOf(key), value);
  for (const argv of [
    replace(folder, 'AnotherFolder'),
    replace(folder, `${folder},more`),
    replace('--created-by-me', '--mine'),
    replace('--created-by-me', '--created-by-me=false'),
    replace('docx', 'sheet'),
    replace('1', '2'),
    replace('', 'keyword'),
    ...[
      '--created-by-me',
      '--original-creator-ids=ou_other',
      '--page-all',
      '--query=',
      '--page-token=',
      `--folder-tokens=${folder}`,
      '--format=pretty',
      '--page-size=1',
    ].map((arg) => [...first, arg]),
    ['docs', '+fetch', '--as', 'user'],
    ['im', '+messages-mget', '--message-ids', 'om_synthetic'],
    second,
  ]) {
    expect(search.page(readRequest(argv, task()))).toBe(0);
  }
  expect(search.page(readRequest(first, task()))).toBe(1);
});

test('临时入口拒绝未绑定执行、旧版领取、页序错乱和额外字段，不解析模型传输', async () => {
  const handle = nativeSearchWindow(binding);
  const forwarded = [];
  async function forward(req) {
    forwarded.push(await req.json());
    return Response.json({ executionId: 'run', attemptId: 'attempt' });
  }
  const boot = () => request('bootstrap', {});
  const user = (extra) =>
    request('native/claim', { action: 'user', attemptId: 'attempt', ...extra });
  for (const wrong of [
    null,
    { ...proof, externalRunAttempt: 2 },
    { ...proof, feishu: {} },
  ])
    expect((await handle(boot(), wrong, forward)).status).toBe(403);
  const wrongBinding = nativeSearchWindow({
    ...binding,
    executionId: 'different',
  });
  expect((await wrongBinding(boot(), proof, forward)).status).toBe(403);
  const differentAttempt = nativeSearchWindow({
    ...binding,
    attemptId: 'different',
  });
  expect(
    (
      await differentAttempt(boot(), proof, () =>
        Response.json({ executionId: 'run', attemptId: 'attempt' }),
      )
    ).status,
  ).toBe(403);
  expect(
    (await handle(user({ searchAcceptancePage: 1 }), proof, forward)).status,
  ).toBe(403);
  const response = await handle(boot(), proof, forward);
  expect((await response.json()).searchAcceptance).toEqual(config);
  const original = request('native/responses', {});
  const stream = new Response('合成模型响应');
  expect(
    await handle(original, proof, (req) => (req === original ? stream : null)),
  ).toBe(stream);
  for (const extra of [
    {},
    { action: 'bot' },
    { searchAcceptancePage: 2 },
    { searchAcceptancePage: 1, extra: true },
    { searchAcceptancePage: 1, attemptId: 'other' },
    { searchAcceptancePage: 1, extra: 'x'.repeat(1024) },
  ])
    expect((await handle(user(extra), proof, forward)).status).toBe(403);
  expect(
    (await handle(user({ searchAcceptancePage: 1 }), proof, forward)).ok,
  ).toBe(true);
  for (const page of [1, 2])
    expect(
      (await handle(user({ searchAcceptancePage: page }), proof, forward))
        .status,
    ).toBe(403);
  expect(forwarded).toEqual([{}, { attemptId: 'attempt', action: 'user' }]);
  const receipt = request('native/claim', {
    attemptId: 'attempt',
    action: 'read_finished',
    readId: 'synthetic',
    command: 'drive +search',
    outcome: 'RETURNED',
    elapsedMs: 1,
  });
  const unknown = Response.json({ status: 'unknown' });
  expect(await handle(receipt, proof, () => unknown)).toBe(unknown);
  expect(
    (await handle(user({ searchAcceptancePage: 2 }), proof, forward)).status,
  ).toBe(403);
  for (const action of ['control', 'delivery']) {
    const req = request('native/claim', { attemptId: 'attempt', action });
    const originalResponse = new Response(null, {
      status: action === 'control' ? 200 : 409,
    });
    expect(
      await handle(req, proof, (value) =>
        value === req ? originalResponse : null,
      ),
    ).toBe(originalResponse);
  }
  expect((await handle(request('callback', {}), proof, forward)).ok).toBe(true);
  expect((await handle(boot(), proof, forward)).status).toBe(403);
  expect(
    (await handle(user({ searchAcceptancePage: 1 }), proof, forward)).status,
  ).toBe(403);
});

// 真正使用 Runner 的 Unix socket、只读帮助检查与验收入口。外部身份、CLI 查询和回执均为合成值。
async function withBridge(options, verify) {
  const dir = await mkdtemp(join(tmpdir(), 'native-'));
  const socket = join(dir, 'read.sock');
  const executable = join(
    import.meta.dir,
    '../fixtures/feishu-native-read-help.sh',
  );
  const claims = [];
  const reads = [];
  const context = task();
  const handle = options.ordinary
    ? (req, _proof, forward) => forward(req)
    : nativeSearchWindow(binding);
  async function forward(req) {
    if (req.url.endsWith('/bootstrap'))
      return Response.json({ executionId: 'run', attemptId: 'attempt' });
    const data = await req.json();
    claims.push(data);
    if (data.action === 'read_finished')
      return Response.json({ status: options.receipt ?? 'accepted' });
    if (options.denied) return Response.json({ authorized: false });
    return Response.json({
      authorized: true,
      readId: `synthetic_${claims.length}`,
      openId: 'ou_synthetic',
    });
  }
  const bootstrap = await (
    await handle(request('bootstrap', {}), proof, forward)
  ).json();
  const search = nativeSearchAcceptance(bootstrap.searchAcceptance, context);
  const claim = async (action, payload) => {
    const req = request('native/claim', {
      attemptId: 'attempt',
      action,
      ...payload,
    });
    const response = await handle(req, proof, forward);
    if (!response.ok) throw new Error('拒绝领取');
    return response.json();
  };
  const send = async (argv) => {
    const response = await fetch('http://localhost/read', {
      unix: socket,
      method: 'POST',
      body: JSON.stringify(argv),
      signal: AbortSignal.timeout(3000),
    });
    return response.json();
  };
  let bridge;
  try {
    bridge = await serveNativeBridge(
      socket,
      context,
      claim,
      () => {
        throw new Error('禁止模型请求');
      },
      executable,
      async (command, auth) => {
        reads.push(userReadArguments(command.args, auth.openId));
        if (options.read) return options.read();
        return {
          ok: true,
          text: JSON.stringify({ data: { page_token: cursor } }),
        };
      },
      search,
    );
    await verify({ send, claims, reads });
  } finally {
    if (bridge) bridge.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}

test('实际参数经本人复核和回执后允许翻页一次，Gateway 只收到原有领取和审计字段', async () => {
  await withBridge({}, async ({ send, claims, reads }) => {
    expect((await send(first)).ok).toBe(true);
    expect((await send(second)).ok).toBe(true);
    expect((await send(second)).ok).toBe(false);
    expect(reads).toHaveLength(2);
    for (const args of reads)
      expect(args).toContain('--original-creator-ids=ou_synthetic');
    expect(reads[1]).toContain(`--page-token=${cursor}`);
    expect(claims.map((c) => c.action)).toEqual([
      'user',
      'read_finished',
      'user',
      'read_finished',
    ]);
    for (const data of claims) {
      if (data.action === 'user')
        expect(data).toEqual({ attemptId: 'attempt', action: 'user' });
      else
        expect(data).toEqual({
          attemptId: 'attempt',
          action: 'read_finished',
          command: 'drive +search',
          readId: expect.any(String),
          elapsedMs: expect.any(Number),
          outcome: 'RETURNED',
        });
    }
  });
});

test('越界后不重试，回执不明、游标缺失或冲突时不领取下一页', async () => {
  await withBridge({ denied: true }, async ({ send, claims, reads }) => {
    expect((await send(first)).ok).toBe(false);
    expect((await send(first)).ok).toBe(false);
    expect(reads).toHaveLength(0);
    expect(claims.map((c) => c.action)).toEqual(['user']);
  });
  await withBridge({}, async ({ send, claims }) => {
    expect((await send([...first, '--mine'])).ok).toBe(false);
    expect((await send(first)).ok).toBe(false);
    expect(claims).toHaveLength(0);
  });
  for (const options of [
    { receipt: 'unknown' },
    { read: () => ({ ok: false, text: '合成失败' }) },
    ...[
      'invalid',
      JSON.stringify({ results: [{ page_token: cursor }] }),
      JSON.stringify({ page_token: cursor, data: { page_token: cursor } }),
    ].map((text) => ({ read: () => ({ ok: true, text }) })),
  ]) {
    await withBridge(options, async ({ send, claims }) => {
      await send(first);
      expect((await send(second)).ok).toBe(false);
      expect(claims.map((c) => c.action)).toEqual(['user', 'read_finished']);
    });
  }
  await withBridge({}, async ({ send, claims }) => {
    expect((await send(first)).ok).toBe(true);
    expect((await send(second.with(-1, '--page-token=changed'))).ok).toBe(
      false,
    );
    expect((await send(second)).ok).toBe(false);
    expect(claims).toHaveLength(2);
  });
});

test('并发读取关闭本次窗口，后到的回执不能重新开放', async () => {
  const entered = Promise.withResolvers();
  const hold = Promise.withResolvers();
  await withBridge(
    {
      read: () => {
        entered.resolve();
        return hold.promise;
      },
    },
    async ({ send, claims }) => {
      const pending = send(first);
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('未进入读取');
        }),
      ]);
      const concurrent = await send(first);
      hold.resolve({ ok: true, text: JSON.stringify({ page_token: cursor }) });
      expect(concurrent.ok).toBe(false);
      expect((await pending).ok).toBe(false);
      expect((await send(second)).ok).toBe(false);
      expect(claims).toHaveLength(2);
    },
  );
});

test('常规启动不受临时验收条件约束，消息里的链接也不能开启验收', async () => {
  await withBridge({ ordinary: true }, async ({ send, claims }) => {
    expect((await send(['drive', '+search', '--as=user', '--mine'])).ok).toBe(
      true,
    );
    expect(claims[0]).toEqual({ attemptId: 'attempt', action: 'user' });
  });
});

import { expect, test } from 'bun:test';
import {
  readRequest,
  userReadArguments,
} from '../../.github/scripts/feishu-native-cli.mjs';
import { runNativeTask } from '../../.github/scripts/feishu-native-runner.mjs';

test('P3 本人创建过滤只在读取进程内展开，保留文件夹、空关键词和上一页游标', () => {
  const flags = [
    '--query',
    '',
    '--folder-tokens',
    'fldSynthetic',
    '--page-size',
    '1',
  ];
  for (const pagination of [[], ['--page-token', 'synthetic-page']]) {
    const command = readRequest(
      [
        'drive',
        '+search',
        '--as',
        'user',
        '--created-by-me',
        ...flags,
        ...pagination,
      ],
      {},
    );
    expect(command.identity).toBe('user');
    expect(userReadArguments(command.args, 'ou_synthetic')).toEqual([
      'drive',
      '+search',
      '--original-creator-ids=ou_synthetic',
      ...flags,
      ...pagination,
    ]);
    expect(command.args).toContain('--created-by-me');
    for (const missing of ['', undefined, 'ou_a,ou_b'])
      expect(userReadArguments(command.args, missing)).toBeNull();
    for (const conflict of [
      '--original-creator-ids=ou_else',
      '--created-by-me=true',
    ])
      expect(
        userReadArguments([...command.args, conflict], 'ou_synthetic'),
      ).toBeNull();
  }
  const owners = ['drive', '+search', '--mine', '--query=--created-by-me'];
  expect(userReadArguments(owners, 'ou_synthetic')).toEqual(owners);
  const literal = [
    'drive',
    '+search',
    '--query',
    '--created-by-me',
    '--page-token',
    '--original-creator-ids',
  ];
  expect(userReadArguments(literal, 'ou_synthetic')).toEqual(literal);
  expect(
    userReadArguments(
      [...literal, '--only-title', '--created-by-me=true'],
      'ou_synthetic',
    ),
  ).toEqual([
    ...literal,
    '--only-title',
    '--original-creator-ids=ou_synthetic',
  ]);
  expect(
    readRequest(['drive', '+search', '--as', 'bot', '--created-by-me'], {}),
  ).toBeNull();
  expect(
    userReadArguments(
      [
        'drive',
        '+search',
        '--original-creator-ids',
        'ou_other',
        '--created-by-me',
      ],
      'ou_synthetic',
    ),
  ).toBeNull();
});

function task() {
  return { deadline: Date.now() + 20000 };
}

test('P3 只有卡片仍被占用才等待，交付请求或结果丢失均不得重发', async () => {
  for (const lost of ['none', 'request', 'result']) {
    let requests = 0;
    let sends = 0;
    const receipt = await runNativeTask(
      task(),
      async (action) => {
        if (action === 'control') return { status: 'continue' };
        if (action === 'context') return { cardPending: false };
        if (action !== 'delivery') throw new Error('意外交互');
        requests++;
        if (lost === 'request') throw new Error('合成响应丢失');
        if (lost === 'none' && requests === 1)
          return { status: 'card_pending' };
        return { cardId: 'om_card' };
      },
      async () => '合成答复',
      async (delivery) => {
        sends++;
        if (lost === 'result') throw new Error('合成交付结果未知');
        return { status: 'COMPLETED', cardId: delivery.cardId };
      },
      { close: async () => true },
    );
    expect(requests).toBe(lost === 'none' ? 2 : 1);
    expect(sends).toBe(lost === 'request' ? 0 : 1);
    expect(receipt.status).toBe(
      { none: 'COMPLETED', request: 'FAILED', result: 'UNKNOWN' }[lost],
    );
  }
});

test('P3 长等待中独立停止，控制响应未知或进程退出未确认均不得确认取消', async () => {
  async function simulate(mode) {
    let checks = 0;
    let sends = 0;
    let aborted = false;
    const work = Promise.withResolvers();
    const receipt = await runNativeTask(
      task(),
      async (action) => {
        if (action !== 'control') throw new Error('取消后不允许领取');
        if (++checks === 1) return { status: 'continue' };
        if (mode === 'lost') throw new Error('合成控制响应丢失');
        return { status: 'stop' };
      },
      () => work.promise,
      async () => {
        sends++;
      },
      {
        abort() {
          aborted = true;
          work.reject(new Error('合成进程退出'));
        },
        async close() {
          return aborted && mode !== 'unconfirmed';
        },
      },
    );
    expect(aborted).toBe(true);
    expect(checks).toBe(2);
    expect(sends).toBe(0);
    expect(receipt).toEqual(
      mode === 'stop'
        ? { status: 'CANCELLED', stopped: true }
        : { status: 'FAILED' },
    );
  }
  await Promise.all(['stop', 'lost', 'unconfirmed'].map(simulate));
}, 15000);

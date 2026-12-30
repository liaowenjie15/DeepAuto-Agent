import { expect, test } from 'bun:test';
import {
  dispatchStep,
  reactStep,
  withResponderModel,
} from '../../../../tests/fixtures/feishu-responder';
import { runFeishuResponder } from '../../src/lark-responder';

const current = {
  chatType: 'group',
  instruction: '这个项目的队列为什么需要幂等键？',
} as const;

test('F01 只发送当前文本并逐步限定工具，表情先于派发', async () => {
  const events: string[] = [];
  const requests: unknown[] = [];
  const result = await withResponderModel(
    (config) =>
      runFeishuResponder(config, current, async (emoji) => {
        events.push(emoji);
      }),
    undefined,
    (body) => {
      requests.push(body);
      events.push('model');
    },
  );
  expect(result).toEqual({ action: 'codex', effort: 'medium' });
  expect(events).toEqual(['model', 'THINKING', 'model']);
  for (const [index, name] of ['react', 'dispatch'].entries()) {
    expect(requests[index]).toMatchObject({
      store: false,
      parallel_tool_calls: false,
      tool_choice: { type: 'function', name },
      tools: [{ name }],
    });
  }
  expect(requests[0]).toMatchObject({
    input: [
      { role: expect.stringMatching(/^(system|developer)$/) },
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: JSON.stringify({
              chatType: 'group',
              messageType: 'text',
              text: current.instruction,
            }),
          },
        ],
      },
    ],
  });
});

test('F01 只有明确排除的非项目请求移交原处理器', async () => {
  const decision = await withResponderModel(
    (config) => runFeishuResponder(config, current, async () => {}),
    [
      [reactStep],
      [{ name: 'dispatch', input: { target: 'out_of_scope', effort: null } }],
    ],
  );
  expect(decision).toEqual({ action: 'local' });
});

test('F01 拒绝乱序、并行、越权参数、含混决定和模型故障，不重试', async () => {
  for (const steps of [
    [[dispatchStep]],
    [[reactStep, reactStep]],
    [[]],
    [408],
    [503],
    [[reactStep], [reactStep]],
    [[reactStep], [dispatchStep, dispatchStep]],
    [[reactStep], 503],
    ...[
      { target: 'codex', effort: 'medium', repository: 'caller-supplied' },
      { target: 'codex', effort: null },
      { target: 'unknown', effort: 'medium' },
      { target: 'uncertain', effort: null },
      { target: 'out_of_scope', effort: 'high' },
    ].map((input) => [[reactStep], [{ name: 'dispatch', input }]]),
  ]) {
    let attempts = 0;
    let reactions = 0;
    await expect(
      withResponderModel(
        (config) =>
          runFeishuResponder(config, current, async () => {
            reactions++;
          }),
        steps,
        () => {
          attempts++;
        },
      ),
    ).rejects.toThrow();
    expect(attempts).toBe(steps.length);
    expect(reactions).toBe(steps.length - 1);
  }
});

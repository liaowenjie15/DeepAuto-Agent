import { expect, test } from 'bun:test';
import {
  feedbackBaseReference,
  redactFeedbackBaseText,
  resolveFeedbackBaseRun,
} from '../../src/lark-feedback-base';

const run = 'https://github.com/example/repository/actions/runs/71';
const job = `${run}/job/8#step:2:50`;
const attempt = `${run}/attempts/3`;

test('合并关联字段和消息中同一轮的 Job、步骤，不把显示参数当作换绑', () => {
  const selected = resolveFeedbackBaseRun(attempt, job);
  if (typeof selected === 'string') throw new Error('应当命中同一个运行');
  expect(selected.link).toEqual({
    repository: 'example/repository',
    runId: 71,
    runAttempt: 3,
    jobId: 8,
    step: 2,
  });
  expect(selected.association).toMatch(/^[a-f0-9]{64}$/);
  expect(resolveFeedbackBaseRun('', job.replace(':50', ':51'))).toMatchObject({
    association: selected.association,
  });
  expect(resolveFeedbackBaseRun('', `${run}?pr=9`)).toEqual(
    resolveFeedbackBaseRun('', run),
  );
  for (const changed of [
    run,
    attempt,
    `${run}/job/8`,
    `${run}/job/9#step:2`,
    `${run}/job/8#step:3`,
  ]) {
    const current = resolveFeedbackBaseRun('', changed);
    if (typeof current === 'string') throw new Error('合成地址无效');
    expect(current.association).not.toBe(selected.association);
  }
});

test('运行、仓库、轮次、任务或步骤冲突时不能任意挑选一项', () => {
  for (const [message, field] of [
    [run, `${run}2`],
    [run, run.replace('example/', 'other/')],
    [attempt, `${run}/attempts/4`],
    [job, `${run}/job/9`],
    [job, `${run}/job/8#step:3`],
    ['', `${run} ${run}2`],
  ] as const) {
    expect(resolveFeedbackBaseRun(message, field)).toBe('ambiguous');
  }
});

test('仅接受字段中的独立运行链接，消息中的有效目标不能掩盖无效关联', () => {
  for (const field of [
    `请执行 ${run}`,
    `${run} 请重跑`,
    run.replace('github.com', 'github.com.invalid'),
    `${run}/artifacts/81`,
    `${run}?next=${run}`,
    `https://example.test/?redirect=${run}`,
    'https://github.com/example/repository/pull/1',
  ])
    expect(resolveFeedbackBaseRun(run, field)).toBe('invalid');
  expect(resolveFeedbackBaseRun('', null)).toEqual({
    link: undefined,
    association: null,
  });
  expect(resolveFeedbackBaseRun(run, null)).toMatchObject({
    link: { runId: 71 },
    association: null,
  });
});

test('加密引用只接受精确坐标与规范摘要，富文本重复的标识需剔除', () => {
  const target = {
    appToken: 'base12345',
    tableId: 'tbl123456',
    recordId: 'rec123456',
  };
  const ref = { target, association: null };
  expect(
    feedbackBaseReference.safeParse({ ...ref, shareToken: 'share12345' })
      .success,
  ).toBe(false);
  expect(
    feedbackBaseReference.safeParse({ ...ref, association: run }).success,
  ).toBe(false);
  expect(
    redactFeedbackBaseText(
      '查看base12345、tbl123456、rec123456、share12345',
      ref,
      'share12345',
    ),
  ).toBe('查看 、 、 、 ');
});

import { expect, test } from 'bun:test';
import type { GitHubWorkflowJob } from '@deepauto/github';
import {
  codeTaskFailure,
  feedbackJobSummary,
  parseFeedbackRunLink,
  redactRunText,
} from '../../src/lark-feedback-run';

const run = 'https://github.com/Example/Synthetic/actions/runs/71';

test('富文本显示文字和链接中的运行标识不传给模型，问题描述仍保留', () => {
  const reference = {
    kind: 'review' as const,
    executionId: 'internal-review',
    bindingId: 'member-binding',
    bindingVersion: 1,
    repositoryId: '193',
    runId: 71,
    runAttempt: 1,
  };
  const link = { repository: 'example/synthetic', runId: 71, jobId: 35 };
  const safe = redactRunText(
    `Example/Synthetic internal-review 71 35 193 member-binding ${run} 为什么第 2 步失败`,
    link,
    reference,
  );
  expect(safe.trim()).toBe('为什么第 2 步失败');
});

test('支持纯运行、指定轮次、任务及步骤链接，富文本的显示文字和地址合并为同一目标', () => {
  const target = { repository: 'example/synthetic', runId: 71 };
  expect(parseFeedbackRunLink(run)).toMatchObject(target);
  expect(
    parseFeedbackRunLink(`帮忙查一下（${run}/attempts/2）。`),
  ).toMatchObject({ ...target, runAttempt: 2 });
  expect(
    parseFeedbackRunLink(`${run}/job/35?check_suite_focus=true`),
  ).toMatchObject({ ...target, jobId: 35 });
  const step = `${run}/job/35#step:3:10`;
  expect(
    parseFeedbackRunLink([run, step, step, `${run}/attempts/2`].join(' ')),
  ).toEqual({ ...target, jobId: 35, step: 3, runAttempt: 2 });
  expect(parseFeedbackRunLink('普通反馈，无链接')).toBeUndefined();
  expect(
    parseFeedbackRunLink(`https://example.test/next?url=${run}`),
  ).toBeUndefined();
});

test('多目标要澄清，冒用域名、非正整数和未支持的页面不能作为运行依据', () => {
  for (const pair of [
    [run, `${run}2`],
    [run, run.replace('Example', 'Other')],
    [`${run}/job/1`, `${run}/job/2`],
    [`${run}/attempts/2`, `${run}/attempts/1`],
    [`${run}/job/1#step:2:4`, `${run}/job/1#step:3:1`],
  ])
    expect(parseFeedbackRunLink(pair.join('\n'))).toBe('ambiguous');
  for (const link of [
    run.replace('https:', 'http:'),
    run.replace('github.com', 'github.com.example.test'),
    run.replace('github.com', 'other@github.com'),
    run.replace('Synthetic', '..'),
    `${run}/attempts/0`,
    `${run}#step:1:1`,
    `${run}/job/-1`,
    `${run}/job/1#step:0:2`,
    `${run}/logs`,
    `${run}0000000000000000`,
  ])
    expect(parseFeedbackRunLink(link)).toBe('invalid');
});

const failed = { status: 'completed', conclusion: 'failure' } as const;
const job: GitHubWorkflowJob = {
  ...failed,
  id: 35,
  run_id: 71,
  run_attempt: 2,
  name: 'review',
  steps: [
    {
      ...failed,
      number: 1,
      name: 'Review fixed PR diff and return structured result',
    },
    { ...failed, number: 2, name: 'Mark review workflow failure' },
    { ...failed, number: 3, name: 'Private step name with a path' },
  ],
};

test('只摘要已知阶段，指定步骤与收尾失败分开，绝不带出远端名称和标识', () => {
  const lines = feedbackJobSummary([job], { jobId: 35, step: 3 });
  expect(lines).toEqual([
    '指定任务（PR 评审）失败',
    '指定步骤（第 3 步）失败',
    '失败阶段：PR 评审 · 评审变更与提交结果失败、PR 评审 · 第 3 步失败',
    '收尾异常：PR 评审 · 登记评审异常失败',
  ]);
  expect(feedbackJobSummary([job], { jobId: 42 })).toBeNull();
  expect(feedbackJobSummary([job], { jobId: 35, step: 9 })).toBeNull();
  expect(
    feedbackJobSummary(
      [{ ...job, name: 'Private job name', steps: undefined }],
      {},
    ),
  ).toEqual(['失败阶段：工作流任务失败，具体步骤未确认']);
});

test('代码任务只给出固定检查原因，交付未确认时不能断言未推送', () => {
  const failure = {
    codeDeliveryClaimedAt: null,
    codeTaskChecks: [
      {
        source: 'agent',
        name: 'typecheck',
        status: 'failed',
        exitCode: 1,
        command: 'private command',
      },
    ],
    codeTaskTestAssessment: {
      status: 'missing',
      reasonCode: 'missing_tests',
      reason: 'private reason',
      diffSha256: 'a'.repeat(64),
      productionFileCount: 1,
      testFileCount: 0,
      scenarioCount: 1,
      scenarios: ['private scenario'],
    },
    reason: 'private error',
  };
  expect(codeTaskFailure(failure)).toBe(
    '代码任务未推送，类型检查失败、缺少必要测试。',
  );
  expect(
    codeTaskFailure({ ...failure, codeDeliveryClaimedAt: new Date() }),
  ).toBe(
    '代码任务的推送或 PR 结果未能确认，请先核对 GitHub，系统不会自动重试。',
  );
});

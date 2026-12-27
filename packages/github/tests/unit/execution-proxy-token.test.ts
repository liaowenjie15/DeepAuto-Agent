import { expect, test } from 'bun:test';
import {
  issueExecutionProxyToken,
  verifyExecutionProxyToken,
} from '../../src/execution-proxy-token';

const secret = 'a-long-test-secret-that-is-at-least-thirty-two-characters';
const now = new Date('2026-10-21T00:00:00.000Z');

test('issues a short-lived token bound to one execution', async () => {
  const token = await issueExecutionProxyToken({
    executionId: 'execution-1',
    secret,
    now,
    expiresAt: new Date('2026-10-21T00:05:00.000Z'),
  });

  await expect(verifyExecutionProxyToken(token, secret, now)).resolves.toEqual({
    execution_id: 'execution-1',
  });
});

test('rejects an expired or differently signed execution proxy token', async () => {
  const token = await issueExecutionProxyToken({
    executionId: 'execution-1',
    secret,
    now,
    expiresAt: new Date('2026-10-21T00:05:00.000Z'),
  });

  await expect(
    verifyExecutionProxyToken(
      token,
      secret,
      new Date('2026-10-21T00:05:01.000Z'),
    ),
  ).rejects.toThrow();
  await expect(
    verifyExecutionProxyToken(token, `${secret}-different`, now),
  ).rejects.toThrow();
});

test('D04–D05 question sessions retain one binding and expire exactly at the deadline', async () => {
  const expiresAt = new Date(now.getTime() + 600_000);
  const run = { runId: '73', runAttempt: 1 };
  const input = { executionId: 'synthetic', now, expiresAt, secret };
  for (const smoke of [true, false]) {
    const token = await issueExecutionProxyToken({
      ...input,
      ...(smoke ? { smokeRun: run } : { feishuRun: run }),
    });
    const claims = await verifyExecutionProxyToken(
      token,
      secret,
      new Date(expiresAt.getTime() - 1),
    );
    expect(claims).toEqual({
      execution_id: 'synthetic',
      ...(smoke ? { smoke_run: run } : { feishu_run: run }),
    });
    await expect(
      verifyExecutionProxyToken(token, secret, expiresAt),
    ).rejects.toThrow();
  }
  await expect(
    issueExecutionProxyToken({
      ...input,
      smokeRun: run,
      feishuRun: run,
    }),
  ).rejects.toThrow('multiple workflow bindings');
});

test('飞书问答新版凭证必须同时绑定执行尝试和有效生成轮次', async () => {
  const input = {
    executionId: 'synthetic',
    now,
    secret,
    expiresAt: new Date(now.getTime() + 60_000),
  };
  const run = { runId: '73', runAttempt: 1 };
  for (const generation of [1, 2] as const) {
    const feishuRun = { ...run, attemptId: 'attempt', generation };
    const token = await issueExecutionProxyToken({ ...input, feishuRun });
    expect(await verifyExecutionProxyToken(token, secret, now)).toEqual({
      execution_id: input.executionId,
      feishu_run: feishuRun,
    });
  }
  for (const feishuRun of [
    { ...run, generation: 1 },
    { ...run, attemptId: 'attempt' },
    { ...run, attemptId: 'attempt', generation: 3 },
  ]) {
    await expect(
      issueExecutionProxyToken({ ...input, feishuRun }),
    ).rejects.toThrow();
  }
});

test('代码代理凭证只能绑定一次执行尝试与一个工作流运行', async () => {
  const input = {
    executionId: 'execution',
    now,
    secret,
    expiresAt: new Date(now.getTime() + 60_000),
  };
  const codeRun = { runId: '73', runAttempt: 2, attemptId: 'attempt' };
  const token = await issueExecutionProxyToken({ ...input, codeRun });
  expect(await verifyExecutionProxyToken(token, secret, now)).toEqual({
    execution_id: input.executionId,
    code_run: codeRun,
  });
  await expect(
    issueExecutionProxyToken({ ...input, codeRun, officeRun: codeRun }),
  ).rejects.toThrow('multiple workflow bindings');
  for (const change of [{ runId: '0' }, { runAttempt: 0 }, { attemptId: '' }])
    await expect(
      issueExecutionProxyToken({
        ...input,
        codeRun: { ...codeRun, ...change },
      }),
    ).rejects.toThrow();
});

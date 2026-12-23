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

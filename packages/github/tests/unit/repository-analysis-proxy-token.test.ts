import { expect, test } from 'bun:test';
import {
  issueExecutionProxyToken,
  verifyExecutionProxyToken,
} from '../../src/execution-proxy-token';
import {
  issueRepositoryAnalysisProxyToken,
  verifyRepositoryAnalysisProxyToken,
} from '../../src/repository-analysis-proxy-token';

const secret = 'analysis-test-secret-at-least-thirty-two-characters';
const now = new Date('2026-12-10T00:00:00Z');

test('分析代理会话将生成轮次与同一运行绑定', async () => {
  for (const generation of [1, 2] as const) {
    const token = await issueRepositoryAnalysisProxyToken({
      executionId: 'analysis',
      runId: 42n,
      runAttempt: 1,
      generation,
      secret,
      now,
      expiresAt: new Date(now.getTime() + 60_000),
    });
    expect(
      await verifyRepositoryAnalysisProxyToken(token, secret, now),
    ).toMatchObject({
      analysis_execution_id: 'analysis',
      run_id: '42',
      run_attempt: 1,
      generation,
    });
  }
});
test('analysis tokens bind capability, attempt and run and cannot authenticate to the ordinary proxy', async () => {
  const token = await issueRepositoryAnalysisProxyToken({
    executionId: 'analysis-1',
    runId: 42n,
    runAttempt: 2,
    secret,
    now,
    expiresAt: new Date(now.getTime() + 60_000),
  });
  expect(await verifyRepositoryAnalysisProxyToken(token, secret, now)).toEqual({
    analysis_execution_id: 'analysis-1',
    capability: 'repository.analyze.v1',
    run_id: '42',
    run_attempt: 2,
  });
  await expect(verifyExecutionProxyToken(token, secret, now)).rejects.toThrow();
  const ordinary = await issueExecutionProxyToken({
    executionId: 'analysis-1',
    secret,
    now,
    expiresAt: new Date(now.getTime() + 60_000),
  });
  await expect(
    verifyRepositoryAnalysisProxyToken(ordinary, secret, now),
  ).rejects.toThrow();
  await expect(
    verifyRepositoryAnalysisProxyToken(
      token,
      secret,
      new Date(now.getTime() + 61_000),
    ),
  ).rejects.toThrow();
});

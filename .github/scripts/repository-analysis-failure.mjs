// Trusted workflow-only safe close after image preparation/runner failure.
import { readFile } from 'node:fs/promises';
try {
  const bootstrap = JSON.parse(await readFile(`${process.env.RUNNER_TEMP}/deepauto-analysis-bootstrap.json`, 'utf8'));
  const gateway = process.env.DEEPAUTO_GATEWAY_URL?.replace(/\/$/, '');
  const execution = process.env.DEEPAUTO_ANALYSIS_EXECUTION_ID;
  if (!gateway?.startsWith('https://') || !/^[A-Za-z0-9_-]+$/.test(execution ?? '')) process.exit(1);
  const identity = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=deepauto-actions`, {
    headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }, signal: AbortSignal.timeout(10_000),
  });
  if (!identity.ok) process.exit(1);
  const { value } = await identity.json();
  await fetch(`${gateway}/github/actions/analyses/${execution}/callback`, {
    method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${value}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000), body: JSON.stringify({ version: 'repository-analysis-result.v1', status: 'failed',
      repository: bootstrap.request.repository, fixedCommit: bootstrap.request.commit, completedAt: new Date().toISOString(),
      safeSummary: '只读分析执行未完成，未交付可验证结论。', evidence: [], inspectedScope: [],
      uncoveredReasons: ['受信任执行环境准备或受控分析失败；未自动重试。'],
      usedBudget: { inputTokens: 0, outputTokens: 0, files: 0, sourceBytes: 0, toolCalls: 0 } }),
  });
} catch { /* Fail closed. Lease/remote cancellation reconciliation owns unknown states. */ }

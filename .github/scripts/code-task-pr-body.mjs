import { readFile, writeFile } from 'node:fs/promises';

const [postflightPath, outputPath, commitSha] = process.argv.slice(2);
if (!postflightPath || !outputPath || !/^[a-f0-9]{40}$/i.test(commitSha ?? '')) process.exit(1);
const postflight = JSON.parse(await readFile(postflightPath, 'utf8'));
const allowedStatuses = new Set(['passed', 'failed', 'not_run']);
const checks = Array.isArray(postflight.checks) ? postflight.checks : [];
const assessment = postflight.testAssessment;
const allowedAssessment = new Set(['tests_changed', 'not_needed', 'missing', 'not_assessed']);
if (!assessment || !allowedAssessment.has(assessment.status) ||
  checks.some((check) => !allowedStatuses.has(check.status) ||
    !/^[a-z_]{1,40}$/.test(check.name))) process.exit(1);
const lines = ['## DeepAuto 代码任务', '',
  `提交：${commitSha}`, '',
  '### Agent 测试判断',
  `状态：${assessment.status}。测试文件改动 ${assessment.testFileCount} 个；生产文件改动 ${assessment.productionFileCount} 个。`,
  ...(assessment.reason ? [`说明：${assessment.reason}`] : []),
  ...assessment.scenarios.map((scenario) => `- 测试场景：${scenario}`),
  '', '### 实际本地检查',
  ...checks.map((check) => `- ${check.name}：${check.status}；命令 ${check.command}${Number.isInteger(check.exitCode) ? `，退出码 ${check.exitCode}` : ''}${check.reasonCode ? `，原因 ${check.reasonCode}` : ''}`),
  '', '### 独立 PR CI',
  `提交 ${commitSha} 的 CI 在本 PR 创建时尚未运行。当前状态请以该提交的 GitHub Checks 为准。`,
  '', 'Agent 判断、本地检查与独立 CI 是不同来源。'];
await writeFile(outputPath, lines.join('\n') + '\n', { mode: 0o600 });

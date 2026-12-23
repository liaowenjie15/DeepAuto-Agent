import { expect, test } from 'bun:test';
import {
  isGitHubAutomationRequest,
  parseGitHubAutomationTarget,
} from '../../src/github-automation-target';

const repository = 'liaowenjie15/DeepAuto-Agent';

test('routes natural-language repository actions with a GitHub target', () => {
  const repositoryUrl = `https://github.com/${repository}`;
  const prUrl = `${repositoryUrl}/pull/7`;
  for (const instruction of [
    `${prUrl} 帮我修一下 CI`,
    `${prUrl} 修一下 CI，不要修改接口`,
    `${prUrl} 按上面的反馈改一下`,
    `请审查 ${prUrl} 并给出建议`,
    `${repositoryUrl} 为登录页增加密码显示切换，创建 PR`,
  ]) {
    expect(isGitHubAutomationRequest(instruction)).toBe(true);
  }
});

test('parses one first-phase pull request target with natural language', () => {
  expect(
    parseGitHubAutomationTarget(
      `请审查 https://github.com/${repository}/pull/23 并给出建议`,
      repository,
    ),
  ).toEqual({
    ok: true,
    target: {
      kind: 'PULL_REQUEST',
      repository,
      pullRequestNumber: 23,
      instruction: '请审查 并给出建议',
    },
  });
});

test('rejects missing, ambiguous, external, and target-only requests', () => {
  expect(parseGitHubAutomationTarget('请修一下', repository)).toEqual({
    ok: false,
    reason: 'missing_url',
  });
  expect(
    parseGitHubAutomationTarget(
      `https://github.com/${repository}/pull/1 https://github.com/${repository}/pull/2 修复`,
      repository,
    ),
  ).toEqual({ ok: false, reason: 'ambiguous_url' });
  expect(
    parseGitHubAutomationTarget(
      'https://github.com/other/repository 修复',
      repository,
    ),
  ).toEqual({ ok: false, reason: 'wrong_repository' });
  expect(
    parseGitHubAutomationTarget(`https://github.com/${repository}`, repository),
  ).toEqual({ ok: false, reason: 'missing_instruction' });
  expect(
    parseGitHubAutomationTarget(
      `请修复这个 PR，参考 https://github.com/${repository}/pull/9`,
      repository,
    ),
  ).toEqual({ ok: false, reason: 'missing_url' });
});

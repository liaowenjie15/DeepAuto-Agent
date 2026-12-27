import { expect, test } from 'bun:test';
import {
  codeReplyTarget,
  isGitHubAutomationRequest,
  isGitHubDevelopmentRequest,
  isSeparateGitHubRequest,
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

test('只有明确开发意图和单一合法目标才进入代码交付', () => {
  const repo = 'sample/project';
  const url = 'https://github.com/' + repo;
  for (const text of [
    '修复登录问题',
    '新增深色模式',
    '帮我改一下 CI',
    '为按钮增加加载状态，创建 PR',
  ]) {
    expect(isGitHubDevelopmentRequest(url + ' ' + text)).toBe(true);
  }
  for (const text of [
    '请审查这个 PR',
    '修复了吗',
    '修改方案是什么',
    '修改登录页，只分析',
    '修改登录页，不要提交',
    '修改 PR #2',
    'approve',
    '修复示例',
    '修复这个问题，本轮不执行代码的修改',
    '修复登录失败，先不修改代码',
    '修复测试，不推送',
  ]) {
    expect(isGitHubDevelopmentRequest(url + ' ' + text)).toBe(false);
  }
  expect(isSeparateGitHubRequest(url + '/pull/7 请审查代码')).toBe(true);
  expect(codeReplyTarget('<' + url + '/pull/7>，再补对应测试', repo)).toEqual({
    repository: repo,
    pullRequestNumber: 7,
    instruction: '再补对应测试',
  });
  expect(codeReplyTarget(url + ' 不改接口', repo)).toEqual({
    repository: repo,
    pullRequestNumber: null,
    instruction: '不改接口',
  });
  expect(codeReplyTarget(url + '/pull/7 ' + url + '/pull/8 修复', repo)).toBe(
    'invalid',
  );
  expect(codeReplyTarget('换到另一个仓库', repo)).toBe('invalid');
  expect(codeReplyTarget('改到 dev 分支', repo)).toBe('invalid');
  expect(codeReplyTarget(url + '/tree/dev 修复', repo)).toBe('invalid');
  expect(codeReplyTarget(url + '/actions/runs/12', repo)).toBeUndefined();
  expect(codeReplyTarget('PR #7 补上对应的测试', repo)).toEqual({
    repository: repo,
    pullRequestNumber: 7,
    instruction: '补上对应的测试',
  });
  expect(
    codeReplyTarget('https://github.com/example/other 再改一下', repo),
  ).toBe('invalid');
  expect(
    parseGitHubAutomationTarget(url + '/pull/9007199254740992 修复', repo).ok,
  ).toBe(false);
});

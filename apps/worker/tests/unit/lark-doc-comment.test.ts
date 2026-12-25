import { expect, test } from 'bun:test';
import {
  chooseCommentRepository,
  isCommentCodeRequest,
  isProductProposal,
} from '../../src/lark-doc-intent';
import { selectMergeOwner } from '../../src/pr-merge-owner';
import { finalCard } from '../../src/pr-merge-runtime';

const first = { repositoryId: '1', repository: 'example/one' };
const second = { repositoryId: '2', repository: 'example/two' };
test('只在唯一仓库时自动选择，明确目标优先，多仓私聊选择不能覆盖已有 PR', () => {
  const question = '请修复筛选代码';
  expect(chooseCommentRepository(question, [], null)).toEqual({ kind: 'deny' });
  expect(chooseCommentRepository(question, [first], null)).toEqual({
    kind: 'target',
    ...first,
    number: null,
  });
  expect(chooseCommentRepository(question, [first, second], null)).toEqual({
    kind: 'ask',
  });
  expect(
    chooseCommentRepository(question, [first, second], second.repository),
  ).toEqual({ kind: 'target', ...second, number: null });
  const explicit = '请修复 https://github.com/example/one/pull/7';
  expect(chooseCommentRepository(explicit, [first, second], null)).toEqual({
    kind: 'target',
    ...first,
    number: 7,
  });
  for (const text of [
    explicit + ' https://github.com/example/two',
    '修改这个 PR',
    '修复 PR #7',
    '修改 https://github.com/example/one/issues/7',
    '修复 https://github.com/other/repo',
  ]) {
    expect(chooseCommentRepository(text, [first], null)).toEqual({
      kind: 'deny',
    });
  }
  expect(
    chooseCommentRepository(explicit, [first, second], second.repository),
  ).toEqual({ kind: 'deny' });
});

test('咨询与明确只读不产生可执行计划，修复不据此认定为产品提出人', () => {
  expect(isCommentCodeRequest('如何修复这个问题？')).toBe(false);
  expect(isCommentCodeRequest('只分析，不要修改代码')).toBe(false);
  expect(isCommentCodeRequest('请把默认态改为关闭')).toBe(true);
  expect(isProductProposal('请把默认态改为关闭')).toBe(true);
  expect(isProductProposal('修复页面按钮故障')).toBe(false);
  expect(isProductProposal('转述同事建议，请把页面按钮改为蓝色')).toBe(false);
});

test('明确负责人、产品提出人、任务、模块和兜底按顺序解析，模块冲突不猜测', () => {
  const input = {
    repository: 'example/one',
    number: 7,
    paths: ['src/main.ts'],
    taskKey: 'task',
    proposerId: 'author',
  };
  const rules = [
    { kind: 'EXPLICIT' as const, key: 'example/one#7', memberId: 'assigned' },
    { kind: 'TASK' as const, key: 'task', memberId: 'taskOwner' },
    {
      kind: 'MODULE' as const,
      key: 'example/one/src',
      memberId: 'moduleOwner',
    },
    { kind: 'DEFAULT' as const, key: '*', memberId: 'fallback' },
  ];
  expect(selectMergeOwner(input, rules)?.memberId).toBe('assigned');
  expect(selectMergeOwner(input, rules.slice(1))?.memberId).toBe('author');
  const bug = { ...input, proposerId: null };
  expect(selectMergeOwner(bug, rules.slice(1))?.memberId).toBe('taskOwner');
  expect(selectMergeOwner(bug, rules.slice(2))?.memberId).toBe('moduleOwner');
  expect(selectMergeOwner(bug, rules.slice(3))?.memberId).toBe('fallback');
  expect(
    selectMergeOwner({ ...bug, paths: ['src/main.ts', 'lib/main.ts'] }, [
      ...rules.slice(2),
      { kind: 'MODULE', key: 'example/one/lib', memberId: 'other' },
    ]),
  ).toBeNull();
  expect(selectMergeOwner(bug, [])).toBeNull();
});

test('受理状态不报告成功，分支清理不确定仍保留已确认的合并结论', () => {
  expect(finalCard('ACCEPTED', 'SKIPPED')).toBeNull();
  expect(finalCard('UNKNOWN', 'SKIPPED')?.status).toBe('warning');
  expect(finalCard('MERGED', 'UNKNOWN')?.status).toBe('success');
  expect(finalCard('MERGED', 'UNKNOWN')?.text).toContain('待核对');
});

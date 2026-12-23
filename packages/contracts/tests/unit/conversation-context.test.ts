import { expect, test } from 'bun:test';
import {
  classifyConversationSource,
  classifyWorkConstraints,
  conversationPlanDraftSchema,
  conversationWorkStateSchema,
  renderConversationPlan,
} from '../../src/conversation-context';

test('private resource rounds are provenance-bound, never reusable code-plan input', () => {
  for (const text of [
    '阅读 https://example.feishu.cn/docx/doc123456 并制定代码方案',
    '根据刚才文档实现功能',
    '按刚才总结的内容改代码',
    '读取 app_token=private-base',
  ]) {
    expect(classifyConversationSource(text)).toBe('RESOURCE_BOUND');
  }
  expect(classifyConversationSource('先分析代码方案，不修改接口')).toBe(
    'WORK_STATE',
  );
  expect(classifyConversationSource('你好')).toBe('UNCLASSIFIED');
});

test('only bounded work-state fields and explicit restrictions survive a turn', () => {
  expect(
    classifyWorkConstraints('不改接口，不新增依赖，只做步骤一，禁止修改代码'),
  ).toEqual([
    'NO_INTERFACE_CHANGES',
    'NO_NEW_DEPENDENCIES',
    'STEP_ONE_ONLY',
    'READ_ONLY_REQUEST',
  ]);
  expect(
    conversationWorkStateSchema.safeParse({
      schemaVersion: 1,
      constraints: [],
      analysisOnly: true,
      history: 'raw body',
    }).success,
  ).toBe(false);
  expect(
    conversationPlanDraftSchema.safeParse({
      objective: 'x'.repeat(241),
      steps: ['a'],
      exclusions: [],
    }).success,
  ).toBe(false);
});

test('server-rendered plans disclose evidence limits and require the public version', () => {
  const text = renderConversationPlan(
    { objective: '优化列表', steps: ['去除重复请求'], exclusions: [] },
    ['NO_INTERFACE_CHANGES'],
    {
      publicId: `P_${'a'.repeat(32)}`,
      version: 2,
      expiresAt: new Date('2026-12-09T12:00:00Z'),
      repository: 'deepauto/test',
      baseRef: 'main',
      baseSha: 'b'.repeat(40),
    },
  );
  expect(text).toContain('尚未检查仓库源码');
  expect(text).toContain('不修改接口');
  expect(text).toContain(`/execute P_${'a'.repeat(32)}`);
});

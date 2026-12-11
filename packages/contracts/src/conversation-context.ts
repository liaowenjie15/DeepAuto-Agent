import { z } from 'zod';

export const conversationPolicyVersion = 'conversation-plan.v1';
export const planPublicIdPattern = /^P_[a-f0-9]{32}$/;
export const conversationConstraintSchema = z.enum([
  'NO_INTERFACE_CHANGES',
  'NO_BACKEND_CHANGES',
  'NO_NEW_DEPENDENCIES',
  'KEEP_EXISTING_BEHAVIOR',
  'STEP_ONE_ONLY',
  'NO_CACHE_CHANGES',
  'READ_ONLY_REQUEST',
]);
export type ConversationConstraint = z.infer<
  typeof conversationConstraintSchema
>;
export const constraintLabels: Record<ConversationConstraint, string> = {
  NO_INTERFACE_CHANGES: '不修改接口',
  NO_BACKEND_CHANGES: '不修改后端',
  NO_NEW_DEPENDENCIES: '不新增依赖',
  KEEP_EXISTING_BEHAVIOR: '保持其他现有行为',
  STEP_ONE_ONLY: '只执行步骤一',
  NO_CACHE_CHANGES: '不做缓存改造',
  READ_ONLY_REQUEST: '禁止修改代码，仅允许分析；需要更改此约束请重置讨论',
};
export const conversationWorkStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  constraints: z.array(conversationConstraintSchema).max(7),
  analysisOnly: z.boolean(),
  exclusions: z.array(z.string().trim().min(1).max(120)).max(6).default([]),
});
export const conversationPlanDraftSchema = z.strictObject({
  objective: z.string().trim().min(1).max(240),
  steps: z.array(z.string().trim().min(1).max(240)).min(1).max(6),
  exclusions: z.array(z.string().trim().min(1).max(120)).max(6),
});
export type ConversationPlanDraft = z.infer<typeof conversationPlanDraftSchema>;
export type ConversationWorkState = z.infer<typeof conversationWorkStateSchema>;
export type ConversationSource =
  | 'WORK_STATE'
  | 'RESOURCE_BOUND'
  | 'UNCLASSIFIED';

// This is a provenance gate, not a claim that regex can redact private content.
// Resource turns never enter the planning model or persist its output as memory.
export function classifyConversationSource(text: string): ConversationSource {
  if (
    /https?:\/\/|document[_\s-]?id|app[_\s-]?token|\b(?:doc|dox|tbl)[A-Za-z0-9_-]{5,}|文档|多维表格|知识库|上轮资源|刚才.*(?:内容|总结)|上一轮.*(?:内容|总结)/i.test(
      text,
    )
  )
    return 'RESOURCE_BOUND';
  if (
    /方案|计划|代码|接口|后端|缓存|依赖|步骤|保持原样|修复|修改|实现|优化|调整|功能|前端|页面|组件|按.*(?:做|执行)|执行吧|implement|code|plan|bug/i.test(
      text,
    )
  )
    return 'WORK_STATE';
  return 'UNCLASSIFIED';
}

export function classifyWorkConstraints(
  text: string,
): ConversationConstraint[] {
  const constraints: ConversationConstraint[] = [];
  if (/不改接口|不修改接口|不要.{0,4}接口/.test(text))
    constraints.push('NO_INTERFACE_CHANGES');
  if (/不改后端|不修改后端|不要.{0,4}后端/.test(text))
    constraints.push('NO_BACKEND_CHANGES');
  if (/不新增依赖|不添加依赖|不要.{0,4}依赖/.test(text))
    constraints.push('NO_NEW_DEPENDENCIES');
  if (/保持原样|其他.{0,6}保持|不改变现有行为/.test(text))
    constraints.push('KEEP_EXISTING_BEHAVIOR');
  if (/只.{0,4}步骤一|先.{0,4}步骤一|只.{0,4}第一步/.test(text))
    constraints.push('STEP_ONE_ONLY');
  if (/不做缓存|不改缓存|不要缓存/.test(text))
    constraints.push('NO_CACHE_CHANGES');
  if (/禁止修改代码|不允许修改代码|始终只读|永久只读/.test(text))
    constraints.push('READ_ONLY_REQUEST');
  return constraints;
}

export function renderConversationPlan(
  draft: ConversationPlanDraft,
  constraints: ConversationConstraint[],
  metadata: {
    publicId: string;
    version: number;
    expiresAt: Date;
    repository: string;
    baseRef: string;
    baseSha: string;
  },
): string {
  return (
    `需求方案 ${metadata.publicId}（版本 ${metadata.version}；尚未检查仓库源码）\n` +
    `目标：${draft.objective}\n${draft.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}\n` +
    `排除项：${[...constraints.map((item) => constraintLabels[item]), ...draft.exclusions].join('；') || '无新增排除项'}\n` +
    `仓库：${metadata.repository}；基准：${metadata.baseRef}@${metadata.baseSha.slice(0, 12)}\n` +
    `有效期至 ${metadata.expiresAt.toISOString()}。当前仅讨论，未创建代码任务。\n` +
    `确认执行请发送 /execute ${metadata.publicId}；修改方案会使此版本失效；/plan reset 重置讨论。`
  );
}

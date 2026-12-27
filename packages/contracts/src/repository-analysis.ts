import { z } from 'zod';

export const repositoryAnalysisBudgetTierSchema = z.enum([
  'low',
  'medium',
  'high',
]);
export type RepositoryAnalysisBudgetTier = z.infer<
  typeof repositoryAnalysisBudgetTierSchema
>;

export const repositoryAnalysisBudgetSchema = z.object({
  tier: repositoryAnalysisBudgetTierSchema,
  timeoutSeconds: z.number().int().positive(),
  maxInputTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  maxFiles: z.number().int().positive(),
  maxSourceBytes: z.number().int().positive(),
  maxToolCalls: z.number().int().positive(),
  softThreshold: z.number().min(0.5).max(0.95),
  policyVersion: z.string().trim().min(1),
});
export type RepositoryAnalysisBudget = z.infer<
  typeof repositoryAnalysisBudgetSchema
>;

export const repositoryAnalysisCapabilitySchema = z.object({
  id: z.literal('repository.analyze.v1'),
  allowedSources: z.array(z.literal('feishu')).min(1),
  repositoryAllowlist: z.literal('workspace-enabled'),
  executor: z.literal('github-actions-codex'),
  workflow: z.literal('deepauto-analyze.yml'),
  workflowPath: z.literal('.github/workflows/deepauto-analyze.yml'),
  workflowRef: z.literal('main'),
  promptAdapter: z.literal('gateway-analysis-bootstrap-v1'),
  toolProfile: z.literal('codex-repository-read-only-analysis'),
  sandbox: z.literal('read-only'),
  allowsAdditionalWritableDirectories: z.literal(false),
  usesUserConfig: z.literal(false),
  persistsSession: z.literal(false),
  maximumDurationMinutes: z.number().int().positive().max(60),
  writePolicy: z.literal('none'),
  validationTargets: z.array(z.literal('verify:targets')).min(1),
  callbackSchema: z.literal('repository-analysis-result.v1'),
  owner: z.string().trim().min(1),
  risk: z.literal('high'),
  securityReview: z.literal('required'),
});
export type RepositoryAnalysisCapability = z.infer<
  typeof repositoryAnalysisCapabilitySchema
>;

export const repositoryAnalysisEvidenceSchema = z.object({
  path: z.string().trim().min(1).max(512),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  reason: z.string().trim().min(1).max(1_000),
});
export type RepositoryAnalysisEvidence = z.infer<
  typeof repositoryAnalysisEvidenceSchema
>;

export const repositoryAnalysisSupplementVersion = 1;
export const repositoryAnalysisGenerationSchema = z.union([
  z.literal(1),
  z.literal(2),
]);
export type RepositoryAnalysisGeneration = z.infer<
  typeof repositoryAnalysisGenerationSchema
>;

export const repositoryAnalysisResultSchema = z
  .object({
    version: z.literal('repository-analysis-result.v1'),
    status: z.enum(['completed', 'incomplete', 'failed']),
    safeSummary: z.string().trim().min(1).max(4_000),
    evidence: z.array(repositoryAnalysisEvidenceSchema).max(100),
    inspectedScope: z.array(z.string().trim().min(1).max(512)).max(600),
    uncoveredReasons: z.array(z.string().trim().min(1).max(1_000)).max(50),
    repository: z
      .string()
      .trim()
      .regex(/^[^/\s]+\/[^/\s]+$/),
    fixedCommit: z.string().regex(/^[a-f0-9]{40}$/i),
    completedAt: z.iso.datetime(),
    usedBudget: z.object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
      files: z.number().int().nonnegative(),
      sourceBytes: z.number().int().nonnegative(),
      toolCalls: z.number().int().nonnegative(),
    }),
  })
  .superRefine((value, context) => {
    if (value.status === 'completed' && value.evidence.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['evidence'],
        message: 'Completed repository analysis requires evidence',
      });
    }
    if (value.status === 'incomplete' && value.uncoveredReasons.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['uncoveredReasons'],
        message: 'Incomplete analysis requires remaining scope',
      });
    }
    for (const evidence of value.evidence) {
      if (evidence.endLine < evidence.startLine) {
        context.addIssue({
          code: 'custom',
          path: ['evidence'],
          message: 'Evidence line range is invalid',
        });
      }
    }
  });
// 轮次只属于受信工作流回调，不写入报告或续接检查点。
export const repositoryAnalysisCallbackSchema =
  repositoryAnalysisResultSchema.safeExtend({
    generation: repositoryAnalysisGenerationSchema.optional(),
  });
export type RepositoryAnalysisResult = z.infer<
  typeof repositoryAnalysisResultSchema
>;

export const repositoryAnalysisCheckpointSchema = z.object({
  version: z.literal('repository-analysis-checkpoint.v1'),
  repository: z
    .string()
    .trim()
    .regex(/^[^/\s]+\/[^/\s]+$/),
  fixedCommit: z.string().regex(/^[a-f0-9]{40}$/i),
  question: z.string().trim().min(1).max(8_000),
  safeSummary: z.string().trim().min(1).max(4_000),
  visitedPathHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(600),
  inspectedScope: z.array(z.string().trim().min(1).max(512)).max(600),
  evidence: z.array(repositoryAnalysisEvidenceSchema).max(100),
  uncoveredReasons: z.array(z.string().trim().min(1).max(1_000)).max(50),
  usedBudget: z.object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    files: z.number().int().nonnegative(),
    sourceBytes: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
  }),
});
export type RepositoryAnalysisCheckpoint = z.infer<
  typeof repositoryAnalysisCheckpointSchema
>;

export const repositoryAnalysisRequestSchema = z.object({
  question: z.string().trim().min(1).max(8_000),
  repositoryId: z.string().trim().min(1),
  repository: z
    .string()
    .trim()
    .regex(/^[^/\s]+\/[^/\s]+$/),
  ref: z.literal('main'),
  commit: z.string().regex(/^[a-f0-9]{40}$/i),
  budget: repositoryAnalysisBudgetSchema,
});
export type RepositoryAnalysisRequest = z.infer<
  typeof repositoryAnalysisRequestSchema
>;

export const repositoryAnalysisBudgetDefaults: Record<
  RepositoryAnalysisBudgetTier,
  RepositoryAnalysisBudget
> = {
  low: {
    tier: 'low',
    timeoutSeconds: 180,
    maxInputTokens: 20_000,
    maxOutputTokens: 4_000,
    maxFiles: 20,
    maxSourceBytes: 256 * 1024,
    maxToolCalls: 20,
    softThreshold: 0.8,
    policyVersion: 'repository-analysis-budget.v1',
  },
  medium: {
    tier: 'medium',
    timeoutSeconds: 600,
    maxInputTokens: 80_000,
    maxOutputTokens: 12_000,
    maxFiles: 80,
    maxSourceBytes: 1024 * 1024,
    maxToolCalls: 80,
    softThreshold: 0.8,
    policyVersion: 'repository-analysis-budget.v1',
  },
  high: {
    tier: 'high',
    timeoutSeconds: 1_500,
    maxInputTokens: 200_000,
    maxOutputTokens: 20_000,
    maxFiles: 200,
    maxSourceBytes: 3 * 1024 * 1024,
    maxToolCalls: 200,
    softThreshold: 0.8,
    policyVersion: 'repository-analysis-budget.v1',
  },
};

export function budgetForRepositoryQuestion(
  question: string,
): RepositoryAnalysisBudget {
  const normalized = question.toLowerCase();
  if (
    /(bug|缺陷|修复|调用链|流程|跨文件)/iu.test(normalized) &&
    !/(整个|全面|重构|迁移|架构|跨模块)/u.test(normalized)
  )
    return repositoryAnalysisBudgetDefaults.medium;
  if (
    normalized.length <= 180 &&
    !/(整个|全部|全面|重构|迁移|所有|架构|跨模块)/u.test(normalized)
  ) {
    return repositoryAnalysisBudgetDefaults.low;
  }
  if (/(整个|全部|全面|重构|迁移|所有|架构|跨模块)/u.test(normalized)) {
    return repositoryAnalysisBudgetDefaults.high;
  }
  return repositoryAnalysisBudgetDefaults.medium;
}

// Exact server policy; a caller cannot enlarge one dimension under a known tier.
export function isCurrentRepositoryAnalysisBudget(
  input: unknown,
): input is RepositoryAnalysisBudget {
  const parsed = repositoryAnalysisBudgetSchema.safeParse(input);
  if (!parsed.success) return false;
  const policy = repositoryAnalysisBudgetDefaults[parsed.data.tier];
  return Object.entries(policy).every(
    ([key, value]) =>
      parsed.data[key as keyof RepositoryAnalysisBudget] === value,
  );
}
export const repositoryAnalysisAdmissionLimits = {
  actorConcurrent: 1,
  workspaceConcurrent: 3,
  dailyTasks: 30,
  dailyInputTokens: 600_000,
  dailyOutputTokens: 60_000,
  chainSegments: 3,
  chainInputTokens: 400_000,
  chainOutputTokens: 40_000,
  chainFiles: 400,
  chainSourceBytes: 6 * 1024 * 1024,
  chainToolCalls: 400,
  chainTimeoutSeconds: 3_000,
  modelCalls: 20,
} as const;

export function assessRepositoryQuestion(question: string): {
  taskType: 'metadata' | 'analysis' | 'change';
  tier: RepositoryAnalysisBudgetTier;
  reason: string;
  expectedScope: 'metadata' | 'local' | 'cross-module';
  uncertain: boolean;
} {
  const metadata = /^(?:PR编号|最近.*PR)/i.test(question.trim());
  if (metadata)
    return {
      taskType: 'metadata',
      tier: 'low',
      reason: '限定仓库的一页元数据查询',
      expectedScope: 'metadata',
      uncertain: false,
    };
  const tier = budgetForRepositoryQuestion(question).tier;
  return {
    taskType: /修复|修改|实现|重构|迁移|fix|implement|refactor/i.test(question)
      ? 'change'
      : 'analysis',
    tier,
    reason:
      tier === 'high'
        ? '问题涉及仓库整体或跨模块范围'
        : tier === 'medium'
          ? '问题可能涉及调用链或缺陷定位'
          : '问题初估为局部静态分析',
    expectedScope: tier === 'high' ? 'cross-module' : 'local',
    uncertain: true,
  };
}

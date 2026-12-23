import { expect, test } from 'bun:test';
import {
  createExecutionCapabilitySnapshot,
  executionCapabilitySnapshotSchema,
  resolveExecutionCapability,
} from '../../src/capability-registry';
import {
  budgetForRepositoryQuestion,
  isCurrentRepositoryAnalysisBudget,
  repositoryAnalysisBudgetDefaults,
  repositoryAnalysisResultSchema,
} from '../../src/repository-analysis';

test('classifies scope before falling back to question length', () => {
  expect(budgetForRepositoryQuestion('跨模块分析').tier).toBe('high');
  expect(budgetForRepositoryQuestion('定位这个 bug 的调用链').tier).toBe(
    'medium',
  );
  expect(budgetForRepositoryQuestion('这个函数的作用').tier).toBe('low');
});
test('a known tier cannot carry enlarged individual limits', () => {
  expect(
    isCurrentRepositoryAnalysisBudget(repositoryAnalysisBudgetDefaults.low),
  ).toBe(true);
  expect(
    isCurrentRepositoryAnalysisBudget({
      ...repositoryAnalysisBudgetDefaults.low,
      maxFiles: 201,
    }),
  ).toBe(false);
});
test('read-only capability preserves the independent modification capability', () => {
  const analysis = resolveExecutionCapability('repository.analyze.v1');
  const change = resolveExecutionCapability('repository.change-pr.v1');
  expect(analysis.writePolicy).toBe('none');
  expect(change.writePolicy).toBe('pull-request-only');
  const snapshot = createExecutionCapabilitySnapshot(analysis);
  expect(
    executionCapabilitySnapshotSchema.safeParse({
      ...snapshot,
      policy: { ...analysis, sandbox: 'workspace-write' },
    }).success,
  ).toBe(false);
});
test('completed results need evidence, incomplete results need remaining scope', () => {
  const result = {
    version: 'repository-analysis-result.v1',
    status: 'completed',
    safeSummary: 'limited finding',
    evidence: [],
    inspectedScope: [],
    uncoveredReasons: [],
    repository: 'owner/repo',
    fixedCommit: 'a'.repeat(40),
    completedAt: new Date().toISOString(),
    usedBudget: {
      inputTokens: 1,
      outputTokens: 1,
      files: 0,
      sourceBytes: 0,
      toolCalls: 0,
    },
  };
  expect(repositoryAnalysisResultSchema.safeParse(result).success).toBe(false);
  expect(
    repositoryAnalysisResultSchema.safeParse({
      ...result,
      status: 'incomplete',
    }).success,
  ).toBe(false);
  expect(
    repositoryAnalysisResultSchema.safeParse({
      ...result,
      status: 'incomplete',
      uncoveredReasons: ['budget'],
    }).success,
  ).toBe(true);
});

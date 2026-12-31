// 各工作流独立的版本预期，增加能力时不得改写既有策略摘要。
// No imports from the registry, the resolver or the worker under test.
export const executionMatrix = [
  {
    id: 'codex.smoke.v1',
    sources: ['internal'],
    kind: null,
    workflow: 'codex.yml',
    title: 'DeepAuto Codex smoke',
    audience: 'deepauto-codex-smoke-v1',
    minutes: 10,
    callbackMinutes: 17,
    callback: 'codex-smoke-result.v1',
    sandbox: 'read-only',
    write: 'none',
    policyHash:
      '4cf5102bb13335afeabb25fbec7978a6cce710e38914608ce50ebd82f5ff1801',
  },
  {
    id: 'codex.feishu-qa.v1',
    sources: ['feishu'],
    kind: 'CODEX_FEISHU_QA',
    workflow: 'deepauto-feishu-codex.yml',
    title: 'DeepAuto Feishu Codex',
    audience: 'deepauto-codex-feishu-v1',
    minutes: 10,
    callbackMinutes: 17,
    callback: 'codex-feishu-result.v1',
    sandbox: 'read-only',
    write: 'none',
    policyHash:
      '4f6a2d00ac0eeaec37805a2900c13d7dcd8ece83b9945afc7c7f359bd8dbe4a7',
  },
  {
    id: 'codex.feishu-office.v1',
    sources: ['feishu'],
    kind: 'CODEX_FEISHU_OFFICE',
    workflow: 'deepauto-feishu-office.yml',
    title: 'DeepAuto Feishu Office',
    audience: 'deepauto-codex-feishu-office-v1',
    minutes: 10,
    callbackMinutes: 17,
    callback: 'codex-feishu-office-result.v1',
    sandbox: 'read-only',
    write: 'gateway-feishu-office',
    policyHash:
      '97ed2e0897d75d75852aa93b3b49323a2bed1b131e5f5e698f7afb4cff12da83',
  },
  {
    id: 'repository.analyze.v1',
    sources: ['feishu'],
    kind: 'REPOSITORY_ANALYSIS',
    workflow: 'deepauto-analyze.yml',
    title: 'DeepAuto analysis',
    audience: 'deepauto-actions',
    minutes: 35,
    callbackMinutes: 62,
    callback: 'repository-analysis-result.v1',
    sandbox: 'read-only',
    write: 'none',
    policyHash:
      'd2b9848c16efe31816f2a00bbdbd2981fc03323c0e02b3ce186b5a48e6fe3595',
  },
  {
    id: 'repository.change-pr.v1',
    sources: ['github', 'feishu'],
    kind: null,
    workflow: 'deepauto-execute.yml',
    title: 'DeepAuto execution',
    audience: 'deepauto-actions',
    minutes: 45,
    callbackMinutes: 62,
    callback: 'execution-result.v1',
    sandbox: 'workspace-write',
    write: 'pull-request-only',
    policyHash:
      '6ef2b96ff701a3aeaaf49b20bc9b21bcd60f90e2a1b6e4ad5f81653c3d64c332',
  },
  {
    id: 'codex.feishu-agent.v1',
    sources: ['feishu'],
    kind: 'CODEX_FEISHU_QA',
    workflow: 'deepauto-feishu-agent.yml',
    title: 'DeepAuto Feishu Agent',
    audience: 'deepauto-codex-feishu-agent-v1',
    minutes: 10,
    callbackMinutes: 17,
    callback: 'codex-feishu-agent-result.v1',
    sandbox: 'read-only',
    write: 'none',
    policyHash:
      '5180d3c6e97c9483cb96a6a49df3a25cf11995d163ab3613c8c3f34ca57ee115',
  },
  {
    id: 'codex.feishu-native.v1',
    sources: ['feishu'],
    kind: 'CODEX_FEISHU_QA',
    workflow: 'deepauto-feishu-native.yml',
    title: 'DeepAuto Feishu Native',
    audience: 'deepauto-codex-feishu-native-v1',
    minutes: 90,
    callbackMinutes: 97,
    callback: 'codex-feishu-native-result.v1',
    sandbox: 'docker',
    write: 'runner-feishu-receipt',
    policyHash:
      '787485835730b7d3642b236cc34cbf770c88ebd06b0c35b269afa4ed7e4e44b0',
  },
  {
    id: 'codex.feishu-native.v2',
    sources: ['feishu'],
    kind: 'CODEX_FEISHU_QA',
    workflow: 'deepauto-feishu-native-v2.yml',
    title: 'DeepAuto Feishu Native v2',
    audience: 'deepauto-codex-feishu-native-v2',
    minutes: 90,
    callbackMinutes: 97,
    callback: 'codex-feishu-native-result.v2',
    sandbox: 'docker',
    write: 'runner-feishu-scoped',
    policyHash:
      '6cb52f93aba40fcafac84c9059bed89aa0cd390b6237ffbceac0536dbc8a4a5f',
  },
] as const;

export type ExpectedExecution = (typeof executionMatrix)[number];

export function syntheticRepository(row: ExpectedExecution) {
  return row.id.startsWith('codex.')
    ? { repository: 'liaowenjie15/DeepAuto-Agent', repositoryId: '1423344804' }
    : { repository: 'example/synthetic', repositoryId: '12345' };
}

// Intentionally independent counters per adapter and per underlying controller.
// Keep no dispatch material, model input or message body in the trace.
export function executionProbe(row: ExpectedExecution) {
  const target = syntheticRepository(row);
  const calls = { start: 0, getStatus: 0, cancel: 0, cancelRun: 0 };
  const executor = {
    isConfiguredForRepository: (id: string) => id === target.repositoryId,
    start: async () => {
      calls.start++;
      return { executionRef: row.id };
    },
    getStatus: async () => {
      calls.getStatus++;
      return {
        executionRef: row.id,
        state: 'running' as const,
        externalRunId: 42n,
      };
    },
    cancel: async () => {
      calls.cancel++;
      if (row.callbackMinutes === 62) calls.cancelRun++;
      return {
        executionRef: row.id,
        state: 'cancelling' as const,
        externalRunId: 42n,
      };
    },
  };
  return { id: row.id, workflow: row.workflow, executor, calls };
}

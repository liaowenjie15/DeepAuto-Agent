import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  codexFeishuAgentCapabilityId,
  codexFeishuAgentToolLimit,
  codexFeishuAgentTools,
  codexFeishuAgentWorkflow,
  codexFeishuCapabilityId,
  codexFeishuNativeCapabilityId,
  codexFeishuNativeDurationMinutes,
  codexFeishuNativeV2CapabilityId,
  codexFeishuNativeV2Workflow,
  codexFeishuNativeWorkflow,
  codexFeishuWorkflow,
} from './codex-feishu';
import {
  codexFeishuOfficeCapabilityId,
  codexFeishuOfficeWorkflow,
} from './codex-feishu-office';
import { codexSmokeCapabilityId } from './codex-smoke';
import { repositoryAnalysisCapabilitySchema } from './repository-analysis';

const capabilityIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\.v[1-9][0-9]*$/);

export const changeExecutionCapabilitySchema = z.object({
  id: z.literal('repository.change-pr.v1'),
  allowedSources: z.array(z.enum(['github', 'feishu'])).min(1),
  repositoryAllowlist: z.literal('workspace-enabled'),
  executor: z.literal('github-actions-codex'),
  workflow: z.literal('deepauto-execute.yml'),
  workflowPath: z.literal('.github/workflows/deepauto-execute.yml'),
  workflowRef: z.literal('main'),
  promptAdapter: z.literal('gateway-bootstrap-v1'),
  toolProfile: z.literal('codex-repository-change-pr'),
  sandbox: z.literal('workspace-write'),
  allowsAdditionalWritableDirectories: z.literal(false),
  usesUserConfig: z.literal(false),
  persistsSession: z.literal(false),
  maximumDurationMinutes: z.number().int().positive().max(60),
  writePolicy: z.literal('pull-request-only'),
  validationTargets: z.array(z.literal('verify:targets')).min(1),
  callbackSchema: z.literal('execution-result.v1'),
  owner: z.string().trim().min(1),
  risk: z.literal('high'),
  securityReview: z.literal('required'),
});

// The review policy is defined here but stays unregistered until its read-only
// workflow, admission checks, and result publisher are implemented.
export const reviewExecutionCapabilitySchema = z.object({
  id: z.literal('repository.review-pr.v1'),
  allowedSources: z.array(z.literal('github')).min(1),
  repositoryAllowlist: z.literal('workspace-enabled'),
  executor: z.literal('github-actions-codex'),
  workflow: z.literal('deepauto-review.yml'),
  workflowPath: z.literal('.github/workflows/deepauto-review.yml'),
  workflowRef: z.literal('main'),
  promptAdapter: z.literal('gateway-review-bootstrap-v1'),
  toolProfile: z.literal('codex-repository-review-pr'),
  sandbox: z.literal('read-only'),
  allowsAdditionalWritableDirectories: z.literal(false),
  usesUserConfig: z.literal(false),
  persistsSession: z.literal(false),
  maximumDurationMinutes: z.number().int().positive().max(60),
  writePolicy: z.literal('review-comments-only'),
  validationTargets: z.array(z.literal('verify:targets')).min(1),
  callbackSchema: z.literal('review-result.v1'),
  owner: z.string().trim().min(1),
  risk: z.literal('high'),
  securityReview: z.literal('required'),
});

export type ReviewExecutionCapability = z.infer<
  typeof reviewExecutionCapabilitySchema
>;

export const codexSmokeExecutionCapabilitySchema = z.object({
  id: z.literal(codexSmokeCapabilityId),
  allowedSources: z.array(z.literal('internal')).min(1),
  repositoryAllowlist: z.literal('workspace-enabled'),
  executor: z.literal('github-actions-codex'),
  workflow: z.literal('codex.yml'),
  workflowPath: z.literal('.github/workflows/codex.yml'),
  workflowRef: z.literal('main'),
  promptAdapter: z.literal('gateway-codex-smoke-bootstrap-v1'),
  toolProfile: z.literal('codex-smoke'),
  sandbox: z.literal('read-only'),
  allowsAdditionalWritableDirectories: z.literal(false),
  usesUserConfig: z.literal(false),
  persistsSession: z.literal(false),
  maximumDurationMinutes: z.literal(10),
  writePolicy: z.literal('none'),
  validationTargets: z.array(z.literal('verify:capabilities')).min(1),
  callbackSchema: z.literal('codex-smoke-result.v1'),
  owner: z.string().trim().min(1),
  risk: z.literal('high'),
  securityReview: z.literal('required'),
});

const codexFeishuExecutionCapabilitySchema =
  codexSmokeExecutionCapabilitySchema.extend({
    id: z.literal(codexFeishuCapabilityId),
    allowedSources: z.tuple([z.literal('feishu')]),
    workflow: z.literal(codexFeishuWorkflow),
    workflowPath: z.literal(`.github/workflows/${codexFeishuWorkflow}`),
    promptAdapter: z.literal('gateway-codex-feishu-bootstrap-v1'),
    toolProfile: z.literal('codex-feishu-qa'),
    callbackSchema: z.literal('codex-feishu-result.v1'),
  });

const codexFeishuAgentExecutionCapabilitySchema =
  codexFeishuExecutionCapabilitySchema.extend({
    id: z.literal(codexFeishuAgentCapabilityId),
    workflow: z.literal(codexFeishuAgentWorkflow),
    workflowPath: z.literal(`.github/workflows/${codexFeishuAgentWorkflow}`),
    promptAdapter: z.literal('gateway-feishu-agent-project-text-v1'),
    toolProfile: z.literal('codex-feishu-reference'),
    tools: z.tuple([
      z.literal(codexFeishuAgentTools[0]),
      z.literal(codexFeishuAgentTools[1]),
    ]),
    maxToolsPerGeneration: z.literal(codexFeishuAgentToolLimit),
    callbackSchema: z.literal('codex-feishu-agent-result.v1'),
  });

const codexFeishuNativeExecutionCapabilitySchema =
  codexFeishuExecutionCapabilitySchema.extend({
    id: z.literal(codexFeishuNativeCapabilityId),
    workflow: z.literal(codexFeishuNativeWorkflow),
    workflowPath: z.literal(`.github/workflows/${codexFeishuNativeWorkflow}`),
    promptAdapter: z.literal('gateway-feishu-native-v1'),
    toolProfile: z.literal('codex-feishu-native-shell'),
    sandbox: z.literal('docker'),
    maximumDurationMinutes: z.literal(codexFeishuNativeDurationMinutes),
    writePolicy: z.literal('runner-feishu-receipt'),
    callbackSchema: z.literal('codex-feishu-native-result.v1'),
  });

const codexFeishuNativeV2ExecutionCapabilitySchema =
  codexFeishuNativeExecutionCapabilitySchema.extend({
    id: z.literal(codexFeishuNativeV2CapabilityId),
    workflow: z.literal(codexFeishuNativeV2Workflow),
    workflowPath: z.literal(`.github/workflows/${codexFeishuNativeV2Workflow}`),
    promptAdapter: z.literal('gateway-feishu-native-v2'),
    writePolicy: z.literal('runner-feishu-scoped'),
    callbackSchema: z.literal('codex-feishu-native-result.v2'),
  });

const codexFeishuOfficeExecutionCapabilitySchema =
  codexFeishuExecutionCapabilitySchema.extend({
    id: z.literal(codexFeishuOfficeCapabilityId),
    workflow: z.literal(codexFeishuOfficeWorkflow),
    workflowPath: z.literal(`.github/workflows/${codexFeishuOfficeWorkflow}`),
    promptAdapter: z.literal('gateway-codex-feishu-office-bootstrap-v1'),
    toolProfile: z.literal('codex-feishu-office'),
    writePolicy: z.literal('gateway-feishu-office'),
    callbackSchema: z.literal('codex-feishu-office-result.v1'),
  });

export const executionCapabilitySchema = z.discriminatedUnion('id', [
  changeExecutionCapabilitySchema,
  repositoryAnalysisCapabilitySchema,
  codexSmokeExecutionCapabilitySchema,
  codexFeishuExecutionCapabilitySchema,
  codexFeishuAgentExecutionCapabilitySchema,
  codexFeishuNativeExecutionCapabilitySchema,
  codexFeishuNativeV2ExecutionCapabilitySchema,
  codexFeishuOfficeExecutionCapabilitySchema,
]);

export type ExecutionCapability = z.infer<typeof executionCapabilitySchema>;

export const executionCapabilitySnapshotSchema = z
  .object({
    id: capabilityIdSchema,
    policyHash: z.string().regex(/^[a-f0-9]{64}$/),
    policy: executionCapabilitySchema,
  })
  .superRefine((snapshot, context) => {
    const expected = createHash('sha256')
      .update(canonicalize(snapshot.policy))
      .digest('hex');
    if (
      snapshot.id !== snapshot.policy.id ||
      snapshot.policyHash !== expected
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Capability snapshot binding is invalid',
      });
    }
  });

export type ExecutionCapabilitySnapshot = z.infer<
  typeof executionCapabilitySnapshotSchema
>;

export const registeredExecutionCapabilities: readonly ExecutionCapability[] = [
  {
    id: 'repository.change-pr.v1',
    allowedSources: ['github', 'feishu'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: 'deepauto-execute.yml',
    workflowPath: '.github/workflows/deepauto-execute.yml',
    workflowRef: 'main',
    promptAdapter: 'gateway-bootstrap-v1',
    toolProfile: 'codex-repository-change-pr',
    sandbox: 'workspace-write',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: 45,
    writePolicy: 'pull-request-only',
    validationTargets: ['verify:targets'],
    callbackSchema: 'execution-result.v1',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
  {
    id: 'repository.analyze.v1',
    allowedSources: ['feishu'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: 'deepauto-analyze.yml',
    workflowPath: '.github/workflows/deepauto-analyze.yml',
    workflowRef: 'main',
    promptAdapter: 'gateway-analysis-bootstrap-v1',
    toolProfile: 'codex-repository-read-only-analysis',
    sandbox: 'read-only',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: 35,
    writePolicy: 'none',
    validationTargets: ['verify:targets'],
    callbackSchema: 'repository-analysis-result.v1',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
  {
    id: codexSmokeCapabilityId,
    allowedSources: ['internal'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: 'codex.yml',
    workflowPath: '.github/workflows/codex.yml',
    workflowRef: 'main',
    promptAdapter: 'gateway-codex-smoke-bootstrap-v1',
    toolProfile: 'codex-smoke',
    sandbox: 'read-only',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: 10,
    writePolicy: 'none',
    validationTargets: ['verify:capabilities'],
    callbackSchema: 'codex-smoke-result.v1',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
  {
    id: codexFeishuCapabilityId,
    allowedSources: ['feishu'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: codexFeishuWorkflow,
    workflowPath: `.github/workflows/${codexFeishuWorkflow}`,
    workflowRef: 'main',
    promptAdapter: 'gateway-codex-feishu-bootstrap-v1',
    toolProfile: 'codex-feishu-qa',
    sandbox: 'read-only',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: 10,
    writePolicy: 'none',
    validationTargets: ['verify:capabilities'],
    callbackSchema: 'codex-feishu-result.v1',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
  {
    id: codexFeishuAgentCapabilityId,
    allowedSources: ['feishu'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: codexFeishuAgentWorkflow,
    workflowPath: `.github/workflows/${codexFeishuAgentWorkflow}`,
    workflowRef: 'main',
    promptAdapter: 'gateway-feishu-agent-project-text-v1',
    toolProfile: 'codex-feishu-reference',
    tools: [...codexFeishuAgentTools],
    maxToolsPerGeneration: codexFeishuAgentToolLimit,
    sandbox: 'read-only',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: 10,
    writePolicy: 'none',
    validationTargets: ['verify:capabilities'],
    callbackSchema: 'codex-feishu-agent-result.v1',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
  {
    id: codexFeishuNativeCapabilityId,
    allowedSources: ['feishu'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: codexFeishuNativeWorkflow,
    workflowPath: `.github/workflows/${codexFeishuNativeWorkflow}`,
    workflowRef: 'main',
    promptAdapter: 'gateway-feishu-native-v1',
    toolProfile: 'codex-feishu-native-shell',
    sandbox: 'docker',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: codexFeishuNativeDurationMinutes,
    writePolicy: 'runner-feishu-receipt',
    validationTargets: ['verify:capabilities'],
    callbackSchema: 'codex-feishu-native-result.v1',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
  {
    id: codexFeishuNativeV2CapabilityId,
    allowedSources: ['feishu'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: codexFeishuNativeV2Workflow,
    workflowPath: `.github/workflows/${codexFeishuNativeV2Workflow}`,
    workflowRef: 'main',
    promptAdapter: 'gateway-feishu-native-v2',
    toolProfile: 'codex-feishu-native-shell',
    sandbox: 'docker',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: codexFeishuNativeDurationMinutes,
    writePolicy: 'runner-feishu-scoped',
    validationTargets: ['verify:capabilities'],
    callbackSchema: 'codex-feishu-native-result.v2',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
  {
    id: codexFeishuOfficeCapabilityId,
    allowedSources: ['feishu'],
    repositoryAllowlist: 'workspace-enabled',
    executor: 'github-actions-codex',
    workflow: codexFeishuOfficeWorkflow,
    workflowPath: `.github/workflows/${codexFeishuOfficeWorkflow}`,
    workflowRef: 'main',
    promptAdapter: 'gateway-codex-feishu-office-bootstrap-v1',
    toolProfile: 'codex-feishu-office',
    sandbox: 'read-only',
    allowsAdditionalWritableDirectories: false,
    usesUserConfig: false,
    persistsSession: false,
    maximumDurationMinutes: 10,
    writePolicy: 'gateway-feishu-office',
    validationTargets: ['verify:capabilities'],
    callbackSchema: 'codex-feishu-office-result.v1',
    owner: 'platform-security',
    risk: 'high',
    securityReview: 'required',
  },
];

export const defaultExecutionCapabilityId = 'repository.change-pr.v1';

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalize(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function validateExecutionCapabilityRegistry(
  capabilities: readonly unknown[],
): ExecutionCapability[] {
  const parsed = capabilities.map((capability) =>
    executionCapabilitySchema.parse(capability),
  );
  const ids = new Set<string>();
  for (const capability of parsed) {
    if (ids.has(capability.id)) {
      throw new Error(
        `Execution capability is registered twice: ${capability.id}`,
      );
    }
    ids.add(capability.id);
  }
  if (!ids.has(defaultExecutionCapabilityId)) {
    throw new Error(
      `Default execution capability is not registered: ${defaultExecutionCapabilityId}`,
    );
  }
  return parsed;
}

export function resolveExecutionCapability(
  id = defaultExecutionCapabilityId,
  capabilities: readonly unknown[] = registeredExecutionCapabilities,
): ExecutionCapability {
  const capability = validateExecutionCapabilityRegistry(capabilities).find(
    (entry) => entry.id === id,
  );
  if (!capability)
    throw new Error(`Execution capability is not registered: ${id}`);
  return capability;
}

export function createExecutionCapabilitySnapshot(
  capability: ExecutionCapability,
): ExecutionCapabilitySnapshot {
  const policy = executionCapabilitySchema.parse(capability);
  return executionCapabilitySnapshotSchema.parse({
    id: policy.id,
    policyHash: createHash('sha256').update(canonicalize(policy)).digest('hex'),
    policy,
  });
}

export function allowsExecutionCapabilitySource(
  capability: ExecutionCapability,
  source: string,
): boolean {
  return capability.allowedSources.some((allowed) => allowed === source);
}

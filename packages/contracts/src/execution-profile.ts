import { isDeepStrictEqual } from 'node:util';
import {
  allowsExecutionCapabilitySource,
  createExecutionCapabilitySnapshot,
  defaultExecutionCapabilityId,
  type ExecutionCapability,
  type ExecutionCapabilitySnapshot,
  executionCapabilitySnapshotSchema,
  registeredExecutionCapabilities,
  validateExecutionCapabilityRegistry,
} from './capability-registry';
import {
  codexFeishuAgentAudience,
  codexFeishuAgentCapabilityId,
  codexFeishuAudience,
  codexFeishuCapabilityId,
  codexFeishuNativeAudience,
  codexFeishuNativeCapabilityId,
  codexFeishuNativeV2Audience,
  codexFeishuNativeV2CapabilityId,
  codexFeishuRunAttempt,
} from './codex-feishu';
import {
  codexFeishuOfficeAudience,
  codexFeishuOfficeCapabilityId,
} from './codex-feishu-office';
import {
  codexSmokeAudience,
  codexSmokeCapabilityId,
  codexSmokeReconciliationGraceMilliseconds,
  codexSmokeRunAttempt,
} from './codex-smoke';

// 每种能力按自己的回调期限到期，之后共享有限的对账宽限期。
export const executionReconciliationGraceMilliseconds =
  codexSmokeReconciliationGraceMilliseconds;

export type CapabilityId = ExecutionCapability['id'];
export type ExecutionSource = 'INTERNAL' | 'FEISHU' | 'GITHUB';
export type StoredExecutionPolicy = {
  capabilityId: string | null;
  capabilityPolicyHash: string | null;
  capabilityPolicy: unknown;
};

type RuntimeBinding = {
  repositorySource: 'fixed-codex' | 'configured';
  runTitlePrefix: string;
  runAttempt: 1 | 'existing-policy';
  audience: string;
  deadline: 'codex-question' | 'existing-remote';
  dispatchFailure: 'await-bootstrap' | 'feishu-rejection' | 'code-policy';
  identity:
    | 'smoke'
    | 'CODEX_FEISHU_QA'
    | 'CODEX_FEISHU_OFFICE'
    | 'REPOSITORY_ANALYSIS'
    | 'code';
  queuedPolicy: 'current' | 'compatible-v1';
};

const codex = {
  repositorySource: 'fixed-codex',
  deadline: 'codex-question',
} as const;
const remote = {
  repositorySource: 'configured',
  deadline: 'existing-remote',
  audience: 'deepauto-actions',
  runAttempt: 'existing-policy',
} as const;

// These are process-local protocol bindings. They never participate in v1 hashes.
const bindings = {
  [codexSmokeCapabilityId]: {
    ...codex,
    identity: 'smoke',
    audience: codexSmokeAudience,
    runTitlePrefix: 'DeepAuto Codex smoke',
    runAttempt: codexSmokeRunAttempt,
    dispatchFailure: 'await-bootstrap',
    queuedPolicy: 'compatible-v1',
  },
  [codexFeishuCapabilityId]: {
    ...codex,
    identity: 'CODEX_FEISHU_QA',
    audience: codexFeishuAudience,
    runTitlePrefix: 'DeepAuto Feishu Codex',
    runAttempt: codexFeishuRunAttempt,
    dispatchFailure: 'feishu-rejection',
    queuedPolicy: 'current',
  },
  [codexFeishuAgentCapabilityId]: {
    ...codex,
    identity: 'CODEX_FEISHU_QA',
    audience: codexFeishuAgentAudience,
    runTitlePrefix: 'DeepAuto Feishu Agent',
    runAttempt: codexFeishuRunAttempt,
    dispatchFailure: 'feishu-rejection',
    queuedPolicy: 'current',
  },
  [codexFeishuNativeCapabilityId]: {
    ...codex,
    identity: 'CODEX_FEISHU_QA',
    audience: codexFeishuNativeAudience,
    runTitlePrefix: 'DeepAuto Feishu Native',
    runAttempt: codexFeishuRunAttempt,
    dispatchFailure: 'feishu-rejection',
    queuedPolicy: 'current',
  },
  [codexFeishuNativeV2CapabilityId]: {
    ...codex,
    identity: 'CODEX_FEISHU_QA',
    audience: codexFeishuNativeV2Audience,
    runTitlePrefix: 'DeepAuto Feishu Native v2',
    runAttempt: codexFeishuRunAttempt,
    dispatchFailure: 'feishu-rejection',
    queuedPolicy: 'current',
  },
  [codexFeishuOfficeCapabilityId]: {
    ...codex,
    identity: 'CODEX_FEISHU_OFFICE',
    audience: codexFeishuOfficeAudience,
    runTitlePrefix: 'DeepAuto Feishu Office',
    runAttempt: codexFeishuRunAttempt,
    dispatchFailure: 'feishu-rejection',
    queuedPolicy: 'current',
  },
  'repository.analyze.v1': {
    ...remote,
    identity: 'REPOSITORY_ANALYSIS',
    runTitlePrefix: 'DeepAuto analysis',
    dispatchFailure: 'await-bootstrap',
    queuedPolicy: 'current',
  },
  [defaultExecutionCapabilityId]: {
    ...remote,
    identity: 'code',
    runTitlePrefix: 'DeepAuto execution',
    dispatchFailure: 'code-policy',
    queuedPolicy: 'compatible-v1',
  },
} satisfies Record<CapabilityId, RuntimeBinding>;

export type ExecutionProfile = Readonly<
  RuntimeBinding & {
    id: CapabilityId;
    policy: Readonly<ExecutionCapability>;
  }
>;

export function createExecutionProfiles(
  entries: readonly unknown[] = registeredExecutionCapabilities,
): readonly ExecutionProfile[] {
  try {
    const registry = validateExecutionCapabilityRegistry(entries);
    if (
      registry.length !== Object.keys(bindings).length ||
      registry.some(({ id }) => !Object.hasOwn(bindings, id))
    ) {
      throw new Error();
    }
    return Object.freeze(
      registry.map((policy) => {
        Object.freeze(policy.allowedSources);
        Object.freeze(policy.validationTargets);
        if (policy.id === codexFeishuAgentCapabilityId)
          Object.freeze(policy.tools);
        return Object.freeze({
          id: policy.id,
          policy: Object.freeze(policy),
          ...bindings[policy.id],
        });
      }),
    );
  } catch {
    throw new Error('INVALID_EXECUTION_DIRECTORY');
  }
}

export const executionProfiles = createExecutionProfiles();

export function executionProfile(id: unknown): ExecutionProfile {
  const profile = executionProfiles.find((entry) => entry.id === id);
  if (!profile) throw new Error('UNKNOWN_CAPABILITY');
  return profile;
}

export function createAdmittedSnapshot(
  id: CapabilityId,
  source: Lowercase<ExecutionSource>,
): ExecutionCapabilitySnapshot {
  const { policy } = executionProfile(id);
  if (!allowsExecutionCapabilitySource(policy, source))
    throw new Error('SOURCE_DENIED');
  return createExecutionCapabilitySnapshot(policy);
}

export type PolicyFailureCode =
  | 'UNKNOWN_CAPABILITY'
  | 'INVALID_SNAPSHOT'
  | 'SOURCE_DENIED'
  | 'INCOMPATIBLE_POLICY'
  | 'UNAVAILABLE_CAPABILITY';

export type ExecutionPlan =
  | {
      ok: true;
      profile: ExecutionProfile;
      snapshot: ExecutionCapabilitySnapshot;
    }
  | { ok: false; reason: PolicyFailureCode };

// A previously bound execution retains its original policy. Admission switches
// and current-owner checks only apply when starting a new attempt.
export function resolveStoredExecution(
  stored: StoredExecutionPolicy,
  source: ExecutionSource,
): ExecutionPlan {
  const profile = executionProfiles.find(
    ({ id }) => id === stored.capabilityId,
  );
  if (!profile) return { ok: false, reason: 'UNKNOWN_CAPABILITY' };
  const parsed = executionCapabilitySnapshotSchema.safeParse({
    id: stored.capabilityId,
    policyHash: stored.capabilityPolicyHash,
    policy: stored.capabilityPolicy,
  });
  // Do not accept extra, stripped policy fields outside the authenticated v1 shape.
  if (
    !parsed.success ||
    !isDeepStrictEqual(parsed.data.policy, stored.capabilityPolicy)
  )
    return { ok: false, reason: 'INVALID_SNAPSHOT' };
  if (
    (source !== 'INTERNAL' && source !== 'GITHUB' && source !== 'FEISHU') ||
    !allowsExecutionCapabilitySource(parsed.data.policy, source.toLowerCase())
  )
    return { ok: false, reason: 'SOURCE_DENIED' };
  return { ok: true, profile, snapshot: parsed.data };
}

export function resolveQueuedExecution(
  stored: StoredExecutionPolicy,
  source: ExecutionSource,
): ExecutionPlan {
  const plan = resolveStoredExecution(stored, source);
  if (!plan.ok) return plan;
  const { profile, snapshot } = plan;
  const expected =
    profile.queuedPolicy === 'compatible-v1'
      ? { ...profile.policy, owner: snapshot.policy.owner }
      : profile.policy;
  if (!isDeepStrictEqual(snapshot.policy, expected))
    return { ok: false, reason: 'INCOMPATIBLE_POLICY' };
  return plan;
}

export function expectedRunTitle(
  id: CapabilityId,
  executionId: string,
): string {
  if (!executionId || executionId.trim() !== executionId)
    throw new Error('INVALID_EXECUTION_ID');
  return `${executionProfile(id).runTitlePrefix} ${executionId}`;
}

export function expectedWorkflowRef(
  id: CapabilityId,
  repository: string,
): string {
  const { workflowPath, workflowRef } = executionProfile(id).policy;
  return `${repository}/${workflowPath}@refs/heads/${workflowRef}`;
}

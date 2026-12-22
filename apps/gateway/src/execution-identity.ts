import {
  type CapabilityId,
  codexSmokeRepository,
  codexSmokeRepositoryId,
  executionProfile,
  expectedWorkflowRef,
} from '@deepauto/contracts';
import type { GitHubActionsOidcTrustPolicy } from '@deepauto/github';

type Target = Pick<GitHubActionsOidcTrustPolicy, 'repository' | 'repositoryId'>;

// Configuration only. No request field or unverified JWT selects this profile.
export function workflowTrustPolicy(
  id: CapabilityId,
  configured?: Target,
): GitHubActionsOidcTrustPolicy {
  const profile = executionProfile(id);
  const target =
    profile.repositorySource === 'fixed-codex'
      ? {
          repository: codexSmokeRepository,
          repositoryId: codexSmokeRepositoryId,
        }
      : configured;
  if (
    !target ||
    !/^[^/\s]+\/[^/\s]+$/.test(target.repository) ||
    !/^[1-9]\d*$/.test(target.repositoryId)
  )
    throw new Error('Invalid workflow repository identity');
  return {
    audience: profile.audience,
    repository: target.repository,
    repositoryId: target.repositoryId,
    workflowRef: expectedWorkflowRef(id, target.repository),
    ref: `refs/heads/${profile.policy.workflowRef}`,
    eventName: 'workflow_dispatch',
  };
}

export function matchesWorkflowTrustPolicy(
  id: CapabilityId,
  policy: GitHubActionsOidcTrustPolicy,
) {
  const expected = workflowTrustPolicy(id, policy);
  return (
    policy.audience === expected.audience &&
    policy.repository === expected.repository &&
    policy.repositoryId === expected.repositoryId &&
    policy.workflowRef === expected.workflowRef &&
    policy.ref === expected.ref &&
    policy.eventName === expected.eventName
  );
}

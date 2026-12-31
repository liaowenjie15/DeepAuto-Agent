import {
  type CapabilityId,
  codexFeishuAgentCapabilityId,
  codexFeishuNativeCapabilityId,
  codexFeishuNativeV2CapabilityId,
  codexFeishuRunAttempt,
  codexSmokeRepository,
  codexSmokeRepositoryId,
  codexSmokeRunAttempt,
  executionProfile,
  expectedWorkflowRef,
} from '@deepauto/contracts';
import type { ExecutionRunIdentity, FeishuExecutionScope } from '@deepauto/db';
import {
  type GitHubActionsOidcClaims,
  type GitHubActionsOidcTrustPolicy,
  verifyGitHubActionsOidcToken,
} from '@deepauto/github';
import type {
  GatewayConfiguration,
  GitHubActionsGatewayConfiguration,
} from './app';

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

export function bearerToken(value: string | undefined): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(value ?? '');
  return match?.[1]?.trim() || null;
}

export async function verifyActionsRequest(
  authorization: string | undefined,
  configuration: GitHubActionsGatewayConfiguration,
): Promise<GitHubActionsOidcClaims | null> {
  const token = bearerToken(authorization);
  if (!token) return null;

  try {
    return await verifyGitHubActionsOidcToken(
      token,
      configuration.oidcTrustPolicy,
      configuration.verifyOidcToken,
    );
  } catch {
    return null;
  }
}

// 只有验证通过的工作流才能选择执行能力。普通问答的配置仅提供相同的应用范围和代理。
export function agentScope({
  workspaceId,
  appId,
  tenantKey,
}: FeishuExecutionScope): FeishuExecutionScope {
  return { workspaceId, appId, tenantKey, agent: true };
}

export function createWorkflowVerifier(configuration: GatewayConfiguration) {
  const {
    codexSmoke: smoke,
    codexFeishu: feishu,
    codexFeishuOffice: office,
  } = configuration;
  const native = feishu?.native && {
    oidcTrustPolicy: workflowTrustPolicy(codexFeishuNativeCapabilityId),
    verifyOidcToken: feishu.verifyOidcToken,
  };
  const nativeV2 = feishu?.native && {
    oidcTrustPolicy: workflowTrustPolicy(codexFeishuNativeV2CapabilityId),
    verifyOidcToken: feishu.verifyOidcToken,
  };
  const agent = feishu && {
    oidcTrustPolicy: workflowTrustPolicy(codexFeishuAgentCapabilityId),
    verifyOidcToken: feishu.verifyOidcToken,
  };
  return async function workflowRun(
    authorization: string | undefined,
  ): Promise<ExecutionRunIdentity | null> {
    for (const policy of [
      configuration.githubActions,
      smoke,
      feishu,
      office,
      agent,
      native,
      nativeV2,
    ]) {
      if (!policy) continue;
      const claims = await verifyActionsRequest(authorization, policy);
      if (!claims) continue;
      if (
        !/^[1-9]\d*$/.test(String(claims.run_id)) ||
        !Number.isSafeInteger(Number(claims.run_id))
      )
        return null;
      const run = {
        externalRunId: BigInt(claims.run_id),
        externalRunAttempt: claims.run_attempt,
      };
      if (policy === configuration.githubActions)
        return {
          ...run,
          codeRepositoryId: String(claims.repository_id),
          codeRepository: claims.repository,
        };
      if (policy === smoke)
        return claims.run_attempt === codexSmokeRunAttempt
          ? { ...run, smokeWorkspaceId: smoke.workspaceId }
          : null;
      if (claims.run_attempt !== codexFeishuRunAttempt) return null;
      if (policy === office) return { ...run, feishu: office.scope };
      if (!feishu) return null;
      if ((policy === native || policy === nativeV2) && feishu.native) {
        if (
          !claims.sha ||
          !/^[a-f0-9]{40}$/.test(claims.sha) ||
          claims.sha !== claims.workflow_sha
        )
          return null;
        const { workspaceId, appId, tenantKey } = feishu.scope;
        return {
          ...run,
          feishu: {
            workspaceId,
            appId,
            tenantKey,
            native: {
              version: policy === nativeV2 ? 2 : 1,
              workflowSha: claims.sha,
              allowedGroupChatIds: feishu.native.allowedGroupChatIds,
            },
          },
        };
      }
      return {
        ...run,
        feishu: policy === agent ? agentScope(feishu.scope) : feishu.scope,
      };
    }
    return null;
  };
}

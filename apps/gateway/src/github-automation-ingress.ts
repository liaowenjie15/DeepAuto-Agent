import type { InboundInvocation } from '@deepauto/contracts';
import {
  authorizeInboundInvocation,
  createGitHubWebhookAuthorizationSnapshot,
  createOrGetGitHubAutomationInvocation,
  createOrGetGitHubAutomationRequest,
  type PrismaClient,
} from '@deepauto/db';
import {
  deepAutoReceiptMarker,
  type GitHubIssueCommentPublisher,
  type GitHubPullRequestInspector,
  type GitHubRepositoryPermissionReader,
} from '@deepauto/github';

export type GitHubAutomationReceiptTarget = {
  repository: string;
  issueNumber: number;
};

export type GitHubAutomationIngressConfiguration = {
  workspaceId: string;
  repository: string;
  repositoryId: string;
  permissionReader: GitHubRepositoryPermissionReader;
  pullRequestInspector?: GitHubPullRequestInspector;
  receiptPublisher?: GitHubIssueCommentPublisher;
};

export type GitHubAutomationAdmissionResult = {
  status: 'accepted' | 'unauthorized' | 'ignored';
  created?: boolean;
};

function isAutomationTarget(
  invocation: InboundInvocation,
  target: GitHubAutomationReceiptTarget | null,
  configuration: GitHubAutomationIngressConfiguration,
): target is GitHubAutomationReceiptTarget {
  return (
    (invocation.anchor === 'pull-request' || invocation.anchor === 'comment') &&
    invocation.workspaceId === configuration.workspaceId &&
    invocation.repositoryId === configuration.repositoryId &&
    target !== null &&
    target.repository === configuration.repository &&
    Number.isSafeInteger(target.issueNumber) &&
    target.issueNumber > 0
  );
}

/**
 * Admits GitHub PR comments into the same immutable request queue used by
 * Feishu. The caller has already verified the webhook HMAC and normalized the
 * provider payload; this function never receives raw webhook data.
 */
export async function admitGitHubAutomationComment(
  prisma: PrismaClient,
  invocation: InboundInvocation | null,
  receiptTarget: GitHubAutomationReceiptTarget | null,
  configuration: GitHubAutomationIngressConfiguration,
): Promise<GitHubAutomationAdmissionResult | null> {
  if (!invocation) return null;
  if (!isAutomationTarget(invocation, receiptTarget, configuration)) {
    // A bot mention for any other GitHub target must not fall through into a
    // generic execution path while first-phase automation is enabled.
    return { status: 'ignored' };
  }

  const authorized = await authorizeInboundInvocation(prisma, invocation);
  if (!authorized || authorized.source !== 'github') {
    return { status: 'unauthorized' };
  }

  if (!configuration.pullRequestInspector) return { status: 'unauthorized' };
  try {
    const inspected = await configuration.pullRequestInspector.inspect({
      repository: receiptTarget.repository,
      pullRequestNumber: receiptTarget.issueNumber,
    });
    if (inspected.isFork) return { status: 'unauthorized' };
  } catch {
    return { status: 'unauthorized' };
  }

  const snapshot = await createGitHubWebhookAuthorizationSnapshot(prisma, {
    workspaceId: authorized.workspaceId,
    actorId: authorized.actorId,
    githubUserId: invocation.providerActorId,
    repository: configuration.repository,
    repositoryId: configuration.repositoryId,
    readPermission: (identity) => configuration.permissionReader.read(identity),
  });
  if (!snapshot) return { status: 'unauthorized' };

  try {
    const durableInvocation = await createOrGetGitHubAutomationInvocation(
      prisma,
      {
        workspaceId: authorized.workspaceId,
        actorId: authorized.actorId,
        repositoryId: configuration.repositoryId,
        conversationKey: authorized.conversationKey,
        anchor:
          authorized.anchor === 'pull-request' ? 'pull-request' : 'comment',
        instruction: authorized.instruction,
        // Keep the verified webhook comment identity as the durable dedupe
        // boundary; authorization intentionally returns the reduced Invocation.
        idempotencyKey: invocation.idempotencyKey,
        receivedAt: authorized.receivedAt,
      },
    );
    if (!durableInvocation) return { status: 'unauthorized' };

    const request = await createOrGetGitHubAutomationRequest(prisma, {
      invocationId: durableInvocation.id,
      workspaceId: authorized.workspaceId,
      actorId: authorized.actorId,
      authorizationSnapshotId: snapshot.id,
      repository: configuration.repository,
      repositoryId: configuration.repositoryId,
      target: {
        kind: 'PULL_REQUEST',
        pullRequestNumber: receiptTarget.issueNumber,
      },
    });
    if (!request) return { status: 'unauthorized' };

    if (request.created && configuration.receiptPublisher) {
      try {
        await configuration.receiptPublisher.publish({
          ...receiptTarget,
          body: `DeepAuto 已受理并排队。\n\n${deepAutoReceiptMarker}`,
        });
      } catch {
        // The durable request remains queued. Do not retry this external side
        // effect blindly and do not disclose provider failure details.
      }
    }
    return { status: 'accepted', created: request.created };
  } catch {
    return { status: 'unauthorized' };
  }
}

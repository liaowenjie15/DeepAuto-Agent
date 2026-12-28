import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  type InboundInvocation,
  inboundInvocationSchema,
} from '@deepauto/contracts';
import { z } from 'zod';

export {
  cancelGitHubWorkflowRun,
  createGitHubAppJwt,
  createGitHubAppRunJobsReader,
  createGitHubAppWorkflowController,
  createGitHubAppWorkflowDispatcher,
  createGitHubInstallationAccessToken,
  createGitHubRepositoryLatestPullRequestReader,
  dispatchGitHubWorkflow,
  type GitHubAppClientOptions,
  type GitHubAppCredentials,
  type GitHubAppInstallationPermissions,
  type GitHubFetch,
  type GitHubInstallationAccessToken,
  GitHubRequestError,
  type GitHubWorkflowController,
  type GitHubWorkflowDispatch,
  type GitHubWorkflowDispatcher,
  type GitHubWorkflowJob,
  type GitHubWorkflowRun,
  type GitHubWorkflowRunCancellation,
  getGitHubWorkflowRun,
  isRetryableGitHubRequestError,
} from './actions';
export {
  assertGitHubActionsOidcClaims,
  type GitHubActionsOidcClaims,
  type GitHubActionsOidcTokenVerifier,
  type GitHubActionsOidcTrustPolicy,
  verifyGitHubActionsOidcToken,
} from './actions-oidc';
export {
  createGitHubAppIssueCommentPublisher,
  createGitHubIssueComment,
  type GitHubIssueComment,
  type GitHubIssueCommentPublisher,
} from './comments';
export {
  type ExecutionProxyTokenClaims,
  issueExecutionProxyToken,
  verifyExecutionProxyToken,
} from './execution-proxy-token';
export {
  createGitHubAppRepositoryPermissionReader,
  createGitHubOAuthProvider,
  type GitHubOAuthIdentity,
  type GitHubOAuthProvider,
  type GitHubRepositoryPermission,
  type GitHubRepositoryPermissionReader,
  getGitHubRepositoryPermission,
  hasGitHubCodePermission,
} from './oauth';
export * from './pr-merge';
export {
  createGitHubAppPullRequestReviewPublisher,
  findPublishedGitHubPullRequestReview,
  type GitHubCommitCi,
  type GitHubPullRequestDiff,
  type GitHubPullRequestReviewPublish,
  type GitHubReviewableFile,
  publishGitHubPullRequestReview,
  readGitHubCommitCi,
  readGitHubPullRequestDiff,
} from './pr-review';
export {
  issuePrReviewProxyToken,
  verifyPrReviewProxyToken,
} from './pr-review-proxy-token';
export {
  createGitHubAppPullRequestInspector,
  createGitHubAppPullRequestReviewReader,
  type GitHubPullRequest,
  type GitHubPullRequestInspector,
  type GitHubPullRequestLookup,
  type GitHubPullRequestReviewReader,
  type GitHubPullRequestReviewTarget,
  getGitHubPullRequest,
  getGitHubPullRequestReviewTarget,
} from './pull-requests';
export {
  issueRepositoryAnalysisProxyToken,
  verifyRepositoryAnalysisProxyToken,
} from './repository-analysis-proxy-token';
export * from './repository-base';

const githubCommentUserSchema = z.object({
  id: z.union([z.string(), z.number()]),
});

const issueCommentSchema = z.object({
  action: z.literal('created'),
  repository: z.object({
    id: z.union([z.string(), z.number()]),
    full_name: z.string().trim().min(1).optional(),
  }),
  issue: z.object({
    number: z.number().int().positive(),
    pull_request: z.unknown().optional(),
  }),
  comment: z.object({
    id: z.union([z.string(), z.number()]),
    body: z.string(),
    user: githubCommentUserSchema,
  }),
});

const pullRequestReviewCommentSchema = z.object({
  action: z.literal('created'),
  repository: z.object({
    id: z.union([z.string(), z.number()]),
    full_name: z.string().trim().min(1).optional(),
  }),
  pull_request: z.object({
    number: z.number().int().positive(),
    head: z.object({ sha: z.string().trim().min(1) }),
  }),
  comment: z.object({
    id: z.union([z.string(), z.number()]),
    body: z.string(),
    user: githubCommentUserSchema,
    path: z.string().trim().min(1),
    side: z.enum(['LEFT', 'RIGHT']).optional(),
    line: z.number().int().positive().optional(),
    commit_id: z.string().trim().min(1),
  }),
});

type GitHubCommentNormalizationInput = {
  workspaceId: string;
  deliveryId: string;
  receivedAt: string;
  botMention: string;
};

function instructionFromGitHubComment(
  body: string,
  mentionInput: string,
): string | null {
  if (body.includes(deepAutoReceiptMarker)) return null;
  const mention = mentionInput.trim();
  if (!mention || !body.includes(mention)) return null;
  const instruction = body.replace(mention, '').trim();
  return instruction || null;
}

export const deepAutoReceiptMarker = '<!-- deepauto-receipt -->';

export function isGitHubIssueCommentFromActor(
  payload: unknown,
  actorId: string,
): boolean {
  const parsed = issueCommentSchema.safeParse(payload);
  return parsed.success && String(parsed.data.comment.user.id) === actorId;
}

export function verifyGitHubWebhookSignature(
  rawBody: string,
  signature: string | null,
  webhookSecret: string,
): boolean {
  if (!signature?.startsWith('sha256=')) return false;

  const expected = `sha256=${createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex')}`;
  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  return (
    receivedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

export function normalizeGitHubIssueComment(
  payload: unknown,
  input: GitHubCommentNormalizationInput,
): InboundInvocation | null {
  const parsed = issueCommentSchema.safeParse(payload);
  if (!parsed.success) return null;
  const instruction = instructionFromGitHubComment(
    parsed.data.comment.body,
    input.botMention,
  );
  if (!instruction) return null;

  const repositoryId = String(parsed.data.repository.id);
  const issueNumber = parsed.data.issue.number;
  const anchor = parsed.data.issue.pull_request ? 'pull-request' : 'issue';

  return inboundInvocationSchema.parse({
    source: 'github',
    workspaceId: input.workspaceId,
    actorId: String(parsed.data.comment.user.id),
    providerActorId: String(parsed.data.comment.user.id),
    repositoryId,
    conversationKey: `github:${repositoryId}:${issueNumber}`,
    anchor,
    instruction,
    sourceEventId: input.deliveryId,
    idempotencyKey: `github:comment:${parsed.data.comment.id}`,
    receivedAt: input.receivedAt,
  });
}

export function isGitHubPullRequestReviewCommentFromActor(
  payload: unknown,
  actorId: string,
): boolean {
  const parsed = pullRequestReviewCommentSchema.safeParse(payload);
  return parsed.success && String(parsed.data.comment.user.id) === actorId;
}

export function normalizeGitHubPullRequestReviewComment(
  payload: unknown,
  input: GitHubCommentNormalizationInput,
): InboundInvocation | null {
  const parsed = pullRequestReviewCommentSchema.safeParse(payload);
  if (!parsed.success) return null;
  const instruction = instructionFromGitHubComment(
    parsed.data.comment.body,
    input.botMention,
  );
  if (!instruction) return null;

  const repositoryId = String(parsed.data.repository.id);
  const pullRequestNumber = parsed.data.pull_request.number;
  return inboundInvocationSchema.parse({
    source: 'github',
    workspaceId: input.workspaceId,
    actorId: String(parsed.data.comment.user.id),
    providerActorId: String(parsed.data.comment.user.id),
    repositoryId,
    conversationKey: `github:${repositoryId}:${pullRequestNumber}`,
    anchor: 'comment',
    instruction,
    sourceEventId: input.deliveryId,
    idempotencyKey: `github:review-comment:${parsed.data.comment.id}`,
    receivedAt: input.receivedAt,
  });
}

export type GitHubIssueCommentReceiptTarget = {
  repository: string;
  issueNumber: number;
};

export function getGitHubPullRequestReviewCommentReceiptTarget(
  payload: unknown,
): GitHubIssueCommentReceiptTarget | null {
  const parsed = pullRequestReviewCommentSchema.safeParse(payload);
  if (!parsed.success) return null;
  const repository = parsed.data.repository.full_name?.trim();
  if (!repository) return null;
  return { repository, issueNumber: parsed.data.pull_request.number };
}

export function getGitHubIssueCommentReceiptTarget(
  payload: unknown,
): GitHubIssueCommentReceiptTarget | null {
  const parsed = issueCommentSchema.safeParse(payload);
  if (!parsed.success) return null;

  const repository = parsed.data.repository.full_name?.trim();
  if (!repository) return null;

  return { repository, issueNumber: parsed.data.issue.number };
}

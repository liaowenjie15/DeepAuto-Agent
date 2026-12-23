import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import {
  deepAutoReceiptMarker,
  getGitHubIssueCommentReceiptTarget,
  getGitHubPullRequestReviewCommentReceiptTarget,
  normalizeGitHubIssueComment,
  normalizeGitHubPullRequestReviewComment,
  verifyGitHubWebhookSignature,
} from '../../src/index';

const payload = {
  action: 'created',
  repository: { id: 42 },
  issue: { number: 7, pull_request: {} },
  comment: { id: 99, body: '@deepauto fix the failing test', user: { id: 8 } },
};

test('accepts only a matching GitHub HMAC signature', () => {
  const rawBody = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', 'secret')
    .update(rawBody)
    .digest('hex')}`;

  expect(verifyGitHubWebhookSignature(rawBody, signature, 'secret')).toBe(true);
  expect(verifyGitHubWebhookSignature(rawBody, signature, 'wrong')).toBe(false);
  expect(verifyGitHubWebhookSignature(rawBody, null, 'secret')).toBe(false);
});

test('normalizes explicit issue or pull-request commands only', () => {
  expect(
    normalizeGitHubIssueComment(payload, {
      workspaceId: 'workspace-1',
      deliveryId: 'delivery-1',
      receivedAt: '2026-10-20T00:00:00.000Z',
      botMention: '@deepauto',
    }),
  ).toMatchObject({
    source: 'github',
    anchor: 'pull-request',
    conversationKey: 'github:42:7',
    instruction: 'fix the failing test',
  });
  expect(
    normalizeGitHubIssueComment(
      { ...payload, comment: { ...payload.comment, body: 'ordinary comment' } },
      {
        workspaceId: 'workspace-1',
        deliveryId: 'delivery-1',
        receivedAt: '2026-10-20T00:00:00.000Z',
        botMention: '@deepauto',
      },
    ),
  ).toBeNull();
  expect(
    normalizeGitHubIssueComment(
      {
        ...payload,
        comment: {
          ...payload.comment,
          body: `@deepauto fix the failing test\n${deepAutoReceiptMarker}`,
        },
      },
      {
        workspaceId: 'workspace-1',
        deliveryId: 'delivery-1',
        receivedAt: '2026-10-20T00:00:00.000Z',
        botMention: '@deepauto',
      },
    ),
  ).toBeNull();
});

test('returns a receipt target only for a signed issue comment repository name', () => {
  expect(
    getGitHubIssueCommentReceiptTarget({
      ...payload,
      repository: { ...payload.repository, full_name: 'owner/repository' },
    }),
  ).toEqual({ repository: 'owner/repository', issueNumber: 7 });
  expect(getGitHubIssueCommentReceiptTarget(payload)).toBeNull();
});

test('normalizes a GitHub PR inline comment using its PR target and distinct idempotency key', () => {
  const inlinePayload = {
    action: 'created',
    repository: { id: 42, full_name: 'owner/repository' },
    pull_request: { number: 7, head: { sha: 'a'.repeat(40) } },
    comment: {
      id: 100,
      body: '@deepauto fix this null access and push',
      user: { id: 8 },
      path: 'apps/gateway/src/app.ts',
      side: 'RIGHT',
      line: 42,
      commit_id: 'b'.repeat(40),
    },
  };
  const input = {
    workspaceId: 'workspace-1',
    deliveryId: 'delivery-inline-1',
    receivedAt: '2026-10-20T00:00:00.000Z',
    botMention: '@deepauto',
  };

  expect(
    normalizeGitHubPullRequestReviewComment(inlinePayload, input),
  ).toMatchObject({
    source: 'github',
    anchor: 'comment',
    conversationKey: 'github:42:7',
    instruction: 'fix this null access and push',
    idempotencyKey: 'github:review-comment:100',
  });
  expect(getGitHubPullRequestReviewCommentReceiptTarget(inlinePayload)).toEqual(
    {
      repository: 'owner/repository',
      issueNumber: 7,
    },
  );
});

test('rejects inline comments with a receipt marker or incomplete PR context', () => {
  const inlinePayload = {
    action: 'created',
    repository: { id: 42 },
    pull_request: { number: 7, head: { sha: 'a'.repeat(40) } },
    comment: {
      id: 100,
      body: `@deepauto fix this\n${deepAutoReceiptMarker}`,
      user: { id: 8 },
      path: 'apps/gateway/src/app.ts',
      commit_id: 'b'.repeat(40),
    },
  };

  expect(
    normalizeGitHubPullRequestReviewComment(inlinePayload, {
      workspaceId: 'workspace-1',
      deliveryId: 'delivery-inline-1',
      receivedAt: '2026-10-20T00:00:00.000Z',
      botMention: '@deepauto',
    }),
  ).toBeNull();
  expect(
    getGitHubPullRequestReviewCommentReceiptTarget(inlinePayload),
  ).toBeNull();
});

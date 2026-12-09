import { afterAll, beforeEach, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { createGatewayApp } from '../../apps/gateway/src/app';
import { createPrismaClient, getTestEnvironment } from '../../packages/db/src';

const environment = getTestEnvironment();
const prisma = createPrismaClient(environment.databaseUrl);
const testPrefix = `pr-review-ingress-${crypto.randomUUID()}`;
const workspaceId = `${testPrefix}-workspace`;
const webhookSecret = 'test-review-webhook-secret';
const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);

function reviewPayload(userId = 8) {
  return {
    action: 'created',
    repository: { id: 42, full_name: 'deepauto/test-repository' },
    issue: { number: 7, pull_request: {} },
    comment: {
      id: 99,
      body: '@deepauto review',
      user: { id: userId },
    },
  };
}

function signedRequest(payload: unknown, deliveryId: string): Request {
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', webhookSecret)
    .update(body)
    .digest('hex')}`;
  return new Request('http://localhost/github/webhooks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-delivery': deliveryId,
      'x-github-event': 'issue_comment',
      'x-hub-signature-256': signature,
    },
    body,
  });
}

beforeEach(async () => {
  await prisma.auditEvent.deleteMany({ where: { workspaceId } });
  await prisma.prReviewExecution.deleteMany({ where: { workspaceId } });
  await prisma.workspaceRepository.deleteMany({ where: { workspaceId } });
  await prisma.workspaceMember.deleteMany({ where: { workspaceId } });
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
});

afterAll(async () => {
  await prisma.$disconnect();
});

test('rejects an invalid signature before PR lookup or persistence', async () => {
  let readCount = 0;
  const app = createGatewayApp({
    prisma,
    githubWebhookSecret: webhookSecret,
    githubWorkspaceId: workspaceId,
    githubBotMention: '@deepauto',
    githubPullRequestReviewReader: {
      read: async () => {
        readCount += 1;
        throw new Error('Reader must not run');
      },
    },
  });
  const response = await app.fetch(
    new Request('http://localhost/github/webhooks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': `${testPrefix}-bad-signature`,
        'x-github-event': 'issue_comment',
        'x-hub-signature-256': 'sha256=invalid',
      },
      body: JSON.stringify(reviewPayload()),
    }),
  );
  expect(response.status).toBe(401);
  expect(readCount).toBe(0);
  expect(await prisma.prReviewExecution.count({ where: { workspaceId } })).toBe(
    0,
  );
});

test('creates one pending review execution for a signed authorized fork PR command', async () => {
  await prisma.workspace.create({ data: { id: workspaceId } });
  const member = await prisma.workspaceMember.create({
    data: { workspaceId, githubUserId: '8' },
  });
  await prisma.workspaceRepository.create({
    data: { workspaceId, providerRepositoryId: '42' },
  });
  let readCount = 0;
  let currentHeadSha = headSha;
  const app = createGatewayApp({
    prisma,
    githubWebhookSecret: webhookSecret,
    githubWorkspaceId: workspaceId,
    githubBotMention: '@deepauto',
    githubPullRequestReviewReader: {
      read: async () => {
        readCount += 1;
        return {
          baseRepositoryId: '42',
          headRepositoryId: '43',
          baseSha,
          headSha: currentHeadSha,
          isFork: true,
        };
      },
    },
    pilotAdmission: {
      enabled: true,
      allowedWorkspaceIds: [workspaceId],
      allowedMemberIds: [member.id],
      allowedRepositoryIds: ['42'],
    },
  });

  const first = await app.fetch(
    signedRequest(reviewPayload(), `${testPrefix}-delivery-1`),
  );
  const duplicate = await app.fetch(
    signedRequest(reviewPayload(), `${testPrefix}-delivery-1`),
  );
  const sameHead = await app.fetch(
    signedRequest(reviewPayload(), `${testPrefix}-delivery-2`),
  );
  currentHeadSha = 'c'.repeat(40);
  const replayAfterUpdate = await app.fetch(
    signedRequest(reviewPayload(), `${testPrefix}-delivery-1`),
  );

  expect(first.status).toBe(202);
  expect(await first.json()).toEqual({ status: 'accepted', created: true });
  expect(await duplicate.json()).toEqual({
    status: 'accepted',
    created: false,
  });
  expect(await sameHead.json()).toEqual({ status: 'accepted', created: false });
  expect(await replayAfterUpdate.json()).toEqual({
    status: 'accepted',
    created: false,
  });
  expect(readCount).toBe(2);
  expect(
    await prisma.prReviewExecution.findMany({ where: { workspaceId } }),
  ).toMatchObject([
    {
      actorId: member.id,
      providerRepositoryId: '42',
      pullRequestNumber: 7,
      baseSha,
      headSha,
      status: 'PENDING',
    },
  ]);
  expect(
    await prisma.job.count({ where: { invocation: { workspaceId } } }),
  ).toBe(0);
});

test('rejects an unlinked sender before reading protected PR metadata', async () => {
  await prisma.workspace.create({ data: { id: workspaceId } });
  await prisma.workspaceRepository.create({
    data: { workspaceId, providerRepositoryId: '42' },
  });
  let readCount = 0;
  const app = createGatewayApp({
    prisma,
    githubWebhookSecret: webhookSecret,
    githubWorkspaceId: workspaceId,
    githubBotMention: '@deepauto',
    githubPullRequestReviewReader: {
      read: async () => {
        readCount += 1;
        throw new Error('Reader must not run');
      },
    },
  });

  const response = await app.fetch(
    signedRequest(reviewPayload(999), `${testPrefix}-unauthorized`),
  );
  expect(response.status).toBe(403);
  expect(readCount).toBe(0);
  expect(await prisma.prReviewExecution.count({ where: { workspaceId } })).toBe(
    0,
  );
});

test('rejects a PR whose GitHub base repository ID differs from the allowlist', async () => {
  await prisma.workspace.create({ data: { id: workspaceId } });
  await prisma.workspaceMember.create({
    data: { workspaceId, githubUserId: '8' },
  });
  await prisma.workspaceRepository.create({
    data: { workspaceId, providerRepositoryId: '42' },
  });
  const app = createGatewayApp({
    prisma,
    githubWebhookSecret: webhookSecret,
    githubWorkspaceId: workspaceId,
    githubBotMention: '@deepauto',
    githubPullRequestReviewReader: {
      read: async () => ({
        baseRepositoryId: '99',
        headRepositoryId: '43',
        baseSha,
        headSha,
        isFork: true,
      }),
    },
  });

  const response = await app.fetch(
    signedRequest(reviewPayload(), `${testPrefix}-repository-mismatch`),
  );
  expect(response.status).toBe(403);
  expect(await prisma.prReviewExecution.count({ where: { workspaceId } })).toBe(
    0,
  );
});

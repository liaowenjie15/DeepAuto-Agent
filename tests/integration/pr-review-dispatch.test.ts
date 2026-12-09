import { afterAll, beforeEach, expect, test } from 'bun:test';
import {
  acceptPrReviewCallback,
  claimNextPrReview,
  consumePrReviewBootstrap,
  createOrGetPrReviewExecution,
  createPrismaClient,
  getActivePrReviewRun,
  getTestEnvironment,
  recordPrReviewDispatchOutcome,
} from '../../packages/db/src';

const prisma = createPrismaClient(getTestEnvironment().databaseUrl);
const prefix = `pr-review-dispatch-${crypto.randomUUID()}`;
const workspaceId = `${prefix}-workspace`;
const baseSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const runId = 12345n;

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

async function pendingReview() {
  await prisma.workspace.create({ data: { id: workspaceId } });
  const member = await prisma.workspaceMember.create({
    data: { workspaceId, githubUserId: '8' },
  });
  await prisma.workspaceRepository.create({
    data: { workspaceId, providerRepositoryId: '42' },
  });
  const created = await createOrGetPrReviewExecution(prisma, {
    workspaceId,
    actorId: member.id,
    providerActorId: '8',
    providerRepositoryId: '42',
    repositoryFullName: 'deepauto/test-repository',
    pullRequestNumber: 7,
    baseSha,
    headSha,
    sourceEventId: `${prefix}-delivery`,
  });
  if (created.status !== 'accepted') throw new Error('Test setup failed');
  return { member, executionId: created.executionId };
}

test('one worker claims a review and one OIDC run consumes the capability', async () => {
  const { executionId } = await pendingReview();
  const repository = { id: '42', fullName: 'deepauto/test-repository' };
  const claimed = await claimNextPrReview(prisma, repository);
  expect(claimed?.id).toBe(executionId);
  expect(await claimNextPrReview(prisma, repository)).toBeNull();
  if (!claimed) throw new Error('Review was not claimed');
  const wrong = await consumePrReviewBootstrap(prisma, {
    executionId,
    capability: 'x'.repeat(64),
    runId,
    runAttempt: 1,
    repositoryId: '42',
  });
  expect(wrong).toBeNull();
  const bootstrap = await consumePrReviewBootstrap(prisma, {
    executionId,
    capability: claimed.bootstrapCapability,
    runId,
    runAttempt: 1,
    repositoryId: '42',
  });
  expect(bootstrap).toMatchObject({ workspaceId, baseSha, headSha });
  expect(
    await consumePrReviewBootstrap(prisma, {
      executionId,
      capability: claimed.bootstrapCapability,
      runId: 999n,
      runAttempt: 1,
      repositoryId: '42',
    }),
  ).toBeNull();
  await recordPrReviewDispatchOutcome(prisma, executionId, true);
  expect(await getActivePrReviewRun(prisma, executionId, runId, 1)).toBe(true);
  expect(await getActivePrReviewRun(prisma, executionId, runId, 2)).toBe(false);
});

test('does not dispatch when the requesting member has been relinked', async () => {
  const { member, executionId } = await pendingReview();
  await prisma.workspaceMember.update({
    where: { id: member.id },
    data: { githubUserId: 'different-user' },
  });
  expect(
    await claimNextPrReview(prisma, {
      id: '42',
      fullName: 'deepauto/test-repository',
    }),
  ).toBeNull();
  expect(
    (await prisma.prReviewExecution.findUnique({ where: { id: executionId } }))
      ?.status,
  ).toBe('FAILED');
});

test('callback accepts the bound SHA once and rejects replay or a different run', async () => {
  const { member, executionId } = await pendingReview();
  const claimed = await claimNextPrReview(prisma, {
    id: '42',
    fullName: 'deepauto/test-repository',
  });
  if (!claimed) throw new Error('Review was not claimed');
  await consumePrReviewBootstrap(prisma, {
    executionId,
    capability: claimed.bootstrapCapability,
    runId,
    runAttempt: 1,
    repositoryId: '42',
  });
  const result = {
    subject: {
      schemaVersion: 1 as const,
      workspaceId,
      actorId: member.id,
      repositoryId: '42',
      pullRequestNumber: 7,
      baseSha,
      headSha,
      diffSha256: 'c'.repeat(64),
      changedFiles: [{ path: 'src/a.ts', kind: 'text' as const }],
    },
    status: 'completed' as const,
    coverage: [{ path: 'src/a.ts', status: 'reviewed' as const }],
    findings: [],
    testGaps: [],
    checks: [],
  };
  expect(
    await acceptPrReviewCallback(prisma, {
      executionId,
      runId: 999n,
      runAttempt: 1,
      result,
    }),
  ).toBe(false);
  expect(
    await acceptPrReviewCallback(prisma, {
      executionId,
      runId,
      runAttempt: 1,
      result: {
        ...result,
        subject: { ...result.subject, headSha: 'd'.repeat(40) },
      },
    }),
  ).toBe(false);
  expect(
    await acceptPrReviewCallback(prisma, {
      executionId,
      runId,
      runAttempt: 1,
      result,
    }),
  ).toBe(true);
  expect(
    await acceptPrReviewCallback(prisma, {
      executionId,
      runId,
      runAttempt: 1,
      result,
    }),
  ).toBe(false);
  expect(
    (await prisma.prReviewExecution.findUnique({ where: { id: executionId } }))
      ?.status,
  ).toBe('COMPLETED');
});

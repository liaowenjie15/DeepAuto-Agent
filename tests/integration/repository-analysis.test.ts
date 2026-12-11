import { afterAll, beforeEach, expect, test } from 'bun:test';
import { createPrismaClient, getTestEnvironment, createLarkTokenCipher, createOrGetLarkMessage,
  createLarkRepositoryAnalysis, queryLarkRepositoryAnalysis, beginJobAttempt, startExecution,
  createExecutionBootstrapCapability, consumeExecutionBootstrapCapability, getActiveExecutionBootstrap,
  getRepositoryAnalysisBootstrap, registerRepositoryAnalysisView, reserveRepositoryAnalysisModelCall,
  startRepositoryAnalysisRead, settleRepositoryAnalysisModelCall, acceptRepositoryAnalysisCallback, analysisAAD,
  requestJobCancellation, type ConversationScope, type RepositoryAnalysisConfiguration } from '../../packages/db/src';
import { repositoryAnalysisBudgetDefaults, createExecutionCapabilitySnapshot, resolveExecutionCapability } from '../../packages/contracts/src';

const prisma = createPrismaClient(getTestEnvironment().databaseUrl);
const prefix = `analysis-${crypto.randomUUID()}`;
const workspaceId = `${prefix}-workspace`; const actorId = `${prefix}-actor`;
const scope: ConversationScope = { workspaceId, actorId, appId: `${prefix}-app`, tenantKey: `${prefix}-tenant`,
  senderOpenId: 'ou-analysis-self', conversationKey: `feishu:${prefix}:chat` };
const cipher = createLarkTokenCipher(Buffer.alloc(32, 11).toString('base64'));
let baseReads = 0;
const config: RepositoryAnalysisConfiguration = { enabled: true, repository: 'deepauto/test', repositoryId: '42', cipher,
  allowedGroupChatIds: ['chat'], readBase: async () => { baseReads++; return { repositoryId: '42', ref: 'main', sha: 'a'.repeat(40) }; },
  readLatestPullRequest: async () => null };
async function inbound(text: string, override: Partial<ConversationScope> = {}) {
  const current = { ...scope, ...override }; const event = crypto.randomUUID();
  const message = await createOrGetLarkMessage(prisma, { authorized: { source: 'feishu', workspaceId,
    actorId: current.actorId, memberRole: 'MEMBER', conversationKey: current.conversationKey, anchor: 'message',
    instruction: text, sourceEventId: event, receivedAt: new Date().toISOString() },
    anchor: { appId: current.appId, tenantKey: current.tenantKey, chatId: 'chat', messageId: event },
    senderOpenId: current.senderOpenId, chatType: 'group' });
  await prisma.larkMessage.update({ where: { invocationId: message.invocationId }, data: { processingState: 'CLAIMED' } });
  return message.invocationId;
}
async function queued() {
  const invocation = await inbound('/analyze 解释任务取消调用链');
  const result = await createLarkRepositoryAnalysis(prisma, config, scope, invocation, '解释任务取消调用链', repositoryAnalysisBudgetDefaults.low);
  expect(result).not.toBeNull();
  const row = await prisma.repositoryAnalysis.findUniqueOrThrow({ where: { publicId: result!.publicId } });
  return { row, invocation };
}
async function active() {
  const { row, invocation } = await queued();
  const attempt = await beginJobAttempt(prisma, row.jobId); expect(attempt).not.toBeNull();
  const bootstrap = createExecutionBootstrapCapability();
  const execution = await startExecution(prisma, { attemptId: attempt!.id,
    callbackExpiresAt: new Date(Date.now() + 3_600_000), bootstrapCapabilityHash: bootstrap.hash,
    bootstrapExpiresAt: new Date(Date.now() + 300_000), capabilitySnapshot: createExecutionCapabilitySnapshot(resolveExecutionCapability('repository.analyze.v1')) });
  const identity = { executionId: execution.id, runId: 4242n, runAttempt: 1 };
  // The generic workflow must not consume the dedicated capability.
  expect(await consumeExecutionBootstrapCapability(prisma, execution.id, bootstrap.value, identity.runId, 1)).toBe(false);
  expect(await consumeExecutionBootstrapCapability(prisma, execution.id, bootstrap.value, identity.runId, 1, new Date(), 'repository.analyze.v1')).toBe(true);
  expect(await getActiveExecutionBootstrap(prisma, execution.id)).toBeNull();
  expect(await getRepositoryAnalysisBootstrap(prisma, identity, '42', cipher)).not.toBeNull();
  expect(await startRepositoryAnalysisRead(prisma, identity, '42')).not.toBeNull();
  return { row, invocation, identity };
}
const result = (status: 'completed' | 'incomplete' = 'completed') => ({ version: 'repository-analysis-result.v1', status,
  safeSummary: '取消意图由受控事务保存。', evidence: [{ path: 'src/control.ts', startLine: 1, endLine: 2, reason: '保存取消意图' }],
  inspectedScope: ['src/control.ts'], uncoveredReasons: status === 'incomplete' ? ['调用方尚未检查'] : ['仅静态分析'],
  repository: config.repository, fixedCommit: 'a'.repeat(40), completedAt: new Date().toISOString(),
  usedBudget: { inputTokens: 0, outputTokens: 0, files: 1, sourceBytes: 100, toolCalls: 1 } });
const view = { files: [{ path: 'src/control.ts', lines: 5 }], sourceBytes: 100, toolCalls: 1,
  softLimitReached: false, visitedPathHashes: ['b'.repeat(64)] };

beforeEach(async () => {
  baseReads = 0;
  await prisma.analysisModelReservation.deleteMany({ where: { analysis: { workspaceId } } });
  await prisma.repositoryAnalysis.deleteMany({ where: { workspaceId } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId } });
  await prisma.invocation.deleteMany({ where: { workspaceId } });
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.workspace.create({ data: { id: workspaceId, members: { create: { id: actorId, larkOpenId: scope.senderOpenId, role: 'MEMBER' } },
    repositories: { create: { providerRepositoryId: '42', enabled: true } } } });
});
afterAll(async () => { await prisma.$disconnect(); });

test('admission rejects before provider probing and never creates a PR task for read-only analysis', async () => {
  const invocation = await inbound('/analyze 解释任务取消调用链');
  expect(await createLarkRepositoryAnalysis(prisma, config, { ...scope, senderOpenId: 'ou-other' }, invocation, '解释代码', repositoryAnalysisBudgetDefaults.low)).toBeNull();
  expect(baseReads).toBe(0);
  expect(await createLarkRepositoryAnalysis(prisma, config, scope, invocation, '解释代码', { ...repositoryAnalysisBudgetDefaults.low, maxFiles: 201 })).toBeNull();
  expect(baseReads).toBe(0);
  const created = await createLarkRepositoryAnalysis(prisma, config, scope, invocation, '解释代码', repositoryAnalysisBudgetDefaults.low);
  expect(created).not.toBeNull();
  const repeated = await createLarkRepositoryAnalysis(prisma, config, scope, invocation, '解释代码', repositoryAnalysisBudgetDefaults.low);
  expect(repeated?.publicId).toBe(created!.publicId);
  expect(repeated?.created).toBe(false);
  const job = await prisma.job.findUniqueOrThrow({ where: { invocationId: invocation } });
  expect(job.capabilityId).toBe('repository.analyze.v1');
  expect(await prisma.outboxEvent.count({ where: { jobId: job.id, kind: 'JOB_ENQUEUE' } })).toBe(1);
});
test('requires the trusted view and cumulative reservations before model calls and callback', async () => {
  const { row, identity } = await active();
  expect(await reserveRepositoryAnalysisModelCall(prisma, identity, '42', 1000, 100)).toBeNull();
  expect(await acceptRepositoryAnalysisCallback(prisma, identity, '42', cipher, result())).toBe(false);
  expect(await registerRepositoryAnalysisView(prisma, identity, '42', cipher, view)).toBe(true);
  expect(await registerRepositoryAnalysisView(prisma, identity, '42', cipher, view)).toBe(false);
  const reservation = await reserveRepositoryAnalysisModelCall(prisma, identity, '42', 19_000, 1000);
  expect(reservation).not.toBeNull();
  expect(await reserveRepositoryAnalysisModelCall(prisma, identity, '42', 2000, 100)).toBeNull();
  expect(await settleRepositoryAnalysisModelCall(prisma, reservation!.id, { inputTokens: 1000, outputTokens: 100 })).toBe(true);
  expect(await settleRepositoryAnalysisModelCall(prisma, reservation!.id, { inputTokens: 1000, outputTokens: 100 })).toBe(false);
  expect(await acceptRepositoryAnalysisCallback(prisma, identity, '42', cipher, { ...result(), evidence: [{ ...result().evidence[0], endLine: 6 }] })).toBe(false);
  expect(await acceptRepositoryAnalysisCallback(prisma, identity, '42', cipher, result('incomplete'))).toBe(true);
  expect(await acceptRepositoryAnalysisCallback(prisma, identity, '42', cipher, result())).toBe(false);
  const saved = await prisma.repositoryAnalysis.findUniqueOrThrow({ where: { id: row.id } });
  expect(saved.reportEncrypted).not.toContain(result().safeSummary);
  const report = JSON.parse(cipher.decrypt(saved.reportEncrypted!, analysisAAD(saved, 'report')));
  expect(report.usedBudget.inputTokens).toBe(1000);
  const continuationMessage = await inbound(`/analyze continue ${saved.publicId} medium`);
  const continued = await createLarkRepositoryAnalysis(prisma, config, scope, continuationMessage, 'continue', repositoryAnalysisBudgetDefaults.medium, saved.publicId);
  expect(continued).not.toBeNull();
  const child = await prisma.repositoryAnalysis.findUniqueOrThrow({ where: { publicId: continued!.publicId } });
  expect(child.fixedCommit).toBe(saved.fixedCommit);
  const checkpoint = JSON.parse(cipher.decrypt(child.checkpointEncrypted!, analysisAAD(child, 'checkpoint')));
  expect(checkpoint.visitedPathHashes).toEqual(view.visitedPathHashes);
  expect(checkpoint.inspectedScope).toEqual(['src/control.ts']);
  expect(checkpoint.usedBudget.inputTokens).toBe(1000);
  expect(await createLarkRepositoryAnalysis(prisma, config, scope, await inbound('/analyze continue'), 'continue', repositoryAnalysisBudgetDefaults.low, saved.publicId)).toBeNull();
  expect(await queryLarkRepositoryAnalysis(prisma, config, { ...scope, conversationKey: 'different' }, continuationMessage, saved.publicId)).toBeNull();
});
test('a cancellation intent prevents report completion', async () => {
  const { row, identity } = await active();
  expect(await registerRepositoryAnalysisView(prisma, identity, '42', cipher, view)).toBe(true);
  await requestJobCancellation(prisma, { jobId: row.jobId, requestedByActorId: actorId });
  expect(await acceptRepositoryAnalysisCallback(prisma, identity, '42', cipher, result())).toBe(false);
  expect((await prisma.job.findUniqueOrThrow({ where: { id: row.jobId } })).status).toBe('RUNNING');
});

test('revoked repositories reject report storage and authorization-bound detail queries', async () => {
  const { row, identity } = await active();
  expect(await registerRepositoryAnalysisView(prisma, identity, '42', cipher, view)).toBe(true);
  await prisma.workspaceRepository.updateMany({ where: { workspaceId, providerRepositoryId: '42' }, data: { enabled: false } });
  expect(await acceptRepositoryAnalysisCallback(prisma, identity, '42', cipher, result())).toBe(false);
  expect((await prisma.repositoryAnalysis.findUniqueOrThrow({ where: { id: row.id } })).reportEncrypted).toBeNull();
  const query = await inbound(`/analysis ${row.publicId}`);
  expect(await queryLarkRepositoryAnalysis(prisma, config, scope, query, row.publicId)).toBeNull();
});

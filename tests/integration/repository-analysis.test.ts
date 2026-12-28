import { afterAll, beforeEach, expect, test } from 'bun:test';
import { createPrismaClient, getTestEnvironment, createLarkTokenCipher, createOrGetLarkMessage,
  createLarkRepositoryAnalysis, queryLarkRepositoryAnalysis, beginJobAttempt, startExecution,
  createExecutionBootstrapCapability, consumeExecutionBootstrapCapability, getActiveExecutionBootstrap,
  getRepositoryAnalysisBootstrap, registerRepositoryAnalysisView, reserveRepositoryAnalysisModelCall,
  startRepositoryAnalysisRead, settleRepositoryAnalysisModelCall, acceptRepositoryAnalysisCallback, analysisAAD,
  prepareLarkAnalysisSupplements, executionBindingSelect, recordExternalExecutionTerminalStatus, requestJobCancellation, type ConversationScope, type RepositoryAnalysisConfiguration } from '../../packages/db/src';
import { repositoryAnalysisBudgetDefaults, createExecutionCapabilitySnapshot, resolveExecutionCapability } from '../../packages/contracts/src';

const prisma = createPrismaClient(getTestEnvironment().databaseUrl);
const prefix = `analysis-${crypto.randomUUID()}`;
const workspaceId = `${prefix}-workspace`; const actorId = `${prefix}-actor`;
const scope: ConversationScope = { workspaceId, actorId, appId: `${prefix}-app`, tenantKey: `${prefix}-tenant`,
  senderOpenId: 'ou-analysis-self', conversationKey: `feishu:${prefix}-app:${prefix}-tenant:chat:topic` };
const cipher = createLarkTokenCipher(Buffer.alloc(32, 11).toString('base64'));
let baseReads = 0;
const config: RepositoryAnalysisConfiguration = { enabled: true, repository: 'deepauto/test', repositoryId: '42', cipher,
  allowedGroupChatIds: ['chat'], readBase: async () => { baseReads++; return { repositoryId: '42', ref: 'main', sha: 'a'.repeat(40) }; },
  readLatestPullRequest: async () => null };
async function inbound(text: string, override: Partial<ConversationScope> = {}) {
  const current = { ...scope, ...override }; const event = crypto.randomUUID();
  const message = await createOrGetLarkMessage(prisma, { authorized: { source: 'feishu', workspaceId,
    actorId: current.actorId, memberRole: 'MEMBER', conversationKey: current.conversationKey, anchor: 'message',
    instruction: text, sourceEventId: `${current.appId}:${current.tenantKey}:${event}`, receivedAt: new Date().toISOString() },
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
async function active(supplements = false, existing?: Awaited<ReturnType<typeof queued>>) {
  const { row, invocation } = existing ?? await queued();
  const attempt = await beginJobAttempt(prisma, row.jobId); expect(attempt).not.toBeNull();
  const bootstrap = createExecutionBootstrapCapability();
  const execution = await startExecution(prisma, { attemptId: attempt!.id,
    callbackExpiresAt: new Date(Date.now() + 3_600_000), bootstrapCapabilityHash: bootstrap.hash,
    bootstrapExpiresAt: new Date(Date.now() + 300_000), capabilitySnapshot: createExecutionCapabilitySnapshot(resolveExecutionCapability('repository.analyze.v1')) });
  const identity = { executionId: execution.id, runId: 4242n + BigInt(row.segment - 1), runAttempt: 1 };
  // The generic workflow must not consume the dedicated capability.
  expect(await consumeExecutionBootstrapCapability(prisma, execution.id, bootstrap.value, identity.runId, 1)).toBe(false);
  expect(await consumeExecutionBootstrapCapability(prisma, execution.id, bootstrap.value, identity.runId, 1, new Date(),
    supplements ? { analysisRepositoryId: config.repositoryId, analysisSupplements: true } : 'repository.analyze.v1')).toBe(true);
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
  await prisma.invocation.deleteMany({ where: {workspaceId,larkMessage:{is:{kind:'SUPPLEMENT'}}} });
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

async function analysisWithSupplements() {
  const run = await active(true);
  const target = await prisma.larkMessage.findUniqueOrThrow({ where: { invocationId: run.invocation } });
  const member = await prisma.workspaceMember.create({data: {
    workspaceId, larkOpenId:'ou-other', githubUserId:'83', githubLogin:'synthetic',
  }});
  const binding = await prisma.gitHubIdentityBinding.create({data:{
    actorId:member.id, workspaceId, githubUserId:'83', githubLogin:'synthetic',
  }});
  const repository = {repository:config.repository,repositoryId:config.repositoryId};
  const access = {...scope,allowedGroupChatIds:config.allowedGroupChatIds,hasPermission: async (identity: {githubUserId:string}) => identity.githubUserId === '83'};
  const add = async (instruction:string) => {
    const messageId = crypto.randomUUID();
    const message = await createOrGetLarkMessage(prisma, {
      authorized:{source:'feishu',workspaceId,actorId:member.id,memberRole:'MEMBER',conversationKey:scope.conversationKey,
        anchor:'message',instruction,sourceEventId:`${scope.appId}:${scope.tenantKey}:${messageId}`,receivedAt:new Date().toISOString()},
      anchor:{appId:scope.appId,tenantKey:scope.tenantKey,chatId:'chat',messageId},
      senderOpenId:'ou-other', chatType:'group',
      chatReply:{rootMessageId:'topic',parentMessageId:target.messageId,allowedGroupChatIds:config.allowedGroupChatIds,
        analysisRepository:repository,canAccept:()=>true},
    });
    expect(message.kind).toBe('SUPPLEMENT');
    return message.larkMessageId;
  };
  const state = (id:string) => prisma.larkMessage.findUniqueOrThrow({where:{id}});
  const prepare = (request:Parameters<typeof prepareLarkAnalysisSupplements>[4]) =>
    prepareLarkAnalysisSupplements(prisma,run.identity,repository,access,request);
  const generate = (generation:1|2, input = 5000) => prepare({action:'generate',generation,outputTokens:500,measureInput:()=>input});
  const register = () => registerRepositoryAnalysisView(prisma,run.identity,'42',cipher,view);
  return {...run, binding, add, state, prepare, generate, register, access, repository};
}

test('选材不消费补充，两轮共用材料和任务且只有最终轮次能消费', async () => {
  const run = await analysisWithSupplements();
  const first = await run.add('检查 OAuth 权限');
  const selection = await run.prepare({action:'selection'});
  expect(selection?.kind === 'selection' && selection.terms.includes('oauth')).toBe(true);
  expect((await run.state(first)).supplementState).toBe('PENDING');
  expect(await run.register()).toBe(true);
  const earlier = await run.add('再看看接口和缓存');
  expect(await run.generate(1)).toMatchObject({kind:'generate',supplements:['检查 OAuth 权限','再看看接口和缓存']});
  expect(await run.generate(1)).toBeNull();
  const late = await run.add('再说明取消逻辑');
  expect(await run.prepare({action:'after-first'})).toEqual({kind:'second'});
  expect((await run.state(await run.add('关窗后发送'))).supplementState).toBe('NOT_INCLUDED');
  expect(await run.register()).toBe(false);
  expect(await run.generate(2)).toMatchObject({kind:'generate',supplements:['检查 OAuth 权限','再看看接口和缓存','再说明取消逻辑']});
  expect(await run.generate(2)).toBeNull();
  expect(await acceptRepositoryAnalysisCallback(prisma,run.identity,'42',cipher,{...result(),generation:1})).toBe(false);
  expect(await acceptRepositoryAnalysisCallback(prisma,run.identity,'42',cipher,{...result(),generation:2})).toBe(true);
  for (const id of [first,earlier,late]) expect((await run.state(id)).supplementState).toBe('CONSUMED');
  expect(await prisma.analysisModelReservation.count({where:{analysisId:run.row.id}})).toBe(2);
});

test('仅第二轮预留明确超额时保留首版，续接排除未纳入内容并复核权限', async () => {
  const run = await analysisWithSupplements();
  const included = await run.add('再看缓存');
  expect(await run.register()).toBe(true);
  expect((await run.generate(1))?.kind).toBe('generate');
  const late = await run.add('再看接口');
  expect(await run.prepare({action:'after-first'})).toEqual({kind:'second'});
  expect(await run.generate(2,16000)).toEqual({kind:'budget'});
  expect(await run.state(late)).toMatchObject({supplementState:'NOT_INCLUDED',supplementExclusionReason:'ANALYSIS_MODEL_BUDGET'});
  expect(await acceptRepositoryAnalysisCallback(prisma,run.identity,'42',cipher,{...result('incomplete'),generation:1})).toBe(true);
  expect((await run.state(included)).supplementState).toBe('CONSUMED');
  const invocation = await inbound(`/analyze continue ${run.row.publicId} medium`);
  const next = await createLarkRepositoryAnalysis(prisma,config,scope,invocation,'continue',repositoryAnalysisBudgetDefaults.medium,run.row.publicId);
  if (!next) throw new Error('未生成续接任务');
  const row = await prisma.repositoryAnalysis.findUniqueOrThrow({where:{publicId:next.publicId}});
  const child = await active(true,{row,invocation});
  const selection = await prepareLarkAnalysisSupplements(prisma,child.identity,run.repository,run.access,{action:'selection'});
  expect(selection).toEqual({kind:'selection',terms:['cache']});
  await prisma.gitHubIdentityBinding.update({where:{id:run.binding.id},data:{version:{increment:1}}});
  expect(await registerRepositoryAnalysisView(prisma,child.identity,'42',cipher,view)).toBe(true);
  expect(await prepareLarkAnalysisSupplements(prisma,child.identity,run.repository,run.access,
    {action:'generate',generation:1,outputTokens:500,measureInput:()=>5000})).toMatchObject({kind:'generate',supplements:[]});
});

test('第二轮取件前撤权，首版仍可结算且不能把撤权误报为额度不足', async () => {
  const run = await analysisWithSupplements();
  expect(await run.register()).toBe(true);
  expect((await run.generate(1))?.kind).toBe('generate');
  const id = await run.add('再看错误处理');
  expect(await run.prepare({action:'after-first'})).toEqual({kind:'second'});
  run.access.hasPermission = async () => false;
  expect(await run.generate(2)).toEqual({kind:'final'});
  expect(await run.state(id)).toMatchObject({supplementState:'NOT_INCLUDED',supplementExclusionReason:null});
  expect(await prisma.analysisModelReservation.count({where:{analysisId:run.row.id}})).toBe(1);
  expect(await acceptRepositoryAnalysisCallback(prisma,run.identity,'42',cipher,{...result(),generation:1})).toBe(true);
});

test('首轮超时只保存未完成的检查点，不确认已取件补充或误报模型额度不足', async () => {
  const run = await analysisWithSupplements();
  const started = await run.add('检查读写范围');
  expect(await run.register()).toBe(true);
  expect((await run.generate(1))?.kind).toBe('generate');
  const pending = await run.add('检查重试机制');
  const timeout = {...result('incomplete'),safeSummary:'本段达到时间上限，尚未形成结论。',evidence:[]};
  const accept = () => acceptRepositoryAnalysisCallback(prisma,run.identity,'42',cipher,timeout);
  expect(await accept()).toBe(false);
  const elapsed = repositoryAnalysisBudgetDefaults.low.timeoutSeconds + 1;
  await prisma.repositoryAnalysis.update({where:{id:run.row.id},data:{startedAt:new Date(Date.now()-elapsed*1000)}});
  expect(await acceptRepositoryAnalysisCallback(prisma,run.identity,'42',cipher,{...timeout,generation:1})).toBe(false);
  expect(await accept()).toBe(true);
  expect(await run.state(started)).toMatchObject({supplementState:'UNKNOWN',supplementExclusionReason:null});
  expect(await run.state(pending)).toMatchObject({supplementState:'NOT_INCLUDED',supplementExclusionReason:null});
  const closed = await prisma.repositoryAnalysis.findUniqueOrThrow({where:{id:run.row.id}});
  expect(closed.supplementPhase).toBe('CLOSED');
  expect(closed.checkpointEncrypted).not.toBeNull();
  expect(await accept()).toBe(false);
});

test('远端取消时已取件的要求标记未知，未取件的要求明确未纳入，迟到回调不能再次结算', async () => {
  const run = await analysisWithSupplements();
  const started = await run.add('检查读写范围');
  expect(await run.register()).toBe(true);
  expect((await run.generate(1))?.kind).toBe('generate');
  const pending = await run.add('检查重试机制');
  await requestJobCancellation(prisma,{jobId:run.row.jobId,requestedByActorId:actorId});
  const binding = await prisma.execution.findUniqueOrThrow({where:{id:run.identity.executionId},select:executionBindingSelect});
  expect(await recordExternalExecutionTerminalStatus(prisma,{
    executionId:run.identity.executionId,binding,status:'CANCELLED',reason:'Synthetic cancellation',
  })).toBe(true);
  expect((await run.state(started)).supplementState).toBe('UNKNOWN');
  expect((await run.state(pending)).supplementState).toBe('NOT_INCLUDED');
  expect(await prisma.repositoryAnalysis.findUniqueOrThrow({where:{id:run.row.id}})).toMatchObject({
    supplementPhase:'CLOSED',reportEncrypted:null,
  });
  expect(await acceptRepositoryAnalysisCallback(prisma,run.identity,'42',cipher,{...result(),generation:1})).toBe(false);
});

test('核权期间解绑或取消不能将补充投递给模型', async () => {
  const run = await analysisWithSupplements();
  const id = await run.add('再看授权');
  expect(await run.register()).toBe(true);
  run.access.hasPermission = async () => {
    await prisma.gitHubIdentityBinding.update({where:{id:run.binding.id},data:{invalidatedAt:new Date()}});
    return true;
  };
  expect(await run.generate(1)).toMatchObject({kind:'generate',supplements:[]});
  expect((await run.state(id)).supplementState).toBe('NOT_INCLUDED');
  await requestJobCancellation(prisma,{jobId:run.row.jobId,requestedByActorId:actorId});
  expect(await run.prepare({action:'after-first'})).toBeNull();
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

import { createExecutionCapabilitySnapshot, resolveExecutionCapability } from '../../packages/contracts/src';
import { beforeEach, afterAll, expect, test } from 'bun:test';
import { createPrismaClient, getTestEnvironment, createLarkTokenCipher, createOrGetLarkMessage,
  claimNextAttachmentMessage, resolveAttachmentInput, claimInboundAttachment, completeInboundAttachment,
  registerTaskArtifact, queueArtifactDelivery, claimArtifactDelivery, finishArtifactUpload, finishArtifactSend,
  reserveAttachmentTurn, beginJobAttempt, startExecution, createExecutionBootstrapCapability, consumeExecutionBootstrapCapability,
  createArtifactTransferSession, claimArtifactTransfer, finalizeArtifactTransfer, requestJobCancellation,
  sweepExpiredAttachmentObjects, setAttachmentRetentionHold, type AttachmentConfiguration } from '../../packages/db/src';

const prisma = createPrismaClient(getTestEnvironment().databaseUrl);
const prefix = `attachments-${crypto.randomUUID()}`; const workspaceId = `${prefix}-workspace`; const actorId = `${prefix}-actor`;
const config: AttachmentConfiguration = { enabled: true, workspaceId, appId: `${prefix}-app`, tenantKey: `${prefix}-tenant`, repositoryId: '42',
  allowedGroupChatIds: ['chat'], cipher: createLarkTokenCipher(Buffer.alloc(32, 13).toString('base64')) };
const conversationKey = `feishu:${prefix}:chat:topic`;
async function inbound(instruction: string, files = true, actor = actorId) {
  const event = crypto.randomUUID();
  const created = await createOrGetLarkMessage(prisma, { authorized: { source: 'feishu', workspaceId, actorId: actor, memberRole: 'MEMBER',
    conversationKey, anchor: 'message', instruction, sourceEventId: event, receivedAt: new Date().toISOString() },
    anchor: { appId: config.appId, tenantKey: config.tenantKey, chatId: 'chat', messageId: event }, senderOpenId: actor === actorId ? 'ou-self' : 'ou-other', chatType: 'group',
    attachmentCipher: config.cipher, attachments: files ? [{ kind: 'file', resourceKey: 'fixture-provider-resource', name: 'requirements.md' }] : [] });
  return prisma.larkMessage.findUniqueOrThrow({ where: { invocationId: created.invocationId } });
}
async function readyArtifact(messageId: string, producerKey: string) {
  return registerTaskArtifact(prisma, config, { id: crypto.randomUUID(), messageId, objectKey: crypto.randomUUID(), producerKey,
    manifest: { version: 'task-artifact.v1', name: 'report.md', mediaType: 'text/markdown', size: 100, sha256: 'a'.repeat(64) } });
}
beforeEach(async () => {
  await prisma.artifactTransferSession.deleteMany({ where: { workspaceId } });
  await prisma.attachmentRetentionPolicy.deleteMany({ where: { workspaceId } });
  await prisma.artifactDelivery.deleteMany({ where: { workspaceId } });
  await prisma.taskArtifact.deleteMany({ where: { workspaceId } });
  await prisma.inboundAttachment.deleteMany({ where: { workspaceId } });
  await prisma.attachmentTurn.deleteMany({ where: { message: { invocation: { workspaceId } } } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId } });
  await prisma.invocation.deleteMany({ where: { workspaceId } });
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.workspace.create({ data: { id: workspaceId, repositories: { create: { providerRepositoryId: '42', enabled: true } }, members: { create: [
    { id: actorId, larkOpenId: 'ou-self', role: 'MEMBER' }, { id: `${prefix}-other`, larkOpenId: 'ou-other', role: 'MEMBER' }] } } });
});
afterAll(async () => { await prisma.$disconnect(); });

test('provider references are encrypted; downloads claim once and references stay actor/conversation scoped', async () => {
  const source = await inbound('已发送附件，请确认接收。');
  const message = await claimNextAttachmentMessage(prisma, config); expect(message?.id).toBe(source.id);
  const selected = await resolveAttachmentInput(prisma, config, source.id); expect(selected).not.toBeNull();
  const row = selected!.attachments[0]!;
  expect(row.referenceEncrypted).not.toContain('fixture-provider-resource');
  const claims = await Promise.all([claimInboundAttachment(prisma, config, source.id, row.id), claimInboundAttachment(prisma, config, source.id, row.id)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const claim = claims.find(Boolean)!;
  expect(await completeInboundAttachment(prisma, config, { id: row.id, messageId: source.id, generation: claim.generation + 1, failed: true })).toBe(false);
  expect(await completeInboundAttachment(prisma, config, { id: row.id, messageId: source.id, generation: claim.generation, mediaType: 'text/markdown',
    object: { objectKey: claim.objectKey, size: 100, sha256: 'a'.repeat(64) } })).toBe(true);
  expect(await reserveAttachmentTurn(prisma, config, source.id, source.id, [row.id])).toBe(true);
  expect(await reserveAttachmentTurn(prisma, config, source.id, source.id, [row.id])).toBe(false);
  const other = await inbound(`/attachment ${row.publicId} 分析需求`, false, `${prefix}-other`);
  await prisma.larkMessage.update({ where: { id: other.id }, data: { processingState: 'CLAIMED' } });
  expect(await resolveAttachmentInput(prisma, config, other.id, row.publicId)).toBeNull();
  expect(await resolveAttachmentInput(prisma, { ...config, allowedGroupChatIds: [] }, source.id)).toBeNull();
});
test('same logical report is reused and UNKNOWN cannot be bypassed by another export/query message', async () => {
  const first = await inbound('/artifact export A_fixture', false);
  await prisma.larkMessage.update({ where: { id: first.id }, data: { processingState: 'CLAIMED' } });
  const created = await readyArtifact(first.id, 'stable-logical-report'); expect(created?.created).toBe(true);
  const queued = await queueArtifactDelivery(prisma, config, first.id, created!.artifact.publicId); expect(queued).not.toBeNull();
  const second = await inbound('/artifact export A_fixture', false);
  await prisma.larkMessage.update({ where: { id: second.id }, data: { processingState: 'CLAIMED' } });
  expect((await readyArtifact(second.id, 'stable-logical-report'))?.created).toBe(false);
  expect(await queueArtifactDelivery(prisma, config, second.id, created!.artifact.publicId)).toBeNull();
  const upload = await claimArtifactDelivery(prisma, config); expect(upload?.phase).toBe('upload');
  await finishArtifactUpload(prisma, config, upload!.id, 'fixture-provider-key');
  const send = await claimArtifactDelivery(prisma, config); expect(send?.phase).toBe('send');
  await finishArtifactSend(prisma, config, send!.id);
  expect(await queueArtifactDelivery(prisma, config, second.id, created!.artifact.publicId)).toBeNull();
  expect(await claimArtifactDelivery(prisma, config)).toBeNull();
});
test('confirmed upload keys are reused on explicit later retrieval and model turns never replay', async () => {
  const first = await inbound('/artifact AR_fixture', false);
  await prisma.larkMessage.update({ where: { id: first.id }, data: { processingState: 'CLAIMED' } });
  const created = await readyArtifact(first.id, 'stable-upload');
  await queueArtifactDelivery(prisma, config, first.id, created!.artifact.publicId);
  const upload = await claimArtifactDelivery(prisma, config); await finishArtifactUpload(prisma, config, upload!.id, 'fixture-provider-key');
  const send = await claimArtifactDelivery(prisma, config); await finishArtifactSend(prisma, config, send!.id, 'fixture-sent-message');
  const second = await inbound('/artifact AR_fixture', false);
  await prisma.larkMessage.update({ where: { id: second.id }, data: { processingState: 'CLAIMED' } });
  await queueArtifactDelivery(prisma, config, second.id, created!.artifact.publicId);
  expect((await claimArtifactDelivery(prisma, config))?.phase).toBe('send');
});

test('short-lived upload is single-use and cancellation fences final READY publication', async () => {
  const message = await inbound('分析代码并生成报告', false);
  await prisma.larkMessage.update({ where: { id: message.id }, data: { processingState: 'CLAIMED' } });
  await prisma.invocation.update({ where: { id: message.invocationId }, data: { repositoryId: config.repositoryId } });
  const capability = createExecutionCapabilitySnapshot(resolveExecutionCapability('repository.analyze.v1'));
  const job = await prisma.job.create({ data: { invocationId: message.invocationId, conversationKey,
    idempotencyKey: `fixture:${message.id}`, capabilityId: capability.id, capabilityPolicyHash: capability.policyHash, capabilityPolicy: capability.policy } });
  const attempt = await beginJobAttempt(prisma, job.id); expect(attempt).not.toBeNull();
  const bootstrap = createExecutionBootstrapCapability();
  const execution = await startExecution(prisma, { attemptId: attempt!.id, capabilitySnapshot: capability,
    callbackExpiresAt: new Date(Date.now() + 3600_000), bootstrapCapabilityHash: bootstrap.hash, bootstrapExpiresAt: new Date(Date.now() + 300_000) });
  expect(await consumeExecutionBootstrapCapability(prisma, execution.id, bootstrap.value, 555n, 1, new Date(), 'repository.analyze.v1')).toBe(true);
  const manifest = { version: 'task-artifact.v1' as const, name: 'report.md', mediaType: 'text/markdown' as const, size: 100, sha256: 'a'.repeat(64) };
  const session = await createArtifactTransferSession(prisma, config, { executionId: execution.id, runId: 555n, runAttempt: 1 }, manifest, 1);
  expect(session).not.toBeNull();
  expect(await claimArtifactTransfer(prisma, config, session!.id, 'x'.repeat(43))).toBeNull();
  expect(await claimArtifactTransfer(prisma, config, session!.id, session!.accessToken)).not.toBeNull();
  expect(await claimArtifactTransfer(prisma, config, session!.id, session!.accessToken)).toBeNull();
  const artifact = await registerTaskArtifact(prisma, config, { id: crypto.randomUUID(), messageId: message.id, objectKey: crypto.randomUUID(), manifest,
    producerKey: `runner-artifact:${execution.id}:1`, staging: true, jobId: job.id, attemptId: attempt!.id });
  expect(artifact?.artifact.state).toBe('STAGING');
  await requestJobCancellation(prisma, { jobId: job.id, requestedByActorId: actorId });
  expect(await finalizeArtifactTransfer(prisma, config, session!.id, artifact!.artifact.id)).toBe(false);
  expect((await prisma.taskArtifact.findUniqueOrThrow({ where: { id: artifact!.artifact.id } })).state).toBe('STAGING');
});
test('expiry cleanup refuses missing/held policies and UNKNOWN delivery, preserving audit and message records', async () => {
  const message = await inbound('/artifact AR_fixture', false);
  await prisma.larkMessage.update({ where: { id: message.id }, data: { processingState: 'CLAIMED' } });
  const artifact = await readyArtifact(message.id, 'expired-fixture');
  await queueArtifactDelivery(prisma, config, message.id, artifact!.artifact.publicId);
  const upload = await claimArtifactDelivery(prisma, config); await finishArtifactUpload(prisma, config, upload!.id);
  await prisma.taskArtifact.update({ where: { id: artifact!.artifact.id }, data: { expiresAt: new Date(Date.now() - 86400_000) } });
  await prisma.larkMessage.update({ where: { id: message.id }, data: { processingState: 'COMPLETED', finalReply: 'SENT' } });
  const removed: string[] = [];
  const storage = { remove: async (key: string) => { removed.push(key); } } as never;
  await sweepExpiredAttachmentObjects(prisma, config, storage);
  expect(removed).toHaveLength(0);
  expect(await setAttachmentRetentionHold(prisma, workspaceId, actorId, false)).toBe(false);
  await prisma.workspaceMember.update({ where: { id: actorId }, data: { role: 'ADMIN' } });
  expect(await setAttachmentRetentionHold(prisma, workspaceId, actorId, false)).toBe(true);
  await sweepExpiredAttachmentObjects(prisma, config, storage);
  expect(removed).toHaveLength(0); // UNKNOWN upload is excluded even with approved expiry.
  expect(await prisma.larkMessage.count({ where: { id: message.id } })).toBe(1);
});

test('explicit attachment selects exactly one object and expiry is rechecked before acquiring a model turn', async () => {
  const source = await inbound('分析需求');
  await prisma.larkMessage.update({ where: { id: source.id }, data: { processingState: 'CLAIMED' } });
  const original = await prisma.inboundAttachment.findFirstOrThrow({ where: { messageId: source.id } });
  await prisma.inboundAttachment.update({ where: { id: original.id }, data: { state: 'READY', objectKey: crypto.randomUUID(), size: 100, sha256: 'a'.repeat(64) } });
  await prisma.inboundAttachment.create({ data: { messageId: source.id, workspaceId, actorId, index: 1, kind: 'file', referenceEncrypted: 'fixture-encrypted-reference',
    state: 'READY', objectKey: crypto.randomUUID(), size: 100, sha256: 'b'.repeat(64), expiresAt: new Date(Date.now() + 86400_000) } });
  const query = await inbound(`/attachment ${original.publicId} 分析这一份`, false);
  await prisma.larkMessage.update({ where: { id: query.id }, data: { processingState: 'CLAIMED' } });
  const resolved = await resolveAttachmentInput(prisma, config, query.id, original.publicId);
  expect(resolved?.attachments.map(item => item.id)).toEqual([original.id]);
  await prisma.inboundAttachment.update({ where: { id: original.id }, data: { expiresAt: new Date(Date.now() - 1) } });
  expect(await reserveAttachmentTurn(prisma, config, query.id, source.id, [original.id])).toBe(false);
  expect(await prisma.attachmentTurn.findUnique({ where: { messageId: query.id } })).toBeNull();
});

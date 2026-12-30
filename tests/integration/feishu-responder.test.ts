import { afterAll, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { createLarkIngress } from '../../apps/gateway/src/lark-ingress';
import { startLarkChatRuntime } from '../../apps/worker/src/lark-chat-runtime';
import { codexSmokeRepositoryId } from '../../packages/contracts/src';
import {
  claimNextLarkMessage,
  createLarkTokenCipher,
  createPrismaClient,
  getTestEnvironment,
  markStaleLarkMessagesUnknown,
} from '../../packages/db/src';
import type { FeishuClient } from '../../packages/lark/src';
import {
  dispatchStep,
  reactStep,
  withResponderModel,
} from '../fixtures/feishu-responder';

const db = createPrismaClient(getTestEnvironment().databaseUrl);
afterAll(() => db.$disconnect());

for (const scenario of [
  'direct',
  'group',
  'revoked',
  'disabled',
  'wrong-group',
  'lost-reaction',
  'bad-model',
  'interrupted',
  'closed-reply',
] as const) {
  test(`F07 项目问答的原消息、权限、重启与单次派发 · ${scenario}`, async () => {
    const workspaceId = crypto.randomUUID();
    const scope = {
      workspaceId,
      appId: `cli_${workspaceId}`,
      tenantKey: `tenant_${workspaceId}`,
    };
    const memberId = `member-${workspaceId}`;
    const groupChatId = 'oc_pilot';
    const direct = scenario === 'direct' || scenario === 'closed-reply';
    const chatId = direct ? 'oc_direct' : groupChatId;
    const allowedGroupChatIds = [groupChatId];
    const botOpenId = 'ou_bot';
    const senderOpenId = 'ou_member';
    const messageId = `om_${workspaceId}`;
    const acceptedMessageIds = new Set([messageId]);
    const text = '这个项目里的 Worker 如何防止一个任务被重复执行？';
    let reactions = 0;
    let modelCalls = 0;
    let replies = 0;
    let cards = 0;
    let scoped = true;
    const client: FeishuClient = {
      async react(anchor, emoji) {
        reactions++;
        scoped &&=
          anchor.chatId === chatId &&
          acceptedMessageIds.has(anchor.messageId) &&
          emoji === 'THINKING';
        if (scenario === 'lost-reaction')
          throw new Error('Synthetic uncertain delivery');
        if (scenario === 'revoked')
          await db.workspaceMember.update({
            where: { id: memberId, workspaceId },
            data: { active: false },
          });
        if (scenario === 'disabled')
          await db.workspaceRepository.updateMany({
            where: { workspaceId },
            data: { enabled: false },
          });
      },
      async reply(anchor) {
        replies++;
        scoped &&= acceptedMessageIds.has(anchor.messageId);
        return 'om_reply';
      },
      async replyStatusCard(anchor) {
        cards++;
        scoped &&= acceptedMessageIds.has(anchor.messageId);
        return 'om_status';
      },
      async updateStatusCard() {
        throw new Error('Unexpected update');
      },
      async replyCard() {
        throw new Error('Unexpected card');
      },
      async start() {
        throw new Error('No network ingress');
      },
      close() {},
    };
    await db.workspace.create({
      data: {
        id: workspaceId,
        members: {
          create: { id: memberId, larkOpenId: senderOpenId, active: true },
        },
        repositories: {
          create: {
            providerRepositoryId: codexSmokeRepositoryId,
            enabled: true,
          },
        },
      },
    });
    try {
      const ingress = createLarkIngress(db, {
        ...scope,
        client,
        botOpenId,
        allowedGroupChatIds,
        codexPilot: { memberId, groupChatId },
      });
      const receive = () =>
        ingress.handle({
          app_id: scope.appId,
          tenant_key: scope.tenantKey,
          sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
          message: {
            message_id: messageId,
            chat_id: chatId,
            chat_type: direct ? 'p2p' : 'group',
            message_type: 'text',
            content: JSON.stringify({
              text: direct ? text : `@_user_1 ${text}`,
            }),
            create_time: String(Date.now()),
            mentions: direct
              ? []
              : [{ key: '@_user_1', id: { open_id: botOpenId } }],
          },
        });
      const read = () =>
        db.larkMessage.findFirstOrThrow({
          where: {
            appId: scope.appId,
            tenantKey: scope.tenantKey,
            messageId,
            invocation: { workspaceId },
          },
          select: {
            id: true,
            invocationId: true,
            processingState: true,
            kind: true,
            acknowledgement: true,
            codexEffort: true,
            codexCardDelivery: true,
            finalReply: true,
            invocation: {
              select: { job: { select: { id: true, capabilityId: true } } },
            },
          },
        });
      await Promise.all([receive(), receive()]);
      const before = await read();
      expect(before.invocation.job).toBeNull();
      expect(before.acknowledgement).toBe('PENDING');
      expect(before.codexCardDelivery).toBe('SKIPPED');
      if (scenario === 'interrupted') {
        const message = await claimNextLarkMessage(db, scope);
        expect(message?.responder).toBe(true);
        expect(
          await markStaleLarkMessagesUnknown(db, {
            ...scope,
            before: new Date(Date.now() + 1),
          }),
        ).toBe(1);
      }
      await withResponderModel(
        async (model) => {
          const poll = () =>
            startLarkChatRuntime(
              db,
              {
                ...scope,
                ...model,
                allowedGroupChatIds:
                  scenario === 'wrong-group' ? [] : allowedGroupChatIds,
                cipher: createLarkTokenCipher(
                  randomBytes(32).toString('base64'),
                ),
                repository: 'synthetic/project',
                repositoryId: codexSmokeRepositoryId,
                appSecret: crypto.randomUUID(),
                redirectUri: 'https://gateway.example.test/callback',
                botResourceTokens: [],
                codexReceipts: {},
              },
              client,
            ).close();
          await Promise.all([poll(), poll()]);
          await receive();
          await poll();
        },
        scenario === 'bad-model'
          ? [
              [reactStep],
              [
                {
                  ...dispatchStep,
                  input: { target: 'uncertain', effort: null },
                },
              ],
            ]
          : undefined,
        () => {
          modelCalls++;
        },
      );
      const after = await read();
      expect(after.id).toBe(before.id);
      expect(after.invocationId).toBe(before.invocationId);
      const accepted =
        direct || scenario === 'group' || scenario === 'lost-reaction';
      const sent = scenario !== 'wrong-group' && scenario !== 'interrupted';
      expect(modelCalls).toBe(sent ? 2 : 0);
      expect(reactions).toBe(sent ? 1 : 0);
      expect(scoped).toBe(true);
      expect(after.acknowledgement).toBe(
        scenario === 'lost-reaction' ? 'UNKNOWN' : sent ? 'SENT' : 'SKIPPED',
      );
      expect(cards).toBe(accepted ? 1 : 0);
      expect(replies).toBe(
        ['bad-model', 'disabled', 'interrupted'].includes(scenario) ? 1 : 0,
      );
      expect(
        await db.job.count({ where: { invocation: { workspaceId } } }),
      ).toBe(accepted ? 1 : 0);
      expect(
        await db.outboxEvent.count({
          where: { kind: 'JOB_ENQUEUE', job: { invocation: { workspaceId } } },
        }),
      ).toBe(accepted ? 1 : 0);
      expect(
        await db.auditEvent.count({
          where: { workspaceId, action: 'lark.responder_dispatched' },
        }),
      ).toBe(accepted ? 1 : 0);
      if (scenario === 'closed-reply') {
        const originalJobId = after.invocation.job?.id;
        if (!originalJobId) throw new Error('缺少首次问答任务');
        await db.job.update({
          where: { id: originalJobId },
          data: { status: 'COMPLETED' },
        });
        await db.larkMessage.update({
          where: { id: after.id },
          data: {
            processingState: 'COMPLETED',
            processingFinishedAt: new Date(),
          },
        });

        const followupMessageId = `om_followup_${workspaceId}`;
        acceptedMessageIds.add(followupMessageId);
        const receiveFollowup = () =>
          ingress.handle({
            app_id: scope.appId,
            tenant_key: scope.tenantKey,
            sender: {
              sender_type: 'user',
              sender_id: { open_id: senderOpenId },
            },
            message: {
              message_id: followupMessageId,
              parent_id: messageId,
              chat_id: chatId,
              chat_type: 'p2p',
              message_type: 'text',
              content: JSON.stringify({
                text: '新的技术问题为什么需要单独的幂等键？',
              }),
              create_time: String(Date.now()),
              mentions: [],
            },
          });
        const readFollowup = () =>
          db.larkMessage.findFirstOrThrow({
            where: {
              appId: scope.appId,
              tenantKey: scope.tenantKey,
              messageId: followupMessageId,
              invocation: { workspaceId },
            },
            select: {
              kind: true,
              supplementState: true,
              responderBinding: true,
              invocation: {
                select: { job: { select: { capabilityId: true } } },
              },
            },
          });

        await receiveFollowup();
        const admitted = await readFollowup();
        expect(admitted.kind).toBe('CHAT');
        expect(admitted.supplementState).toBeNull();
        expect(admitted.responderBinding).not.toBeNull();
        await withResponderModel(async (model) => {
          const poll = () =>
            startLarkChatRuntime(
              db,
              {
                ...scope,
                ...model,
                allowedGroupChatIds,
                cipher: createLarkTokenCipher(
                  randomBytes(32).toString('base64'),
                ),
                repository: 'synthetic/project',
                repositoryId: codexSmokeRepositoryId,
                appSecret: crypto.randomUUID(),
                redirectUri: 'https://gateway.example.test/callback',
                botResourceTokens: [],
                codexReceipts: {},
              },
              client,
            ).close();
          await Promise.all([poll(), poll()]);
          await receiveFollowup();
          await poll();
        });
        const completed = await readFollowup();
        expect(completed.kind).toBe('CODEX_FEISHU_QA');
        expect(completed.invocation.job?.capabilityId).toBe(
          'codex.feishu-qa.v1',
        );
        expect(
          await db.job.count({ where: { invocation: { workspaceId } } }),
        ).toBe(2);
        expect(
          await db.outboxEvent.count({
            where: {
              kind: 'JOB_ENQUEUE',
              job: { invocation: { workspaceId } },
            },
          }),
        ).toBe(2);
      }
      if (accepted) {
        expect(after.kind).toBe('CODEX_FEISHU_QA');
        expect(after.codexEffort).toBe('medium');
        expect(after.invocation.job?.capabilityId).toBe('codex.feishu-qa.v1');
      } else {
        expect(after.processingState).toBe(
          scenario === 'interrupted' ? 'UNKNOWN' : 'FAILED',
        );
        expect(after.invocation.job).toBeNull();
      }
    } finally {
      await db.auditEvent.deleteMany({ where: { workspaceId } });
      await db.job.deleteMany({ where: { invocation: { workspaceId } } });
      await db.invocation.deleteMany({ where: { workspaceId } });
      await db.workspace.delete({ where: { id: workspaceId } });
    }
  });
}

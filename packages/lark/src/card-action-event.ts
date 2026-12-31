import { createHash } from 'node:crypto';
import { inboundInvocationSchema } from '@deepauto/contracts';
import { z } from 'zod';
import type { LarkEventScope } from './doc-comment-event';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const callback = z.object({
  app_id: id,
  tenant_key: id,
  event_id: id,
  create_time: z.string().regex(/^\d{13}$/),
  context: z.object({ open_message_id: id, open_chat_id: id }),
  operator: z.object({ open_id: id, tenant_key: id.optional() }),
  action: z.object({
    tag: z.literal('button'),
    value: z.strictObject({
      action: z.enum(['squash_merge', 'native_write']),
      ticket: z.string().min(40).max(2048),
    }),
  }),
});

export type CardToast = {
  toast: { type: 'info' | 'warning' | 'error' | 'success'; content: string };
};

function parseCardAction(
  event: unknown,
  scope: LarkEventScope,
  kind: 'native_write' | 'squash_merge',
) {
  const parsed = callback.safeParse(event);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (
    data.action.value.action !== kind ||
    data.app_id !== scope.appId ||
    data.tenant_key !== scope.tenantKey ||
    (data.operator.tenant_key !== undefined &&
      data.operator.tenant_key !== scope.tenantKey) ||
    data.operator.open_id === scope.botOpenId
  )
    return null;
  const messageId = data.context.open_message_id;
  const chatId = data.context.open_chat_id;
  const sourceEventId =
    'card:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          scope.workspaceId,
          scope.appId,
          scope.tenantKey,
          data.event_id,
        ]),
      )
      .digest('hex');
  return {
    messageId,
    chatId,
    ticket: data.action.value.ticket,
    invocation: inboundInvocationSchema.parse({
      source: 'feishu',
      anchor: 'message',
      workspaceId: scope.workspaceId,
      providerActorId: data.operator.open_id,
      actorId: data.operator.open_id,
      conversationKey: `feishu:${scope.appId}:${scope.tenantKey}:${chatId}:${messageId}`,
      instruction:
        kind === 'native_write'
          ? 'Human decision on a native write'
          : 'Human squash merge and conditional source branch cleanup',
      sourceEventId,
      idempotencyKey: 'feishu:' + sourceEventId,
      receivedAt: new Date(Number(data.create_time)).toISOString(),
    }),
  };
}
export function parseMergeCardAction(event: unknown, scope: LarkEventScope) {
  return parseCardAction(event, scope, 'squash_merge');
}
export function parseNativeWriteCardAction(
  event: unknown,
  scope: LarkEventScope,
) {
  return parseCardAction(event, scope, 'native_write');
}

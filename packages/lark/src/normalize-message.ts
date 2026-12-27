import {
  type InboundInvocation,
  inboundInvocationSchema,
} from '@deepauto/contracts';
import { z } from 'zod';

const larkMessageSchema = z.object({
  eventId: z.string().trim().min(1),
  messageId: z.string().trim().min(1),
  rootMessageId: z.string().trim().min(1).optional(),
  parentMessageId: z.string().trim().min(1).optional(),
  chatId: z.string().trim().min(1),
  chatType: z.enum(['p2p', 'group']),
  senderOpenId: z.string().trim().min(1),
  senderType: z.enum(['user', 'bot']),
  messageType: z.literal('text'),
  instruction: z.string().trim().min(1),
  mentionedOpenIds: z.array(z.string().trim().min(1)),
  receivedAt: z.iso.datetime(),
  tenantKey: z.string().trim().min(1).optional(),
  appId: z.string().trim().min(1).optional(),
});

export function normalizeLarkMessage(
  payload: unknown,
  input: {
    workspaceId: string;
    botOpenId: string;
    feedbackCandidateGroups?: ReadonlySet<string>;
  },
): InboundInvocation | null {
  const parsed = larkMessageSchema.safeParse(payload);
  if (!parsed.success) return null;

  const message = parsed.data;
  if (message.senderType === 'bot') return null;
  // 只有 Gateway 可以显式接收候选根消息，实际反馈群由授权后的数据库配置决定。
  if (
    message.chatType === 'group' &&
    !message.mentionedOpenIds.includes(input.botOpenId) &&
    (message.rootMessageId ||
      message.parentMessageId ||
      !input.feedbackCandidateGroups?.has(message.chatId))
  ) {
    return null;
  }

  const identityNamespace = [message.appId, message.tenantKey]
    .filter(Boolean)
    .join(':');
  const tenantPrefix = identityNamespace ? `${identityNamespace}:` : '';
  return inboundInvocationSchema.parse({
    source: 'feishu',
    workspaceId: input.workspaceId,
    actorId: message.senderOpenId,
    providerActorId: message.senderOpenId,
    conversationKey: `feishu:${tenantPrefix}${message.chatId}:${message.chatType === 'p2p' ? 'direct' : (message.rootMessageId ?? message.messageId)}`,
    anchor: 'message',
    instruction: message.instruction,
    sourceEventId: message.eventId,
    idempotencyKey: `feishu:message:${tenantPrefix}${message.messageId}`,
    receivedAt: message.receivedAt,
  });
}

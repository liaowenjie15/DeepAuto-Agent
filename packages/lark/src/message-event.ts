import { createHash } from 'node:crypto';
import type { InboundInvocation } from '@deepauto/contracts';
import {
  type InboundAttachmentReference,
  inboundAttachmentReferenceSchema,
} from '@deepauto/contracts';
import { z } from 'zod';
import { normalizeLarkMessage } from './normalize-message';

const sdkMessageEventSchema = z.object({
  app_id: z.string().trim().min(1).optional(),
  tenant_key: z.string().trim().min(1),
  sender: z.object({
    sender_type: z.string(),
    tenant_key: z.string().trim().min(1).optional(),
    sender_id: z.object({
      open_id: z.string().trim().min(1),
    }),
  }),
  message: z.object({
    message_id: z.string().trim().min(1),
    root_id: z.string().trim().min(1).optional(),
    parent_id: z.string().trim().min(1).optional(),
    chat_id: z.string().trim().min(1),
    chat_type: z.enum(['p2p', 'group']),
    message_type: z.enum(['text', 'post', 'image', 'file']),
    content: z.string().max(64_000),
    create_time: z.string().regex(/^\d+$/),
    mentions: z
      .array(
        z.object({
          id: z.object({ open_id: z.string().trim().min(1) }),
          key: z.string().optional(),
        }),
      )
      .optional(),
  }),
});

const instructionSchema = z.string().trim().min(1).max(16_000);
const textContentSchema = z.object({ text: z.string() });

const postElementSchema = z.object({
  tag: z.string().trim().min(1),
  text: z.string().trim().min(1).max(16_000).optional(),
  href: z.url().max(4_096).optional(),
  image_key: z.string().min(1).max(512).optional(),
});

const postContentSchema = z.record(
  z.string().trim().min(1),
  z.object({
    title: z.unknown().optional(),
    content: z.array(z.array(postElementSchema)).min(1),
  }),
);

export type LarkMessageAnchor = {
  appId: string;
  tenantKey: string;
  chatId: string;
  messageId: string;
};

export type ParsedLarkMessage = {
  invocation: InboundInvocation;
  anchor: LarkMessageAnchor;
  chatType: 'p2p' | 'group';
  messageType: z.infer<typeof sdkMessageEventSchema>['message']['message_type'];
  mentionedBot: boolean;
  senderOpenId: string;
  rootMessageId?: string;
  parentMessageId?: string;
  feedbackContentDigest?: string;
  plainText?: string;
  attachments?: InboundAttachmentReference[];
};

export type LarkMessageRejectReason =
  | 'invalid_event'
  | 'tenant_mismatch'
  | 'app_mismatch'
  | 'unsupported_sender'
  | 'invalid_content'
  | 'invalid_timestamp'
  | 'normalization_rejected';

type LarkMessageRejectionObserver = (reason: LarkMessageRejectReason) => void;

function reject(
  observer: LarkMessageRejectionObserver | undefined,
  reason: LarkMessageRejectReason,
): null {
  observer?.(reason);
  return null;
}

// 入站和回读共用同一内容投影。保留富文本节点边界、实际链接和图片顺序，
// 避免拼成同一句话的不同链接或附件被视为同一条反馈。
function feedbackContentDigest(
  type: ParsedLarkMessage['messageType'],
  body:
    | string
    | InboundAttachmentReference[]
    | z.infer<typeof postContentSchema>[string],
) {
  const content =
    typeof body === 'string' || Array.isArray(body)
      ? body
      : [
          body.title ?? '',
          body.content.map((line) =>
            line.map((element) => [
              element.tag,
              element.text,
              element.href,
              element.image_key,
            ]),
          ),
        ];
  return createHash('sha256')
    .update(JSON.stringify([type, content]))
    .digest('hex');
}

function parseLarkMessageContent(
  message: { message_type: ParsedLarkMessage['messageType']; content: string },
  feedback: boolean,
) {
  let content: unknown;
  try {
    content = JSON.parse(message.content);
  } catch {
    return null;
  }
  let attachments: InboundAttachmentReference[] = [];
  let instruction: string | null = null;
  let plainText: string | undefined;
  let richText: z.infer<typeof postContentSchema>[string] | undefined;
  if (message.message_type === 'image' || message.message_type === 'file') {
    const reference =
      message.message_type === 'image'
        ? z.object({ image_key: z.string().min(1).max(512) }).safeParse(content)
        : z
            .object({
              file_key: z.string().min(1).max(512),
              file_name: z.string().min(1).max(255),
            })
            .safeParse(content);
    if (!reference.success) return null;
    const value = reference.data;
    const attachment = inboundAttachmentReferenceSchema.safeParse(
      'image_key' in value
        ? { kind: 'image', resourceKey: value.image_key }
        : { kind: 'file', resourceKey: value.file_key, name: value.file_name },
    );
    if (!attachment.success) return null;
    attachments = [attachment.data];
  } else if (message.message_type === 'text') {
    const payload = textContentSchema.safeParse(content);
    if (!payload.success) return null;
    const text = instructionSchema.safeParse(payload.data.text);
    if (!text.success) return null;
    plainText = payload.data.text;
    instruction = text.data;
  } else {
    // 反馈的入站事件和指定消息查询都可能直接返回单个语言的内容。
    const post = postContentSchema.safeParse(
      feedback &&
        typeof content === 'object' &&
        content !== null &&
        'content' in content
        ? { single: content }
        : content,
    );
    if (!post.success) return null;
    // 只接收单一语言版本，避免混淆附件归属。
    const [locale, ...additionalLocales] = Object.values(post.data);
    if (!locale || additionalLocales.length) return null;
    if (
      feedback &&
      locale.title !== undefined &&
      typeof locale.title !== 'string'
    )
      return null;
    richText = locale;
    const parts = locale.content.flatMap((line) =>
      line.flatMap((element) => [element.text, element.href].filter(Boolean)),
    );
    const text = instructionSchema.safeParse(parts.join(' '));
    if (text.success) instruction = text.data;
    attachments = locale.content.flatMap((line) =>
      line.flatMap((element) =>
        element.tag === 'img' && element.image_key
          ? [{ kind: 'image' as const, resourceKey: element.image_key }]
          : [],
      ),
    );
  }
  if (!z.array(inboundAttachmentReferenceSchema).safeParse(attachments).success)
    return null;
  if (
    attachments.length > 3 ||
    new Set(attachments.map((item) => item.resourceKey)).size !==
      attachments.length
  )
    return null;
  return {
    instruction,
    plainText,
    attachments,
    feedbackContentDigest: feedback
      ? feedbackContentDigest(
          message.message_type,
          plainText ?? richText ?? attachments,
        )
      : undefined,
  };
}

const fetchedMessage = z.object({
  message_id: z.string().min(1),
  chat_id: z.string().min(1),
  create_time: z.string().regex(/^\d+$/),
  root_id: z.literal('').optional(),
  parent_id: z.literal('').optional(),
  msg_type: sdkMessageEventSchema.shape.message.shape.message_type,
  updated: z.boolean(),
  deleted: z.literal(false),
  sender: z.object({
    id: z.string().min(1),
    id_type: z.literal('open_id'),
    sender_type: z.literal('user'),
    tenant_key: z.string().min(1).optional(),
  }),
  body: z.object({ content: z.string().max(64_000) }),
});

export type FeedbackMessageSource = {
  anchor: LarkMessageAnchor;
  senderOpenId: string;
  receivedAt: Date;
  feedbackContentDigest?: string;
};

export function parseLarkFeedbackMessage(
  items: unknown,
  expected: FeedbackMessageSource,
) {
  const parsed = z.tuple([fetchedMessage]).safeParse(items);
  if (!parsed.success) return null;
  const [message] = parsed.data;
  if (
    message.message_id !== expected.anchor.messageId ||
    message.chat_id !== expected.anchor.chatId ||
    message.sender.id !== expected.senderOpenId ||
    (message.sender.tenant_key !== undefined &&
      message.sender.tenant_key !== expected.anchor.tenantKey) ||
    message.create_time !== String(expected.receivedAt.getTime())
  )
    return null;
  const content = parseLarkMessageContent(
    { message_type: message.msg_type, content: message.body.content },
    true,
  );
  if (!content || (!content.instruction && !content.attachments.length))
    return null;
  // 飞书的更新标记不能单独证明正文变化。旧消息缺少首次摘要，仍只接受明确未更新的消息。
  if (
    expected.feedbackContentDigest === undefined
      ? message.updated
      : expected.feedbackContentDigest !== content.feedbackContentDigest
  )
    return null;
  return { text: content.instruction, attachments: content.attachments };
}

export function parseLarkSdkMessage(
  event: unknown,
  input: {
    appId: string;
    tenantKey: string;
    workspaceId: string;
    botOpenId: string;
    feedbackCandidateGroups?: ReadonlySet<string>;
  },
  onRejected?: LarkMessageRejectionObserver,
): ParsedLarkMessage | null {
  const parsed = sdkMessageEventSchema.safeParse(event);
  if (!parsed.success) return reject(onRejected, 'invalid_event');
  const { app_id, sender, message } = parsed.data;
  const tenantKey = parsed.data.tenant_key;
  if (tenantKey !== input.tenantKey)
    return reject(onRejected, 'tenant_mismatch');
  if (sender.tenant_key !== undefined && sender.tenant_key !== tenantKey)
    return reject(onRejected, 'tenant_mismatch');
  if (app_id && app_id !== input.appId)
    return reject(onRejected, 'app_mismatch');
  if (sender.sender_type !== 'user')
    return reject(onRejected, 'unsupported_sender');

  const mentionedOpenIds =
    message.mentions?.map((mention) => mention.id.open_id) ?? [];
  const mentionedBot = mentionedOpenIds.includes(input.botOpenId);
  const feedbackCandidate =
    message.chat_type === 'group' &&
    !mentionedBot &&
    !message.root_id &&
    !message.parent_id &&
    input.feedbackCandidateGroups?.has(message.chat_id) === true;
  const parsedContent = parseLarkMessageContent(message, feedbackCandidate);
  if (!parsedContent) return reject(onRejected, 'invalid_content');
  let { instruction, plainText } = parsedContent;
  const { attachments } = parsedContent;
  let strippedBotMention = false;
  if (
    instruction &&
    message.chat_type === 'group' &&
    message.message_type === 'text'
  ) {
    const leadingMention = /^@_user_\d+/u.exec(instruction)?.[0];
    if (
      leadingMention &&
      message.mentions?.some(
        (mention) =>
          mention.key === leadingMention &&
          mention.id.open_id === input.botOpenId,
      )
    ) {
      instruction = instruction.slice(leadingMention.length).trimStart();
      if (plainText?.startsWith(leadingMention)) {
        plainText = plainText.slice(leadingMention.length).trimStart();
        strippedBotMention = true;
      }
    }
  }
  if (!instruction && attachments.length)
    instruction = '已发送附件，请确认接收。';
  if (!instruction) return reject(onRejected, 'invalid_content');
  const createdAt = Number(message.create_time);
  if (!Number.isSafeInteger(createdAt) || createdAt <= 0)
    return reject(onRejected, 'invalid_timestamp');
  const receivedAt = new Date(createdAt);
  if (Number.isNaN(receivedAt.getTime()))
    return reject(onRejected, 'invalid_timestamp');

  const invocation = normalizeLarkMessage(
    {
      eventId: `${input.appId}:${tenantKey}:${message.message_id}`,
      messageId: message.message_id,
      rootMessageId: message.root_id,
      parentMessageId: message.parent_id,
      chatId: message.chat_id,
      chatType: message.chat_type,
      senderOpenId: sender.sender_id.open_id,
      senderType: 'user',
      messageType: 'text',
      instruction,
      mentionedOpenIds,
      receivedAt: receivedAt.toISOString(),
      tenantKey,
      appId: input.appId,
    },
    input,
  );
  if (!invocation) return reject(onRejected, 'normalization_rejected');

  return {
    invocation,
    ...(feedbackCandidate && {
      feedbackContentDigest: parsedContent.feedbackContentDigest,
    }),
    ...(message.root_id ? { rootMessageId: message.root_id } : {}),
    ...(message.parent_id ? { parentMessageId: message.parent_id } : {}),
    messageType: message.message_type,
    mentionedBot,
    attachments: attachments.length ? attachments : undefined,
    chatType: message.chat_type,
    senderOpenId: sender.sender_id.open_id,
    ...(message.chat_type === 'p2p' || strippedBotMention ? { plainText } : {}),
    anchor: {
      appId: input.appId,
      tenantKey,
      chatId: message.chat_id,
      messageId: message.message_id,
    },
  };
}

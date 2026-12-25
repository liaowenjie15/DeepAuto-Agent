import { createHash } from 'node:crypto';
import { inboundInvocationSchema } from '@deepauto/contracts';
import { z } from 'zod';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
export const commentFileType = z.enum([
  'doc',
  'docx',
  'sheet',
  'bitable',
  'slides',
  'file',
]);
const notice = z.object({
  app_id: id,
  tenant_key: id,
  event_id: id.optional(),
  uuid: id.optional(),
  create_time: z.string().regex(/^\d{13}$/),
  is_mentioned: z.literal(true),
  notice_meta: z.object({
    file_type: commentFileType,
    file_token: id,
    from_user_id: z.object({ open_id: id }),
    to_user_id: z.object({ open_id: id }),
    notice_type: z.enum(['add_comment', 'add_reply']),
  }),
  comment_id: id,
  reply_id: id.optional(),
});

export type LarkEventScope = {
  workspaceId: string;
  appId: string;
  tenantKey: string;
  botOpenId: string;
};

function digest(...values: string[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function parseDocCommentNotice(event: unknown, scope: LarkEventScope) {
  const parsed = notice.safeParse(event);
  if (!parsed.success) return null;
  const data = parsed.data;
  const meta = data.notice_meta;
  const senderOpenId = meta.from_user_id.open_id;
  const eventId = data.event_id ?? data.uuid;
  if (
    !eventId ||
    data.app_id !== scope.appId ||
    data.tenant_key !== scope.tenantKey ||
    meta.to_user_id.open_id !== scope.botOpenId ||
    senderOpenId === scope.botOpenId ||
    (meta.notice_type === 'add_reply' && !data.reply_id)
  )
    return null;
  const namespace = [scope.workspaceId, scope.appId, scope.tenantKey];
  const fileDigest = digest(...namespace, meta.file_type, meta.file_token);
  const deliveryDigest = digest(...namespace, eventId);
  // 顶层评论的首条回复有时不带 reply_id，按同一条评论归一。
  const replyId = meta.notice_type === 'add_reply' ? data.reply_id : '';
  if (replyId === undefined) return null;
  const entry = digest(fileDigest, data.comment_id, replyId);
  return {
    invocation: inboundInvocationSchema.parse({
      source: 'feishu',
      anchor: 'comment',
      workspaceId: scope.workspaceId,
      providerActorId: senderOpenId,
      actorId: senderOpenId,
      conversationKey: 'feishu:doc:' + digest(entry, senderOpenId),
      sourceEventId: 'doc:' + deliveryDigest,
      idempotencyKey: 'feishu:doc:' + entry,
      instruction: 'Document comment mention',
      receivedAt: new Date(Number(data.create_time)).toISOString(),
    }),
    fileDigest,
    fileType: meta.file_type,
    fileToken: meta.file_token,
    deliveryDigest,
    commentId: data.comment_id,
    replyId,
    senderOpenId,
  };
}

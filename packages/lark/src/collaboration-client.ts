import * as lark from '@larksuiteoapi/node-sdk';
import type { z } from 'zod';
import { classifyDeliveryError, deliveryUuid, silentLogger } from './client';
import type { commentFileType } from './doc-comment-event';

export type DocumentEntry = {
  fileType: z.infer<typeof commentFileType>;
  fileToken: string;
  commentId: string;
  replyId: string;
  senderOpenId: string;
  botOpenId: string;
};
type Reply = {
  reply_id?: string;
  user_id?: string;
  content: {
    elements: Array<{
      type: 'person' | 'text_run' | 'docs_link';
      person?: { user_id: string };
      text_run?: { text: string };
      docs_link?: { url: string };
    }>;
  };
};
export function mentionedInstruction(entry: DocumentEntry, reply: Reply) {
  if (
    !reply.reply_id ||
    (entry.replyId && reply.reply_id !== entry.replyId) ||
    reply.user_id !== entry.senderOpenId ||
    reply.user_id === entry.botOpenId
  )
    return null;
  const parts: string[] = [];
  let mentioned = false;
  for (const item of reply.content.elements) {
    if (item.type === 'person') {
      if (item.person?.user_id === entry.botOpenId) mentioned = true;
      parts.push(' ');
    } else if (item.type === 'text_run' && item.text_run)
      parts.push(item.text_run.text);
    else if (item.type === 'docs_link' && item.docs_link) {
      // 不把云文档定位符传入模型，也不据此读取其它文件。
      if (!/^https:\/\/github\.com\//i.test(item.docs_link.url)) return null;
      parts.push(' ' + item.docs_link.url + ' ');
    } else return null;
  }
  const text = parts.join('').trim();
  return mentioned && text && Buffer.byteLength(text) <= 8000 ? text : null;
}

export type MergeCardContent = {
  repository: string;
  number: number;
  headSha: string;
  baseRef: string;
  headRef: string;
  ownerOpenId: string;
  ticket: string;
  expiresAt: Date;
};
export function mergeCardContent(input: MergeCardContent) {
  const url =
    'https://github.com/' + input.repository + '/pull/' + input.number;
  const text = `[查看 PR](${url}) · 合并负责人 <at id=${input.ownerOpenId}></at>\nAI 评审无阻塞项，必要检查已通过。\n点击后以 Squash 方式合并，并在安全时尝试删除源分支。\n有效期至 ${input.expiresAt.toISOString()}`;
  return JSON.stringify({
    config: {
      wide_screen_mode: true,
      update_multi: true,
      enable_forward: false,
    },
    header: {
      title: {
        tag: 'plain_text',
        content: `${input.repository} #${input.number} 待合并`,
      },
      template: 'blue',
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'plain_text',
          content: `${input.headRef}@${input.headSha.slice(0, 12)} → ${input.baseRef}`,
        },
      },
      { tag: 'div', text: { tag: 'lark_md', content: text } },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: '一键合并' },
            value: { action: 'squash_merge', ticket: input.ticket },
          },
        ],
      },
    ],
  });
}

export function createCollaborationClient(config: {
  appId: string;
  appSecret: string;
  tenantKey: string;
}) {
  const client = new lark.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
    logger: silentLogger,
  });
  async function direct(
    openId: string,
    content: string,
    msg_type: 'interactive' | 'text',
    key: string,
  ) {
    const result = await client.im.message
      .create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: openId,
          msg_type,
          content,
          uuid: deliveryUuid(key),
        },
      })
      .catch(classifyDeliveryError);
    if (result.code !== 0 || !result.data?.message_id || !result.data.chat_id)
      throw new Error('Private delivery unconfirmed');
    return { messageId: result.data.message_id, chatId: result.data.chat_id };
  }
  async function hasPermission(
    entry: DocumentEntry,
    action: 'view' | 'comment',
    accessToken?: string,
  ) {
    const res = await client.drive.permissionMember.auth(
      {
        params: {
          type: entry.fileType,
          action,
        },
        path: { token: entry.fileToken },
      },
      accessToken ? lark.withUserAccessToken(accessToken) : undefined,
    );
    return res.code === 0 && res.data?.auth_result === true;
  }
  return {
    async readMention(entry: DocumentEntry, accessToken: string) {
      if (!accessToken || !(await hasPermission(entry, 'view', accessToken)))
        return null;
      const auth = lark.withUserAccessToken(accessToken);
      const params = {
        file_type: entry.fileType,
        user_id_type: 'open_id' as const,
      };
      const path = { file_token: entry.fileToken };
      const result = await client.drive.fileComment.batchQuery(
        { data: { comment_ids: [entry.commentId] }, params, path },
        auth,
      );
      const item = result.data?.items?.[0];
      if (
        result.code !== 0 ||
        result.data?.items?.length !== 1 ||
        !item ||
        item.comment_id !== entry.commentId ||
        item.is_solved === true ||
        (!entry.replyId && item.user_id !== entry.senderOpenId)
      )
        return null;
      let replies: Reply[] = item.reply_list?.replies ?? [];
      let more = item.has_more;
      let token = item.page_token;
      const seen = new Set<string>();
      for (;;) {
        const current = entry.replyId
          ? replies.find((r) => r.reply_id === entry.replyId)
          : replies[0];
        if (current) {
          const text = mentionedInstruction(entry, current);
          const quote = item.is_whole === false ? item.quote : undefined;
          if (!text || (quote && Buffer.byteLength(quote) > 4000)) return null;
          return { text, quote };
        }
        if (
          !entry.replyId ||
          !more ||
          !token ||
          seen.has(token) ||
          seen.size >= 30
        )
          return null;
        seen.add(token);
        const next = await client.drive.fileCommentReply.list(
          {
            path: { ...path, comment_id: entry.commentId },
            params: { ...params, page_token: token, page_size: 100 },
          },
          auth,
        );
        if (next.code !== 0 || !next.data?.items) return null;
        replies = next.data.items;
        token = next.data.page_token;
        more = next.data.has_more;
      }
    },
    async replyInDocument(
      entry: DocumentEntry,
      accessToken: string,
      success: boolean,
    ) {
      if (
        !accessToken ||
        !(await hasPermission(entry, 'comment', accessToken)) ||
        !(await hasPermission(entry, 'comment'))
      )
        throw new Error('Comment permission denied');
      const text = success
        ? '已处理本次请求，详情请查看机器人私聊。'
        : '本次请求未完成，请在机器人私聊中查看详情。';
      const result = await client.drive.fileCommentReply.create({
        path: { file_token: entry.fileToken, comment_id: entry.commentId },
        params: { file_type: entry.fileType, user_id_type: 'open_id' },
        data: {
          content: { elements: [{ type: 'text_run', text_run: { text } }] },
        },
      });
      if (result.code !== 0 || !result.data?.reply_id)
        throw new Error('Document reply unconfirmed');
    },
    openThread: (openId: string, text: string, key: string) =>
      direct(openId, JSON.stringify({ text }), 'text', key),
    async ownerInChat(chatId: string, openId: string) {
      let page_token: string | undefined;
      for (let page = 0; page < 30; page++) {
        const response = await client.im.chatMembers.get({
          path: { chat_id: chatId },
          params: { member_id_type: 'open_id', page_size: 100, page_token },
        });
        if (response.code !== 0 || !response.data?.items) return false;
        if (
          response.data.items.some(
            (item) =>
              item.member_id === openId && item.tenant_key === config.tenantKey,
          )
        )
          return true;
        if (!response.data.has_more || !response.data.page_token) return false;
        page_token = response.data.page_token;
      }
      return false;
    },
    async sendMergeCard(
      location: {
        recipientOpenId: string | null;
        parentMessageId: string | null;
        chatId: string | null;
      },
      input: MergeCardContent,
      key: string,
    ) {
      const content = mergeCardContent(input);
      if (location.recipientOpenId && !location.parentMessageId)
        return direct(location.recipientOpenId, content, 'interactive', key);
      if (
        !location.parentMessageId ||
        !location.chatId ||
        location.recipientOpenId
      )
        throw new Error('Invalid card location');
      const result = await client.im.message.reply({
        path: { message_id: location.parentMessageId },
        data: {
          content,
          msg_type: 'interactive',
          reply_in_thread: true,
          uuid: deliveryUuid(key),
        },
      });
      if (
        result.code !== 0 ||
        !result.data?.message_id ||
        result.data.chat_id !== location.chatId
      )
        throw new Error('Merge card unconfirmed');
      return { messageId: result.data.message_id, chatId: location.chatId };
    },
  };
}
export type CollaborationClient = ReturnType<typeof createCollaborationClient>;

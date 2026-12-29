import { createHash } from 'node:crypto';
import * as lark from '@larksuiteoapi/node-sdk';
import type { CardToast } from './card-action-event';
import type { LarkMessageAnchor } from './message-event';

export const silentLogger = {
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
};

export class LarkDeliveryRejected extends Error {}

// 仅依据明确的传输层拒绝分类。缺回执、网络故障、服务端超时或无法识别的响应均为未知。
export function classifyDeliveryError(error: unknown): never {
  if (error && typeof error === 'object' && 'response' in error) {
    const response = error.response;
    if (
      response &&
      typeof response === 'object' &&
      'status' in response &&
      typeof response.status === 'number' &&
      [400, 401, 403, 404, 413, 415, 422, 429].includes(response.status)
    )
      throw new LarkDeliveryRejected('Lark delivery rejected');
  }
  throw error;
}

export type LarkReactionEmoji =
  | 'OK'
  | 'OnIt'
  | 'THANKS'
  | 'WAVE'
  | 'THINKING'
  | 'THUMBSUP'
  | 'PARTY'
  | 'LAUGH'
  | 'HUG';

type LarkStatusCard = {
  title: string;
  text: string;
  status: 'info' | 'warning' | 'error' | 'success';
};

export type FeishuClient = {
  react(anchor: LarkMessageAnchor, emoji?: LarkReactionEmoji): Promise<void>;
  reply(
    anchor: LarkMessageAnchor,
    text: string,
    deliveryKey: string,
    requireChatMatch?: boolean,
  ): Promise<string>;
  replyStatusCard(
    anchor: LarkMessageAnchor,
    card: LarkStatusCard,
    deliveryKey: string,
  ): Promise<string>;
  updateStatusCard(
    cardAnchor: LarkMessageAnchor,
    card: LarkStatusCard,
  ): Promise<void>;
  replyCard(
    anchor: LarkMessageAnchor,
    card: {
      title: string;
      text: string;
      buttonText: string;
      buttonUrl: string;
    },
    deliveryKey: string,
  ): Promise<string>;
  start(handlers: {
    onMessage(event: unknown): Promise<void>;
    onDocComment(event: unknown): Promise<void>;
    onCardAction(event: unknown): Promise<CardToast>;
  }): Promise<void>;
  inspectSubscriptions?(): Promise<string[]>;
  close(): void;
};

function statusCardContent(card: LarkStatusCard): string {
  const template = {
    info: 'blue',
    warning: 'yellow',
    error: 'red',
    success: 'green',
  }[card.status];
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: card.title },
      template,
    },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: card.text } }],
  });
}

export function deliveryUuid(key: string): string {
  const bytes = createHash('sha256').update(key).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createFeishuClient(configuration: {
  appId: string;
  appSecret: string;
  tenantKey: string;
}): FeishuClient {
  const { appId, appSecret, tenantKey } = configuration;
  const client = new lark.Client({
    appId,
    appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
    logger: silentLogger,
  });
  // Delivery-only clients (Worker and office) never need an ingress socket.
  let ws: lark.WSClient | undefined;

  function close() {
    const active = ws;
    ws = undefined;
    active?.close();
  }

  function assertTenant(anchor: LarkMessageAnchor): void {
    if (anchor.appId !== appId || anchor.tenantKey !== tenantKey) {
      throw new Error('Lark delivery tenant mismatch');
    }
  }

  return {
    async react(anchor, emoji = 'OK') {
      assertTenant(anchor);
      const result = await client.im.messageReaction.create({
        path: { message_id: anchor.messageId },
        data: { reaction_type: { emoji_type: emoji } },
      });
      if (result.code !== 0) {
        throw new Error('Lark acknowledgement was rejected');
      }
    },
    async reply(anchor, text, key, requireChatMatch) {
      assertTenant(anchor);
      const result = await client.im.message
        .reply({
          path: { message_id: anchor.messageId },
          data: {
            content: JSON.stringify({ text }),
            msg_type: 'text',
            reply_in_thread: true,
            uuid: deliveryUuid(key),
          },
        })
        .catch(classifyDeliveryError);
      if (
        result.code !== 0 ||
        !result.data?.message_id ||
        (requireChatMatch && !result.data.chat_id) ||
        (result.data.chat_id && result.data.chat_id !== anchor.chatId)
      ) {
        throw new Error('Lark reply was rejected');
      }
      return result.data.message_id;
    },
    async replyStatusCard(anchor, card, key) {
      assertTenant(anchor);
      const result = await client.im.message.reply({
        path: { message_id: anchor.messageId },
        data: {
          content: statusCardContent(card),
          msg_type: 'interactive',
          reply_in_thread: true,
          uuid: deliveryUuid(key),
        },
      });
      if (
        result.code !== 0 ||
        !result.data?.message_id ||
        (result.data.chat_id && result.data.chat_id !== anchor.chatId)
      ) {
        throw new Error('Lark status card reply was rejected');
      }
      return result.data.message_id;
    },
    async updateStatusCard(anchor, card) {
      assertTenant(anchor);
      const result = await client.im.message.patch({
        path: { message_id: anchor.messageId },
        data: { content: statusCardContent(card) },
      });
      if (result.code !== 0)
        throw new Error('Lark status card update was rejected');
    },
    async replyCard(anchor, card, key) {
      assertTenant(anchor);
      const result = await client.im.message.reply({
        path: { message_id: anchor.messageId },
        data: {
          content: JSON.stringify({
            config: { wide_screen_mode: true },
            header: {
              title: { tag: 'plain_text', content: card.title },
              template: 'blue',
            },
            elements: [
              { tag: 'div', text: { tag: 'lark_md', content: card.text } },
              {
                tag: 'action',
                actions: [
                  {
                    tag: 'button',
                    text: { tag: 'plain_text', content: card.buttonText },
                    type: 'primary',
                    url: card.buttonUrl,
                  },
                ],
              },
            ],
          }),
          msg_type: 'interactive',
          reply_in_thread: true,
          uuid: deliveryUuid(key),
        },
      });
      if (
        result.code !== 0 ||
        !result.data?.message_id ||
        (result.data.chat_id && result.data.chat_id !== anchor.chatId)
      ) {
        throw new Error('Lark card reply was rejected');
      }
      return result.data.message_id;
    },
    async inspectSubscriptions() {
      const meta = await client.application.application.get({
        params: { lang: 'zh_cn' },
        path: { app_id: appId },
      });
      const app = meta.data?.app;
      if (meta.code !== 0 || app?.app_id !== appId || !app.online_version_id)
        throw new Error('Lark published version unavailable');
      const published = await client.application.applicationAppVersion.get({
        params: { lang: 'zh_cn' },
        path: { app_id: appId, version_id: app.online_version_id },
      });
      const version = published.data?.app_version;
      if (
        published.code !== 0 ||
        version?.app_id !== appId ||
        version.version_id !== app.online_version_id ||
        !version.events
      )
        throw new Error('Lark subscriptions unavailable');
      const events = new Set(version.events);
      return [
        'im.message.receive_v1',
        'drive.notice.comment_add_v1',
        'card.action.trigger',
      ].filter((name) => !events.has(name));
    },
    async start({ onMessage, onDocComment, onCardAction }) {
      const dispatcher = new lark.EventDispatcher({ logger: silentLogger });
      dispatcher.register({
        'im.message.receive_v1': onMessage,
        'drive.notice.comment_add_v1': onDocComment,
        'card.action.trigger': onCardAction,
      });
      ws ??= new lark.WSClient({
        appId,
        appSecret,
        domain: lark.Domain.Feishu,
        logger: silentLogger,
        autoReconnect: true,
      });
      const active = ws;
      try {
        await active.start({ eventDispatcher: dispatcher });
      } catch (error) {
        if (ws === active) close();
        throw error;
      }
    },
    close,
  };
}

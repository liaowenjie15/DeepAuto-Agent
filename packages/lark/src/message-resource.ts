import { createHash } from 'node:crypto';
import type { InboundAttachmentReference } from '@deepauto/contracts';
import * as lark from '@larksuiteoapi/node-sdk';
import {
  type FeedbackMessageSource,
  type LarkMessageAnchor,
  parseLarkFeedbackMessage,
} from './message-event';

export type LarkMessageResourceClient = {
  getFeedback(
    source: FeedbackMessageSource,
  ): Promise<ReturnType<typeof parseLarkFeedbackMessage>>;
  download(
    anchor: LarkMessageAnchor,
    reference: InboundAttachmentReference,
    maximumBytes: number,
  ): Promise<Buffer>;
  upload(bytes: Buffer, mediaType: string, name: string): Promise<string>;
  send(
    anchor: LarkMessageAnchor,
    providerKey: string,
    image: boolean,
    deliveryKey: string,
  ): Promise<string>;
};
const silentLogger = {
  fatal() {},
  error() {},
  warn() {},
  info() {},
  debug() {},
  trace() {},
};
function uuid(key: string) {
  const bytes = createHash('sha256').update(key).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 15) | 64;
  bytes[8] = ((bytes[8] ?? 0) & 63) | 128;
  const value = bytes.toString('hex');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
async function boundedOperation<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Attachment provider outcome unknown')),
          30_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export function createLarkMessageResourceClient(config: {
  appId: string;
  appSecret: string;
  tenantKey: string;
}): LarkMessageResourceClient {
  const client = new lark.Client({
    appId: config.appId,
    appSecret: config.appSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
    logger: silentLogger,
  });
  const assertAnchor = (anchor: LarkMessageAnchor) => {
    if (anchor.appId !== config.appId || anchor.tenantKey !== config.tenantKey)
      throw new Error('Attachment tenant rejected');
  };
  return {
    async getFeedback(source) {
      assertAnchor(source.anchor);
      const result = await boundedOperation(
        client.im.message.get({
          path: { message_id: source.anchor.messageId },
          params: { user_id_type: 'open_id' },
        }),
      );
      if (result.code !== 0 || !result.data) return null;
      return parseLarkFeedbackMessage(result.data.items, source);
    },
    async download(anchor, reference, maximumBytes) {
      assertAnchor(anchor);
      const resource = await boundedOperation(
        client.im.messageResource.get({
          path: {
            message_id: anchor.messageId,
            file_key: reference.resourceKey,
          },
          params: { type: reference.kind },
        }),
      );
      const stream = resource.getReadableStream();
      const chunks: Buffer[] = [];
      let size = 0;
      const declared = Number(resource.headers?.['content-length']);
      if (Number.isFinite(declared) && declared > maximumBytes) {
        stream.destroy();
        throw new Error('Attachment exceeds budget');
      }
      const timer = setTimeout(
        () => stream.destroy(new Error('Attachment download timed out')),
        30_000,
      );
      try {
        for await (const value of stream) {
          const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
          size += chunk.length;
          if (size > maximumBytes) throw new Error('Attachment exceeds budget');
          chunks.push(chunk);
        }
      } finally {
        clearTimeout(timer);
        stream.destroy();
      }
      if (!size) throw new Error('Attachment is empty');
      return Buffer.concat(chunks);
    },
    async upload(bytes, mediaType, name) {
      if (!bytes.length || bytes.length > 20 * 1024 * 1024)
        throw new Error('Artifact size rejected');
      if (mediaType.startsWith('image/')) {
        if (bytes.length > 10 * 1024 * 1024)
          throw new Error('Artifact image exceeds budget');
        const result = await boundedOperation(
          client.im.image.create({
            data: { image_type: 'message', image: bytes },
          }),
        );
        if (!result?.image_key)
          throw new Error('Artifact upload outcome unknown');
        return result.image_key;
      }
      const result = await boundedOperation(
        client.im.file.create({
          data: { file_type: 'stream', file_name: name, file: bytes },
        }),
      );
      if (!result?.file_key) throw new Error('Artifact upload outcome unknown');
      return result.file_key;
    },
    async send(anchor, providerKey, image, deliveryKey) {
      assertAnchor(anchor);
      const result = await boundedOperation(
        client.im.message.reply({
          path: { message_id: anchor.messageId },
          data: {
            msg_type: image ? 'image' : 'file',
            content: JSON.stringify(
              image ? { image_key: providerKey } : { file_key: providerKey },
            ),
            reply_in_thread: true,
            uuid: uuid(deliveryKey),
          },
        }),
      );
      if (
        result.code !== 0 ||
        !result.data?.message_id ||
        (result.data.chat_id && result.data.chat_id !== anchor.chatId)
      )
        throw new Error('Artifact delivery outcome unknown');
      return result.data.message_id;
    },
  };
}

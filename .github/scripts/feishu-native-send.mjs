import { createHash } from 'node:crypto';
import { invokeLark } from './feishu-native-cli.mjs';

const messageId = /^om_[A-Za-z0-9_-]{1,128}$/;
// 仅由持有发送权的 Runner 父进程调用。正文单独经 stdin 传递，避免文件展开、进程参数与日志留存。
export async function sendNativeReply(executable, executionId, claim, text) {
  const { target, cardId } = claim;
  const direct = Boolean(target.userId);
  const key = createHash('sha256')
    .update('feishu-native:' + executionId)
    .digest('hex')
    .slice(0, 40);
  const send = direct
    ? ['im', '+messages-send', '--user-id', target.userId]
    : [
        'im',
        '+messages-reply',
        '--message-id',
        target.messageId,
        '--reply-in-thread',
      ];
  const reply = await invokeLark(
    executable,
    [...send, '--idempotency-key', key, '--text', '-'],
    'bot',
    claim,
    text,
  );
  if (!reply.ok) return { status: 'UNKNOWN' };
  const data = JSON.parse(reply.text).data;
  if (
    !messageId.test(data?.message_id ?? '') ||
    (!direct && data.chat_id && data.chat_id !== target.chatId)
  )
    return { status: 'UNKNOWN' };
  let card = 'UNAVAILABLE';
  if (cardId) {
    card = 'UNKNOWN';
    const content = JSON.stringify({
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: 'green',
        title: { tag: 'plain_text', content: '已完成' },
      },
      elements: [
        {
          tag: 'div',
          text: {
            tag: 'plain_text',
            content: direct ? '已私聊回复发起人。' : '已回复本次请求。',
          },
        },
      ],
    });
    const patch = await invokeLark(
      executable,
      ['im', 'messages', 'patch', '--message-id', cardId, '--data', '-'],
      'bot',
      claim,
      JSON.stringify({ content }),
    );
    if (patch.ok) card = 'UPDATED';
  }
  return { status: 'COMPLETED', messageId: data.message_id, card };
}

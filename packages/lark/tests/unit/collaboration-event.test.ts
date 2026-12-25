import { expect, test } from 'bun:test';
import { parseMergeCardAction } from '../../src/card-action-event';
import {
  type DocumentEntry,
  mentionedInstruction,
  mergeCardContent,
} from '../../src/collaboration-client';
import { parseDocCommentNotice } from '../../src/doc-comment-event';

const scope = {
  workspaceId: 'workspace',
  appId: 'cli_demo',
  tenantKey: 'test',
  botOpenId: 'ou_bot',
};
const header = {
  app_id: scope.appId,
  tenant_key: scope.tenantKey,
  event_id: 'first',
  create_time: '1790000000000',
};
const notice = {
  ...header,
  is_mentioned: true,
  comment_id: '100',
  reply_id: '200',
  notice_meta: {
    notice_type: 'add_reply',
    file_type: 'docx',
    file_token: 'syntheticFile',
    from_user_id: { open_id: 'ou_author' },
    to_user_id: { open_id: 'ou_bot' },
  },
};

test('同一条回复的重投有相同业务键，其他回复、作者范围和不同文件保持隔离', () => {
  const first = parseDocCommentNotice(notice, scope);
  expect(first?.invocation.anchor).toBe('comment');
  expect(first?.invocation.instruction).not.toContain('syntheticFile');
  const redelivery = parseDocCommentNotice(
    { ...notice, event_id: 'second' },
    scope,
  );
  expect(first?.invocation.idempotencyKey).toBe(
    redelivery?.invocation.idempotencyKey,
  );
  expect(first?.deliveryDigest).not.toBe(redelivery?.deliveryDigest);
  for (const change of [
    { reply_id: '201' },
    { notice_meta: { ...notice.notice_meta, file_token: 'secondFile' } },
  ]) {
    expect(
      parseDocCommentNotice({ ...notice, ...change }, scope)?.invocation
        .idempotencyKey,
    ).not.toBe(first?.invocation.idempotencyKey);
  }
  for (const file_type of [
    'doc',
    'docx',
    'bitable',
    'sheet',
    'slides',
    'file',
  ] as const) {
    expect(
      parseDocCommentNotice(
        {
          ...notice,
          reply_id: undefined,
          notice_meta: {
            ...notice.notice_meta,
            notice_type: 'add_comment',
            file_type,
          },
        },
        scope,
      )?.fileType,
    ).toBe(file_type);
  }
});

test('跨租户、机器人回环、无明确提及和无定位回复均不进入队列', () => {
  for (const change of [
    { tenant_key: 'wrong' },
    { app_id: 'other' },
    { is_mentioned: false },
    { reply_id: undefined },
    { event_id: undefined },
    { notice_meta: { ...notice.notice_meta, file_type: 'wiki' } },
    {
      notice_meta: {
        ...notice.notice_meta,
        from_user_id: { open_id: scope.botOpenId },
      },
    },
    {
      notice_meta: {
        ...notice.notice_meta,
        to_user_id: { open_id: 'ou_other' },
      },
    },
  ]) {
    expect(parseDocCommentNotice({ ...notice, ...change }, scope)).toBeNull();
  }
});

test('只认当前回复中与作者和应用匹配的明确提及', () => {
  const entry: DocumentEntry = {
    fileToken: 'syntheticFile',
    fileType: 'docx',
    commentId: '100',
    replyId: '200',
    botOpenId: scope.botOpenId,
    senderOpenId: 'ou_author',
  };
  const reply = {
    user_id: entry.senderOpenId,
    reply_id: '200',
    content: {
      elements: [
        { type: 'person' as const, person: { user_id: 'ou_bot' } },
        { type: 'text_run' as const, text_run: { text: '请解释选中内容' } },
      ],
    },
  };
  expect(mentionedInstruction(entry, reply)).toBe('请解释选中内容');
  expect(
    mentionedInstruction(entry, { ...reply, user_id: 'ou_other' }),
  ).toBeNull();
  expect(mentionedInstruction(entry, { ...reply, reply_id: '201' })).toBeNull();
  expect(
    mentionedInstruction(entry, {
      ...reply,
      content: { elements: reply.content.elements.slice(1) },
    }),
  ).toBeNull();
});

test('卡片只接受原租户真人按钮事件，不接收客户端传入的目标或内部 ID', () => {
  const ticket = 'x'.repeat(60);
  const callback = {
    ...header,
    context: { open_chat_id: 'oc_demo', open_message_id: 'om_card' },
    operator: { open_id: 'ou_click' },
    action: { tag: 'button', value: { action: 'squash_merge', ticket } },
  };
  expect(
    parseMergeCardAction(callback, scope)?.invocation.providerActorId,
  ).toBe('ou_click');
  for (const change of [
    { app_id: 'other' },
    { tenant_key: 'wrong' },
    { context: {} },
    { operator: { open_id: 'ou_bot' } },
    {
      action: {
        ...callback.action,
        value: { ...callback.action.value, actorId: 'someone' },
      },
    },
  ]) {
    expect(parseMergeCardAction({ ...callback, ...change }, scope)).toBeNull();
  }
  const serialized = mergeCardContent({
    repository: 'example/project',
    number: 7,
    headSha: 'a'.repeat(40),
    headRef: 'change',
    baseRef: 'main',
    ownerOpenId: 'ou_owner',
    ticket,
    expiresAt: new Date(0),
  });
  expect(serialized.match(/"tag":"button"/g)).toHaveLength(1);
  expect(serialized).toContain('Squash');
  expect(serialized).toContain('删除源分支');
});

import { expect, test } from 'bun:test';
import {
  parseLarkFeedbackMessage,
  parseLarkSdkMessage,
} from '../../src/message-event';

const configuration = {
  appId: 'cli_test_app',
  tenantKey: 'tenant_test',
  workspaceId: 'workspace-1',
  botOpenId: 'ou_bot',
};

const event = {
  app_id: 'cli_test_app',
  tenant_key: 'tenant_test',
  sender: {
    sender_type: 'user',
    sender_id: { open_id: 'ou_user' },
  },
  message: {
    message_id: 'om_message',
    chat_id: 'oc_chat',
    chat_type: 'p2p',
    message_type: 'text',
    content: '{"text":"Summarize this thread"}',
    create_time: '1790000000000',
  },
};

const feedbackSource = {
  anchor: {
    appId: configuration.appId,
    tenantKey: configuration.tenantKey,
    messageId: event.message.message_id,
    chatId: event.message.chat_id,
  },
  senderOpenId: event.sender.sender_id.open_id,
  receivedAt: new Date(Number(event.message.create_time)),
};
const fetched = {
  message_id: event.message.message_id,
  chat_id: event.message.chat_id,
  create_time: event.message.create_time,
  updated: false,
  deleted: false,
  sender: {
    id_type: 'open_id',
    id: feedbackSource.senderOpenId,
    sender_type: 'user',
    tenant_key: configuration.tenantKey,
  },
  msg_type: 'text',
  body: { content: JSON.stringify({ text: '保存后列表未刷新' }) },
};

function firstFeedback(message_type: string, content: unknown) {
  const parsed = parseLarkSdkMessage(
    {
      ...event,
      message: {
        ...event.message,
        chat_type: 'group',
        message_type,
        content: JSON.stringify(content),
      },
    },
    {
      ...configuration,
      feedbackCandidateGroups: new Set([event.message.chat_id]),
    },
  );
  if (!parsed?.feedbackContentDigest)
    throw new Error('Missing feedback digest');
  return {
    ...feedbackSource,
    feedbackContentDigest: parsed.feedbackContentDigest,
  };
}

test('历史反馈仅接受明确未更新的消息，有摘要也必须核对原发送人和根消息', () => {
  const original = firstFeedback('text', { text: '保存后列表未刷新' });
  expect(parseLarkFeedbackMessage([fetched], feedbackSource)).toEqual({
    text: '保存后列表未刷新',
    attachments: [],
  });
  expect(
    parseLarkFeedbackMessage([{ ...fetched, updated: true }], feedbackSource),
  ).toBeNull();
  for (const changes of [
    { chat_id: 'other-chat' },
    { message_id: 'other-message' },
    { parent_id: 'parent' },
    { root_id: 'root' },
    { deleted: true },
    { updated: undefined },
    { create_time: '1790000000001' },
    { sender: { ...fetched.sender, id: 'other-user' } },
    { sender: { ...fetched.sender, tenant_key: 'other-tenant' } },
    { sender: { ...fetched.sender, sender_type: 'app' } },
    { sender: { ...fetched.sender, id_type: 'user_id' } },
  ]) {
    for (const source of [feedbackSource, original])
      expect(
        parseLarkFeedbackMessage([{ ...fetched, ...changes }], source),
      ).toBeNull();
  }
  expect(
    parseLarkFeedbackMessage([fetched, fetched], feedbackSource),
  ).toBeNull();
  expect(parseLarkFeedbackMessage([], feedbackSource)).toBeNull();
});

test('更新标记不能代替反馈正文和消息类型核对', () => {
  const text =
    'https://github.com/example/project/actions/runs/100/job/200?pr=7 检查一下';
  const source = firstFeedback('text', { text });
  for (const updated of [false, true]) {
    const message = {
      ...fetched,
      updated,
      body: { content: JSON.stringify({ text }) },
    };
    expect(parseLarkFeedbackMessage([message], source)).toEqual({
      text,
      attachments: [],
    });
    expect(
      parseLarkFeedbackMessage([{ ...fetched, updated }], source),
    ).toBeNull();
    expect(
      parseLarkFeedbackMessage(
        [
          {
            ...message,
            msg_type: 'post',
            body: {
              content: JSON.stringify({ content: [[{ tag: 'text', text }]] }),
            },
          },
        ],
        source,
      ),
    ).toBeNull();
  }
  expect(
    parseLarkSdkMessage(event, configuration)?.feedbackContentDigest,
  ).toBeUndefined();
});

test('富文本摘要兼容单语言及扁平格式，核对实际链接、标题、节点和图片顺序', () => {
  const link = { tag: 'a', text: '查看', href: 'https://example.test/first' };
  const a = { tag: 'img', image_key: 'image-a' };
  const b = { tag: 'img', image_key: 'image-b' };
  const post = { title: '现象', content: [[link, a, b]] };
  const source = firstFeedback('post', { zh_cn: post });
  const read = (content: unknown) =>
    parseLarkFeedbackMessage(
      [
        {
          ...fetched,
          updated: true,
          msg_type: 'post',
          body: { content: JSON.stringify(content) },
        },
      ],
      source,
    );
  expect(read(post)?.text).toBe('查看 https://example.test/first');
  expect(read({ ...post, title: '其他' })).toBeNull();
  expect(
    read({
      ...post,
      content: [[{ ...link, href: 'https://example.test/other' }, a, b]],
    }),
  ).toBeNull();
  expect(
    read({
      ...post,
      content: [
        [{ tag: 'text', text: '查看 https://example.test/first' }, a, b],
      ],
    }),
  ).toBeNull();
  expect(read({ ...post, content: [[link, b, a]] })).toBeNull();
});

test('单图、文件核对原始附件引用和文件名', () => {
  const file = { file_key: 'file-a', file_name: '现象.txt' };
  for (const [msg_type, original, changed] of [
    ['image', { image_key: 'image-a' }, { image_key: 'image-b' }],
    ['file', file, { ...file, file_key: 'file-b' }],
    ['file', file, { ...file, file_name: '其他.txt' }],
  ] as const) {
    const source = firstFeedback(msg_type, original);
    const read = (content: unknown) =>
      parseLarkFeedbackMessage(
        [
          {
            ...fetched,
            updated: true,
            msg_type,
            body: { content: JSON.stringify(content) },
          },
        ],
        source,
      );
    expect(read(original)?.attachments).toHaveLength(1);
    expect(read(changed)).toBeNull();
  }
});

test('反馈消息兼容单图、文件与单一语言富文本，拒绝重复或混合来源', () => {
  const read = (msg_type: string, content: unknown) =>
    parseLarkFeedbackMessage(
      [{ ...fetched, msg_type, body: { content: JSON.stringify(content) } }],
      feedbackSource,
    );
  const image = { kind: 'image' as const, resourceKey: 'img_sample' };
  expect(read('image', { image_key: image.resourceKey })).toEqual({
    text: null,
    attachments: [image],
  });
  expect(
    read('file', { file_key: 'file_sample', file_name: '现象.txt' }),
  ).toEqual({
    text: null,
    attachments: [
      { kind: 'file', resourceKey: 'file_sample', name: '现象.txt' },
    ],
  });
  const screenshot = { tag: 'img', image_key: image.resourceKey };
  const post = { content: [[{ tag: 'text', text: '列表未刷新' }, screenshot]] };
  for (const body of [post, { zh_cn: post }]) {
    expect(read('post', body)).toEqual({
      text: '列表未刷新',
      attachments: [image],
    });
    const inbound = {
      ...event,
      message: {
        ...event.message,
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify(body),
      },
    };
    const options = {
      ...configuration,
      feedbackCandidateGroups: new Set([event.message.chat_id]),
    };
    expect(parseLarkSdkMessage(inbound, options)).toMatchObject({
      mentionedBot: false,
      attachments: [image],
    });
    expect(parseLarkSdkMessage(inbound, configuration)).toBeNull();
    expect(
      parseLarkSdkMessage(
        { ...inbound, message: { ...inbound.message, parent_id: 'other' } },
        options,
      ),
    ).toBeNull();
  }
  expect(read('post', { zh_cn: post, en_us: post })).toBeNull();
  expect(read('post', { content: [[screenshot, screenshot]] })).toBeNull();
});

test('requires a trusted event-header tenant key that matches configuration', () => {
  expect(parseLarkSdkMessage(event, configuration)).toMatchObject({
    anchor: { tenantKey: 'tenant_test' },
    senderOpenId: 'ou_user',
  });

  expect(
    parseLarkSdkMessage(
      {
        ...event,
        tenant_key: undefined,
      },
      configuration,
    ),
  ).toBeNull();
  expect(
    parseLarkSdkMessage(
      {
        ...event,
        tenant_key: 'tenant_other',
      },
      configuration,
    ),
  ).toBeNull();
});

test('rejects a sender tenant key that conflicts with the trusted event header', () => {
  expect(
    parseLarkSdkMessage(
      {
        ...event,
        sender: { ...event.sender, tenant_key: 'tenant_other' },
      },
      configuration,
    ),
  ).toBeNull();
});

test('reports only a stable rejection category', () => {
  const rejected: string[] = [];

  expect(
    parseLarkSdkMessage(
      { ...event, tenant_key: 'tenant_other' },
      configuration,
      (reason) => rejected.push(reason),
    ),
  ).toBeNull();
  expect(rejected).toEqual(['tenant_mismatch']);
});

test('文字与富文本只传递本条消息中真实提及的成员，排除机器人和显示名', () => {
  const mentions = [
    { key: '@_user_1', id: { open_id: configuration.botOpenId } },
    { key: '@_user_2', id: { open_id: 'ou_person' }, name: '不能作为身份' },
  ];
  const message = { ...event.message, chat_type: 'group', mentions };
  for (const body of [
    {
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 @_user_2 是谁' }),
    },
    {
      message_type: 'post',
      content: JSON.stringify({
        content: [
          [
            { tag: 'at', user_id: '@_user_1' },
            { tag: 'at', user_id: 'ou_person', text: '错误显示名' },
            { tag: 'text', text: '是谁' },
          ],
        ],
      }),
    },
  ]) {
    expect(
      parseLarkSdkMessage(
        { ...event, message: { ...message, ...body } },
        configuration,
      ),
    ).toMatchObject({
      invocation: { instruction: '@_user_2 是谁' },
      mentions: [{ key: '@_user_2', openId: 'ou_person' }],
    });
  }
  const trailingBot = parseLarkSdkMessage(
    {
      ...event,
      message: {
        ...message,
        content: JSON.stringify({ text: '@_user_2 是谁 @_user_1' }),
      },
    },
    configuration,
  );
  expect(trailingBot?.invocation.instruction).toBe('@_user_2 是谁 @机器人');
  expect(trailingBot?.plainText).toBeUndefined();
  expect(trailingBot?.mentions).toEqual([
    { key: '@_user_2', openId: 'ou_person' },
  ]);
  const content = JSON.stringify({ text: '@_user_1 @_user_2 是谁' });
  const collision = { key: '@_user_2', id: { open_id: 'ou_other' } };
  expect(
    parseLarkSdkMessage(
      {
        ...event,
        message: { ...message, content, mentions: [...mentions, collision] },
      },
      configuration,
    ),
  ).toBeNull();
  expect(
    parseLarkSdkMessage(
      { ...event, message: { ...event.message, content } },
      configuration,
    )?.mentions,
  ).toBeUndefined();
});

test('preserves Docx URLs from a rich-text post message', () => {
  const parsed = parseLarkSdkMessage(
    {
      ...event,
      message: {
        ...event.message,
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            content: [
              [
                { tag: 'text', text: '请读取并总结文档' },
                {
                  tag: 'a',
                  text: '测试文档',
                  href: 'https://example.feishu.cn/docx/doc123456',
                },
              ],
            ],
          },
        }),
      },
    },
    configuration,
  );

  expect(parsed?.invocation.instruction).toContain(
    'https://example.feishu.cn/docx/doc123456',
  );
});

test('binds image/file resources to the authenticated current message without putting keys in instruction', () => {
  for (const [message_type, content] of [
    ['image', { image_key: 'fixture-image-key' }],
    ['file', { file_key: 'fixture-file-key', file_name: 'requirements.md' }],
  ] as const) {
    const parsed = parseLarkSdkMessage(
      {
        ...event,
        message: {
          ...event.message,
          message_type,
          content: JSON.stringify(content),
        },
      },
      configuration,
    );
    expect(parsed?.attachments).toHaveLength(1);
    expect(parsed?.anchor.messageId).toBe(event.message.message_id);
    expect(parsed?.invocation.instruction).not.toContain('fixture-');
    expect(parsed?.invocation.instruction).toBe('已发送附件，请确认接收。');
  }
});
test('group attachment requires explicit bot mention and post has a maximum of three resources', () => {
  const image = {
    ...event,
    message: {
      ...event.message,
      chat_type: 'group',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'fixture-image-key' }),
    },
  };
  expect(parseLarkSdkMessage(image, configuration)).toBeNull();
  expect(
    parseLarkSdkMessage(
      {
        ...image,
        message: {
          ...image.message,
          mentions: [{ id: { open_id: configuration.botOpenId } }],
        },
      },
      configuration,
    )?.attachments,
  ).toHaveLength(1);
  const post = {
    ...event,
    message: {
      ...event.message,
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: {
          content: [
            [
              { tag: 'text', text: '分析截图' },
              ...Array.from({ length: 4 }, (_, i) => ({
                tag: 'img',
                image_key: `image-${i}`,
              })),
            ],
          ],
        },
      }),
    },
  };
  expect(parseLarkSdkMessage(post, configuration)).toBeNull();
});

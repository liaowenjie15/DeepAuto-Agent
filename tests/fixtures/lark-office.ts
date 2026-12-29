import { afterAll, beforeEach, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { createGatewayApp } from '../../apps/gateway/src/app';
import { createLarkIngress } from '../../apps/gateway/src/lark-ingress';
import { startLarkChatRuntime } from '../../apps/worker/src/lark-chat-runtime';
import { deliverOfficeNotices } from '../../apps/worker/src/lark-office-notice';
import { officeDomain } from '../../apps/worker/src/lark-office-plan';
import { processOfficeMessage } from '../../apps/worker/src/lark-office-runtime';
import type { OfficeServices } from '../../apps/worker/src/lark-office-search';
import { processOfficeWake } from '../../apps/worker/src/lark-office-worker';
import { officeReadScopes } from '../../packages/contracts/src';
import {
  type ClaimedLarkMessage,
  claimNextLarkMessage,
  claimOfficeRun,
  consumeLarkOAuthState,
  createLarkOAuthState,
  createLarkTokenCipher,
  createOrGetLarkMessage,
  createPrismaClient,
  getTestEnvironment,
  listOfficeWakes,
  type OfficeOwner,
  saveLarkUserConnection,
} from '../../packages/db';
import {
  createLarkOAuthProvider,
  type FeishuClient,
  type OfficeQuery,
  parseOfficeQuery,
} from '../../packages/lark';

export function createOfficeFixture() {
  const db = createPrismaClient(getTestEnvironment().databaseUrl);
  const workspaceId = `test-office-${crypto.randomUUID()}`;
  const appId = 'cli_synthetic';
  const tenantKey = 'tenant_synthetic';
  const chatId = 'oc_group';
  const direct = 'oc_direct';
  const actorId = `${workspaceId}-a`;
  const openId = 'ou_synthetic';
  const scope = { workspaceId, appId, tenantKey };
  const cipher = createLarkTokenCipher(randomBytes(32).toString('base64'));
  const owner = { ...scope, actorId, expectedOpenId: openId };
  const allowedGroupChatIds = [chatId];
  const answer = '合成答复，第二阶段下周开始';
  const bodyMarker = '仅限本轮的合成正文';
  const granted = [
    'offline_access',
    'im:message:readonly',
    'search:message',
    'task:task:read',
    'search:docs:read',
    'docx:document:readonly',
    'docs:permission.member:retrieve',
    'vc:meeting.search:read',
    'minutes:minutes.search:read',
    'minutes:minutes.basic:read',
    'calendar:calendar:readonly',
  ];
  const token = crypto.randomUUID();
  function tokens(scopes = granted) {
    return {
      accessToken: token,
      refreshToken: crypto.randomUUID(),
      scopes,
      accessExpiresAt: new Date(Date.now() + 600000),
      refreshExpiresAt: new Date(Date.now() + 3600000),
    };
  }
  const calls: string[] = [];
  const directMessages: string[] = [];
  const replies: string[] = [];
  const modelInputs: string[] = [];
  type Step = string | { name: string; args: object };
  const steps: Step[] = [];
  const blankPlan = {
    sources: [],
    exclude: [],
    memberFilters: [],
    topic: '',
    period: 'unspecified',
    start: '',
    end: '',
    goal: 'summarize',
    meetingNotes: false,
  };
  const scenario: {
    plan: object;
    outputAnswer: string;
    rateLimited: boolean;
    modelDelay: number;
    intent: string;
    targets?: { type: string; value: string }[];
    requestedField?: 'name' | 'githubLogin' | 'both';
    visible: boolean;
    failDelivery: boolean;
    exchanges: number;
    wrongIdentity: boolean;
    readData: unknown;
    readMock?: (query: OfficeQuery) => Promise<unknown>;
    onRead?: (query: OfficeQuery) => Promise<void>;
  } = {
    plan: blankPlan,
    outputAnswer: answer,
    rateLimited: false,
    modelDelay: 0,
    intent: 'search',
    visible: true,
    failDelivery: false,
    exchanges: 0,
    wrongIdentity: false,
    readData: null,
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const raw = await request.text();
      const input: unknown = JSON.parse(raw);
      if (
        !input ||
        typeof input !== 'object' ||
        !('store' in input) ||
        input.store !== false ||
        raw.includes(token)
      )
        return new Response('unsafe', { status: 400 });
      modelInputs.push(raw);
      if (raw.includes('Build a bounded source plan') && scenario.rateLimited)
        return new Response('limited', {
          status: 429,
          headers: { 'retry-after': '7' },
        });
      if (scenario.modelDelay && raw.includes('Choose the next read'))
        await Bun.sleep(scenario.modelDelay);
      // 未专门指定计划的旧用例按其模拟工具脚本生成对应的明确来源。
      function mockPlan() {
        if (scenario.plan !== blankPlan) return scenario.plan;
        const domains = steps.flatMap((step) => {
          if (
            typeof step === 'string' ||
            !('args' in step.args) ||
            !Array.isArray(step.args.args)
          )
            return [];
          const query = parseOfficeQuery(step.args.args);
          return query ? [officeDomain(query)] : [];
        });
        return {
          ...blankPlan,
          sources: domains.length ? [...new Set(domains)] : ['docs'],
        };
      }
      const step = raw.includes('Classify this untrusted')
        ? JSON.stringify({
            intent: scenario.intent,
            targets: scenario.targets ?? [],
            requestedField: scenario.requestedField ?? 'name',
          })
        : raw.includes('Build a bounded source plan')
          ? JSON.stringify(mockPlan())
          : raw.includes('Write the final answer')
            ? scenario.outputAnswer
            : raw.includes('Summarize evidence for')
              ? JSON.stringify({
                  facts: [{ statement: '合成事实', date: '', sources: ['S1'] }],
                  conflicts: [],
                  unresolved: [],
                })
              : steps.shift();
      if (!step) return new Response('unexpected model call', { status: 400 });
      const id = crypto.randomUUID();
      const output =
        typeof step === 'string'
          ? {
              id,
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: step, annotations: [] }],
            }
          : {
              id,
              type: 'function_call',
              call_id: crypto.randomUUID(),
              name: step.name,
              arguments: JSON.stringify(step.args),
              status: 'completed',
            };
      return Response.json({
        id: `resp_${id}`,
        model: 'synthetic',
        status: 'completed',
        output: [output],
        usage: { input_tokens: 8, output_tokens: 12 },
      });
    },
  });
  const config = {
    ...scope,
    allowedGroupChatIds,
    cipher,
    model: 'synthetic',
    apiKey: crypto.randomUUID(),
    botResourceTokens: [],
    repositoryId: 'fake',
    appSecret: crypto.randomUUID(),
    redirectUri: 'http://127.0.0.1/callback',
    responsesUrl: `http://127.0.0.1:${server.port}/v1/responses`,
  };
  const services: OfficeServices = {
    oauth: {
      authorizationUrl: createLarkOAuthProvider(config).authorizationUrl,
      async exchangeCode() {
        scenario.exchanges++;
        return tokens();
      },
      async refresh() {
        throw new Error('unexpected refresh');
      },
      async getIdentity() {
        return {
          openId: scenario.wrongIdentity ? 'ou_another' : openId,
          tenantKey,
        };
      },
    },
    async direct(recipient, text) {
      if (recipient !== openId) throw new Error('wrong recipient');
      directMessages.push(text);
      if (scenario.failDelivery) throw new Error('synthetic timeout');
      return {
        messageId: `om_direct_${directMessages.length}`,
        chatId: direct,
      };
    },
    reader: {
      async verified() {
        return true;
      },
      async groupHasAccess(resource, group, access) {
        calls.push('acl');
        return (
          scenario.visible &&
          group === chatId &&
          access === token &&
          resource.token === 'docSynthetic'
        );
      },
      async execute(q, access) {
        if (access !== token) throw new Error('wrong token');
        calls.push(q.operation.name);
        await scenario.onRead?.(q);
        return {
          status: 'ok',
          data: scenario.readMock
            ? await scenario.readMock(q)
            : q.operation.name === 'docs +fetch'
              ? {
                  document: {
                    document_id: q.flags.get('doc'),
                    content: JSON.stringify(scenario.readData),
                  },
                }
              : scenario.readData,
        };
      },
    },
  };
  const client: FeishuClient = {
    async react() {},
    async start() {
      throw new Error('Unexpected external connection');
    },
    close() {},
    async replyCard() {
      throw new Error('Unexpected card');
    },
    async updateStatusCard() {
      throw new Error('Unexpected card');
    },
    async replyStatusCard() {
      throw new Error('Unexpected card');
    },
    async reply(_anchor: unknown, text: string) {
      replies.push(text);
      return `om_reply_${replies.length}`;
    },
  };
  const runtimeConfig = {
    ...config,
    officeSearch: services,
    repository: 'synthetic/repo',
  };
  const botOpenId = 'ou_bot';
  const ingress = createLarkIngress(db, {
    ...scope,
    botOpenId,
    client,
    allowedGroupChatIds,
    conversationEnabled: true,
    attachmentsEnabled: true,
    attachmentCipher: cipher,
  });
  function event(
    text: string,
    group = false,
    messageId = `om_${crypto.randomUUID()}`,
  ) {
    return {
      app_id: appId,
      tenant_key: tenantKey,
      sender: {
        sender_type: 'user',
        sender_id: { open_id: openId },
        tenant_key: tenantKey,
      },
      message: {
        message_id: messageId,
        chat_id: group ? chatId : direct,
        chat_type: group ? 'group' : 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: group ? `@_user_1 ${text}` : text }),
        create_time: String(Date.now()),
        ...(group && {
          mentions: [{ id: { open_id: botOpenId }, key: '@_user_1' }],
        }),
      },
    };
  }
  // 启动后立即关闭会等待本次已发起的领取和投递，避免用固定休眠猜测队列是否处理完毕。
  async function pump() {
    await startLarkChatRuntime(db, runtimeConfig, client).close();
    const wakes = await listOfficeWakes(db, config);
    await Promise.allSettled(
      wakes.map((wake) =>
        processOfficeWake(db, config, services, client, wake),
      ),
    );
    await deliverOfficeNotices(db, config, client, services);
  }
  const gateway = createGatewayApp({
    prisma: db,
    githubWebhookSecret: crypto.randomUUID(),
    githubWorkspaceId: workspaceId,
    githubBotMention: '@example',
    larkOAuth: { ...scope, cipher, provider: services.oauth },
  });
  async function cleanup() {
    await db.auditEvent.deleteMany({ where: { workspaceId } });
    await db.invocation.deleteMany({ where: { workspaceId } });
    await db.workspace.deleteMany({ where: { id: workspaceId } });
  }
  beforeEach(async () => {
    await cleanup();
    await db.workspace.create({
      data: {
        id: workspaceId,
        members: { create: { id: actorId, role: 'ADMIN', larkOpenId: openId } },
        officePolicies: { create: { appId, tenantKey, enabled: true } },
      },
    });
    for (const list of [steps, calls, directMessages, replies, modelInputs])
      list.length = 0;
    scenario.visible = true;
    scenario.wrongIdentity = false;
    scenario.failDelivery = false;
    scenario.intent = 'search';
    scenario.targets = undefined;
    scenario.requestedField = undefined;
    scenario.exchanges = 0;
    scenario.onRead = undefined;
    scenario.readMock = undefined;
    scenario.plan = blankPlan;
    scenario.outputAnswer = answer;
    scenario.rateLimited = false;
    scenario.modelDelay = 0;
    scenario.readData = {
      items: [{ message_id: 'om_source', content: bodyMarker }],
    };
  });
  afterAll(async () => {
    server.stop(true);
    await cleanup();
    await db.$disconnect();
  });

  async function enqueue(instruction: string, group = false, replyTo?: string) {
    const messageId = `om_${crypto.randomUUID()}`;
    const chat = group ? chatId : direct;
    const input = {
      authorized: {
        source: 'feishu',
        workspaceId,
        actorId,
        memberRole: 'ADMIN',
        anchor: 'message',
        instruction,
        sourceEventId: [appId, tenantKey, messageId].join(':'),
        conversationKey: [
          'feishu',
          appId,
          tenantKey,
          chat,
          group ? messageId : 'direct',
        ].join(':'),
        receivedAt: new Date().toISOString(),
      },
      anchor: { appId, tenantKey, chatId: chat, messageId },
      senderOpenId: openId,
      chatType: group ? 'group' : 'p2p',
      ...(replyTo && {
        chatReply: {
          parentMessageId: replyTo,
          allowedGroupChatIds,
          canAccept: () => true,
        },
      }),
    } as const;
    const accepted = await createOrGetLarkMessage(db, input);
    expect((await createOrGetLarkMessage(db, input)).created).toBe(false);
    expect(accepted.kind).toBe('CHAT');
    return claim();
  }
  async function claim() {
    const message = await claimNextLarkMessage(db, scope);
    if (!message) throw new Error('No claimed message');
    return message;
  }
  function asOwner(message: ClaimedLarkMessage): OfficeOwner {
    return {
      ...owner,
      invocationId: message.invocationId,
      conversationKey: message.conversationKey,
      chatId: message.anchor.chatId,
      chatType: message.chatType,
      allowedGroupChatIds,
    };
  }
  async function run(message: ClaimedLarkMessage, storage = db) {
    const result = await processOfficeMessage(
      storage,
      config,
      services,
      client,
      message,
    );
    if (result === 'handled') {
      try {
        await processOfficeWake(storage, config, services, client, {
          messageId: message.id,
          generation: 1,
        });
      } finally {
        await deliverOfficeNotices(storage, config, client, services);
      }
    }
    return result;
  }
  async function leased(message: ClaimedLarkMessage) {
    const run = await claimOfficeRun(
      db,
      config,
      { messageId: message.id, generation: 1 },
      crypto.randomUUID(),
    );
    if (!run) throw new Error('Missing office lease');
    return run.request;
  }
  async function grantState(
    officeRead = true,
    scopes: readonly string[] = officeReadScopes,
  ) {
    const raw = await createLarkOAuthState(db, {
      ...owner,
      officeRead,
      scopes,
    });
    const state = await consumeLarkOAuthState(db, raw, scope);
    if (!state) throw new Error('No test state');
    return state;
  }
  async function grant(scopes = granted) {
    const state = await grantState();
    expect(
      await saveLarkUserConnection(db, {
        state,
        appId,
        tenantKey,
        openId,
        cipher,
        tokens: tokens(scopes),
      }),
    ).toBe(true);
    return state.sequence;
  }
  function command(...args: string[]) {
    return { name: 'lark_cli', args: { args } };
  }
  const doc = command('docs', '+fetch', '--doc', 'docSynthetic');
  function authorizationLink(text: string | undefined) {
    const value = text?.split('\n').at(-1);
    if (!value) throw new Error('No authorization');
    return new URL(value);
  }
  function callback(url: URL) {
    return gateway.request(
      `/callback?code=synthetic&state=${url.searchParams.get('state')}`,
    );
  }
  return {
    db,
    workspaceId,
    appId,
    tenantKey,
    chatId,
    direct,
    actorId,
    openId,
    scope,
    cipher,
    owner,
    allowedGroupChatIds,
    answer,
    bodyMarker,
    granted,
    token,
    tokens,
    calls,
    directMessages,
    replies,
    modelInputs,
    steps,
    blankPlan,
    config,
    services,
    client,
    runtimeConfig,
    botOpenId,
    ingress,
    event,
    pump,
    gateway,
    enqueue,
    claim,
    asOwner,
    run,
    leased,
    grantState,
    grant,
    command,
    doc,
    authorizationLink,
    callback,
    scenario,
  };
}

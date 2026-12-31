import { randomBytes } from 'node:crypto';
import { createGatewayApp } from '../../apps/gateway/src/app';
import {
  consumeLarkOAuthState,
  createLarkOAuthState,
  larkDocumentPermissionScope,
  saveLarkUserConnection,
} from '../../packages/db/src';
import type { GitHubActionsOidcTokenVerifier } from '../../packages/github/src';
import type { LarkOfficeCli } from '../../packages/lark/src';
import {
  type ExpectedExecution,
  syntheticRepository,
} from './execution-matrix';
import {
  agent,
  analysis,
  answer,
  code,
  type ExecutionFixture,
  field,
  native,
  nativeV2,
  office,
  qa,
  question,
  referenceQuestion,
  smoke,
} from './unified-execution';

export const officeCommand = {
  args: [
    'base',
    '+field-create',
    `--base-token=${field.appToken}`,
    `--table-id=${field.tableId}`,
    `--json=${JSON.stringify({ name: field.name, type: 'text' })}`,
  ],
};

export async function prepareOfficeGrant(f: ExecutionFixture) {
  const scopes = [
    larkDocumentPermissionScope,
    'bitable:app:readonly',
    'offline_access',
  ];
  const { workspaceId, appId, tenantKey } = f.scope;
  const value = await createLarkOAuthState(f.prisma, {
    workspaceId,
    appId,
    tenantKey,
    actorId: f.actorId,
    expectedOpenId: f.senderOpenId,
    scopes,
  });
  const state = await consumeLarkOAuthState(f.prisma, value, {
    workspaceId,
    appId,
    tenantKey,
  });
  if (!state) throw new Error('Synthetic grant unavailable');
  return saveLarkUserConnection(f.prisma, {
    state,
    appId: f.scope.appId,
    openId: f.senderOpenId,
    tenantKey: f.scope.tenantKey,
    tokens: {
      accessToken: crypto.randomUUID(),
      refreshToken: crypto.randomUUID(),
      accessExpiresAt: new Date(Date.now() + 600_000),
      refreshExpiresAt: new Date(Date.now() + 3600_000),
      scopes,
    },
    cipher: f.cipher,
  });
}

function policy(row: ExpectedExecution) {
  const target = syntheticRepository(row);
  return {
    ...target,
    audience: row.audience,
    workflowRef: `${target.repository}/.github/workflows/${row.workflow}@refs/heads/main`,
    ref: 'refs/heads/main',
    eventName: 'workflow_dispatch',
  };
}

// 同时启用所有执行策略。只模拟签名验证和外部服务，准入、绑定、时限与回调仍由真实网关核验。
export function runnerGateway(
  f: ExecutionFixture,
  executionId: string,
  unknownWrite = false,
  supplement?: string,
) {
  const { runId, run, capability } = f.actions.runFor(executionId);
  const { row } = run;
  const offeredTools: number[] = [];
  const userMessages: number[] = [];
  const calls = {
    model: 0,
    offeredTools,
    userMessages,
    writes: 0,
    readbacks: 0,
    userChecks: 0,
    botChecks: 0,
    safe: true,
  };
  const sessionTokenSecret = randomBytes(32).toString('base64url');
  const commit = { sha: 'a'.repeat(40), workflow_sha: 'a'.repeat(40) };
  const verifyOidcToken: GitHubActionsOidcTokenVerifier = async (
    token,
    expected,
  ) => {
    const profile = f.actions.adapter(token).row;
    const actual = policy(profile);
    if (expected.audience !== actual.audience)
      throw new Error('Audience denied');
    return {
      repository: actual.repository,
      ...commit,
      repository_id: actual.repositoryId,
      workflow_ref: actual.workflowRef,
      ref: actual.ref,
      event_name: actual.eventName,
      run_id: String(runId),
      run_attempt: 1,
    };
  };
  const workflow = (profile: ExpectedExecution) => ({
    oidcTrustPolicy: policy(profile),
    verifyOidcToken,
  });
  const execute: LarkOfficeCli['execute'] = async (args, identity) => {
    const createdField = { id: 'fldCreated', name: field.name, type: 'text' };
    if (args[1] === 'permission.members') {
      if (identity === 'bot') calls.botChecks++;
      else calls.userChecks++;
      return { status: 'ok', data: { auth_result: true } };
    }
    if (args[1] === 'GET') {
      if (args[2] === `/open-apis/bitable/v1/apps/${field.appToken}`)
        return {
          status: 'ok',
          data: { app: { app_token: field.appToken, is_advanced: false } },
        };
      return { status: 'ok', data: { items: [], has_more: false } };
    }
    if (identity === 'bot' && args[1] === '+field-create') {
      calls.writes++;
      return unknownWrite
        ? { status: 'unknown' }
        : { status: 'ok', data: { created: true, field: createdField } };
    }
    if (identity === 'bot' && args[1] === '+field-get') {
      calls.readbacks++;
      return { status: 'ok', data: { field: createdField } };
    }
    calls.safe = false;
    throw new Error('Unexpected provider operation');
  };
  const model = 'synthetic-model';
  const modelResponse = async (
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    calls.model++;
    const body = JSON.parse(String(init?.body));
    calls.safe &&= body.model === model;
    if (row !== code) calls.safe &&= body.store === false;
    if (row === qa || row === smoke || row === analysis)
      calls.safe &&= Array.isArray(body.tools) && body.tools.length === 0;
    if (row === agent) {
      const inputs: unknown[] = body.input;
      const isUser = (item: unknown) =>
        item !== null &&
        typeof item === 'object' &&
        'role' in item &&
        item.role === 'user';
      calls.userMessages.push(inputs.filter(isUser).length);
      calls.offeredTools.push(body.tools.length);
      calls.safe &&=
        (body.tools.length === 0 ||
          (body.tools.length === 2 &&
            body.tools[0].name === 'mcp__office__read_skill' &&
            body.tools[1].name === 'mcp__office__cli_help')) &&
        body.input?.[0]?.content?.[0]?.text === referenceQuestion &&
        !JSON.stringify(body).includes('Untrusted runner input') &&
        body.parallel_tool_calls === false &&
        body.reasoning?.effort === 'medium';
    }
    if (row === qa) {
      const expected = supplement
        ? [question, supplement].map((text) => ({
            role: 'user',
            content: [{ type: 'input_text', text }],
          }))
        : question;
      calls.safe &&=
        JSON.stringify(body.input) === JSON.stringify(expected) &&
        body.reasoning?.effort === 'medium';
    }
    if (row === smoke)
      calls.safe &&=
        typeof body.input === 'string' && body.input.includes('17 + 25');
    if (row === office)
      calls.safe &&= body.instructions?.includes('base +field-create') === true;
    if (row === native || row === nativeV2)
      return new Response('data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    const text = row === smoke ? `42 | ${body.input.split('"')[1]}` : answer;
    return Response.json({
      output_text: text,
      usage: { input_tokens: 17, output_tokens: 5 },
    });
  };
  const proxy = {
    publicBaseUrl: 'https://gateway.example.test/codex/proxy/v1',
    upstreamResponsesUrl: 'https://upstream.example.test/responses',
    upstreamApiKey: crypto.randomUUID(),
    model,
    sessionTokenSecret,
    fetch: modelResponse,
  };
  const identity = { openId: f.senderOpenId, tenantKey: f.scope.tenantKey };
  const refreshScopes: string[] = [];
  const edit = { allowed: true, checks: 0, async beforeIssue() {} };
  const oauth = {
    getIdentity: async () => identity,
    authorizationUrl() {
      throw new Error('Unexpected authorization');
    },
    async exchangeCode() {
      throw new Error('Unexpected exchange');
    },
    async refresh() {
      if (!refreshScopes.length) throw new Error('Unexpected refresh');
      return {
        accessToken: crypto.randomUUID(),
        refreshToken: crypto.randomUUID(),
        accessExpiresAt: new Date(Date.now() + 600_000),
        refreshExpiresAt: new Date(Date.now() + 3600_000),
        scopes: [...refreshScopes],
      };
    },
  };
  const app = createGatewayApp({
    prisma: f.prisma,
    githubWorkspaceId: f.scope.workspaceId,
    githubBotMention: '@fixture',
    githubWebhookSecret: crypto.randomUUID(),
    githubActions: workflow(code),
    codexProxy: proxy,
    larkOAuth: {
      workspaceId: f.scope.workspaceId,
      tenantKey: f.scope.tenantKey,
      appId: f.scope.appId,
      cipher: f.cipher,
      provider: oauth,
    },
    codexSmoke: { ...workflow(smoke), workspaceId: f.scope.workspaceId, proxy },
    codexFeishu: {
      ...workflow(qa),
      scope: f.scope,
      native: {
        allowedGroupChatIds: [f.chatId],
        async canEditNative() {
          edit.checks++;
          await edit.beforeIssue();
          return edit.allowed;
        },
        async botAccessToken() {
          return crypto.randomUUID();
        },
      },
      proxy,
      supplementPilot: { memberId: f.actorId, groupChatId: f.chatId },
    },
    codexFeishuOffice: {
      ...workflow(office),
      scope: {
        ...f.scope,
        office: { memberId: f.actorId, groupChatId: f.chatId },
      },
      proxy,
      service: {
        pilot: f.pilot,
        botOpenId: 'ou_SyntheticBot',
        cipher: f.cipher,
        client: f.client,
        cli: { verified: async () => true, execute },
        oauth,
      },
    },
    repositoryAnalysis: {
      ...workflow(analysis),
      enabled: true,
      cipher: f.cipher,
      proxy,
      fetch: modelResponse as typeof fetch,
      controller: f.actions.adapter(analysis.id).controller,
      async issueReadToken() {
        throw new Error('No external repository access');
      },
    },
  });
  const post = async (url: string, body: unknown, token: string = row.id) =>
    app.fetch(
      new Request(`https://gateway.example.test${url}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
    );
  const base = `/github/actions/${row === analysis ? 'analyses' : 'executions'}/${executionId}`;
  const request = (
    path: string,
    body: unknown = {},
    identity: ExpectedExecution = row,
  ) => post(`${base}/${path}`, body, identity.id);
  const bootstrap = (identity: ExpectedExecution = row) =>
    request(
      'bootstrap',
      {
        capability: capability(),
        ...((supplement || identity === agent) && { supplementVersion: 1 }),
      },
      identity,
    );
  const proxyPath =
    row === analysis
      ? '/codex/analysis-proxy/v1/responses'
      : '/codex/proxy/v1/responses';
  async function session(body = {}) {
    const response = await request('codex/session', body);
    if (response.status !== 200) throw new Error('Model session rejected');
    const payload: unknown = await response.json();
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('accessToken' in payload) ||
      typeof payload.accessToken !== 'string' ||
      !payload.accessToken
    )
      throw new Error('Missing model session');
    const { accessToken } = payload;
    const tools: unknown[] =
      'tools' in payload && Array.isArray(payload.tools) ? payload.tools : [];
    const functions = tools.map((item) => {
      if (
        !item ||
        typeof item !== 'object' ||
        !('name' in item) ||
        typeof item.name !== 'string'
      )
        throw new Error('Invalid tool declaration');
      return { type: 'function', name: `mcp__office__${item.name}` };
    });
    return {
      model: (history: unknown[] = []) =>
        post(
          proxyPath,
          row === agent
            ? {
                input: [
                  { role: 'user', content: 'Untrusted runner input' },
                  ...history,
                ],
                tools: [
                  ...functions,
                  { type: 'function', name: 'mcp__office__lark_cli' },
                  { type: 'function', name: 'shell' },
                ],
              }
            : row === office
              ? { input: [] }
              : row === analysis
                ? { input: 'Synthetic analysis', max_output_tokens: 100 }
                : {
                    input: 'Untrusted runner input',
                    model: 'untrusted',
                    reasoning: { effort: 'high' },
                    tools: [{ type: 'function' }],
                  },
          accessToken,
        ),
      tool: () =>
        post('/codex/proxy/v1/lark-office/tool', officeCommand, accessToken),
      reference: (call: unknown) =>
        post('/codex/proxy/v1/feishu-agent/tool', call, accessToken),
      crossProxy: () =>
        post(
          row === analysis
            ? '/codex/proxy/v1/responses'
            : '/codex/analysis-proxy/v1/responses',
          { input: 'Synthetic analysis' },
          accessToken,
        ),
    };
  }
  return {
    request,
    bootstrap,
    session,
    runId,
    calls,
    commit,
    identity,
    refreshScopes,
    edit,
  };
}

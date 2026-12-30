import {
  codexFeishuNativeCallbackSchema,
  codexFeishuNativeClaimSchema,
  codexFeishuNativeControlSchema,
  codexFeishuNativeReadSchema,
  officeSafeText,
} from '@deepauto/contracts';
import {
  acceptNativeCallback,
  type ExecutionRunIdentity,
  getActiveExecutionBootstrap,
  getLarkUserAccessToken,
  NativeCardPending,
  nativeControl,
  prepareNativeAction,
  rejectNativeIdentity,
} from '@deepauto/db';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { GatewayConfiguration } from './app';
import { maximumCodexRequestBytes } from './codex-question';

const noStore = { 'cache-control': 'no-store' };
const denied = (status = 409) =>
  Response.json({ status: 'unavailable' }, { status, headers: noStore });
const json = (data: unknown) => Response.json(data, { headers: noStore });
type Config = GatewayConfiguration;
type Verify = (
  authorization: string | undefined,
) => Promise<ExecutionRunIdentity | null>;

// 只承接原生客户端的本轮输入。禁用提供方托管工具、跨会话引用和保存，模型与强度由服务端决定。
const localTool = z.object({
  type: z.literal('function'),
  name: z.enum([
    'exec_command',
    'write_stdin',
    'shell_command',
    'shell',
    'update_plan',
  ]),
  description: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()),
  strict: z.boolean().optional(),
});
const frame = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message'),
    role: z.enum(['user', 'developer', 'assistant']),
    content: z.array(
      z.object({
        type: z.enum(['input_text', 'output_text']),
        text: z.string(),
      }),
    ),
    phase: z.enum(['commentary', 'final_answer']).nullish(),
  }),
  z.object({
    type: z.literal('function_call'),
    name: localTool.shape.name,
    call_id: z.string(),
    arguments: z.string(),
  }),
  z.object({
    type: z.literal('function_call_output'),
    call_id: z.string(),
    output: z.union([
      z.string(),
      z.array(z.object({ type: z.literal('input_text'), text: z.string() })),
    ]),
  }),
  z.object({
    type: z.literal('reasoning'),
    summary: z.array(
      z.object({ type: z.literal('summary_text'), text: z.string() }),
    ),
    encrypted_content: z.string().nullish(),
  }),
]);
const modelRequest = z.strictObject({
  attemptId: codexFeishuNativeClaimSchema.shape.attemptId,
  request: z.object({
    model: z.string(),
    input: z.array(frame).min(1),
    tools: z.array(z.unknown()),
    stream: z.literal(true),
    instructions: z.string().optional(),
    previous_response_id: z.null().optional(),
    conversation: z.null().optional(),
  }),
});

// Docx 的资源引用和 CLI 的分页参数都用 token 命名。只在对应工具帧的检查副本中
// 区分这些字段名，属性值、其他字段和用户输入仍走原检查。发给模型的内容保持原样。
function safeNativeFrame(item: z.infer<typeof frame>) {
  if (item.type === 'function_call_output') {
    const check = (text: string) =>
      officeSafeText(
        text
          .replace(/\\+(?=["'])/g, '')
          .replace(
            /(<(?:sheet|bitable|cite|synced_reference|img|source|whiteboard)(?:\s+[\w:-]+="[^"<>]*")*\s+)(?:src-)?token(?=="[^"<>]+"[^<>]*>)/g,
            '$1resource_id',
          ),
      );
    return (
      officeSafeText(item.call_id) &&
      (typeof item.output === 'string'
        ? check(item.output)
        : item.output.every((part) => check(part.text)))
    );
  }
  if (item.type === 'function_call') {
    // write_stdin 的数字编号是本轮 Shell 子进程，和登录会话无关。
    const args =
      item.name === 'write_stdin'
        ? item.arguments.replace(
            /"session_id"\s*:(?=\s*\d+\s*[,}])/g,
            '"process":',
          )
        : item.arguments.replace(
            /--(page|base|file|folder|spreadsheet|node|parent)-token=/g,
            '--$1-cursor=',
          );
    return officeSafeText(item.call_id) && officeSafeText(args);
  }
  return officeSafeText(JSON.stringify(item));
}

const claimRequest = z.discriminatedUnion('action', [
  codexFeishuNativeClaimSchema,
  codexFeishuNativeControlSchema,
  codexFeishuNativeReadSchema,
]);
async function claim(
  config: Config,
  run: ExecutionRunIdentity,
  executionId: string,
  body: unknown,
  signal: AbortSignal,
) {
  const feishu = config.codexFeishu;
  const oauth = config.larkOAuth;
  const parsed = claimRequest.safeParse(body);
  if (!parsed.success || !feishu?.native || !oauth) return denied(400);
  if (parsed.data.action === 'control') {
    const status = await nativeControl(
      config.prisma,
      run,
      executionId,
      parsed.data.attemptId,
    );
    return status ? json({ status }) : denied();
  }
  if (parsed.data.action === 'read_finished') {
    const { attemptId, ...receipt } = parsed.data;
    await prepareNativeAction(
      config.prisma,
      run,
      executionId,
      attemptId,
      receipt,
    );
    return json({ status: 'accepted' });
  }
  const { attemptId, action } = parsed.data;
  const prepare = (step: typeof action | 'check_user') =>
    prepareNativeAction(config.prisma, run, executionId, attemptId, {
      action: step,
    });
  if (action === 'context') {
    const access = await prepare(action);
    const task = await getActiveExecutionBootstrap(
      config.prisma,
      executionId,
      new Date(),
      undefined,
      run,
    );
    if (!task || task.attemptId !== attemptId) return denied();
    return json({
      model: feishu.proxy.model,
      effort: access.effort,
      deadline: access.deadline,
      instruction: task.instruction,
      chatType: access.chatType,
      messageId: access.messageId,
      thread: access.thread,
      parentId: access.parentId,
      cardPending: access.cardPending,
    });
  }
  if (action === 'user') {
    const access = await prepare('user');
    const unavailable = () => json({ authorized: false });
    if (!access.grant) return unavailable();
    const token = await getLarkUserAccessToken(config.prisma, {
      ...access,
      officeGrant: access.grant,
      cipher: oauth.cipher,
      refresh: oauth.provider.refresh,
      requiredScopes: ['offline_access'],
    });
    if (!token) return unavailable();
    const identity = await oauth.provider.getIdentity(token, signal);
    if (
      identity.openId !== access.expectedOpenId ||
      identity.tenantKey !== access.tenantKey
    ) {
      await rejectNativeIdentity(config.prisma, access, access.grant);
      return unavailable();
    }
    const current = await prepare('check_user');
    if (
      current.grant !== access.grant ||
      current.expectedOpenId !== identity.openId
    )
      return denied();
    return json({
      authorized: true,
      appId: current.appId,
      openId: current.expectedOpenId,
      accessToken: token,
      readId: current.auditId,
    });
  }
  // 先核对运行，再取得应用身份，最后复核并领取唯一发送权。网络失败没有二次发送路径。
  await prepare('context');
  const accessToken = await feishu.native.botAccessToken();
  const current = await prepare(action);
  if (action === 'bot')
    return json({ appId: current.appId, accessToken, readId: current.auditId });
  return json({
    appId: current.appId,
    accessToken,
    cardId: current.cardId,
    target:
      current.privateOnly && current.chatType === 'GROUP'
        ? { userId: current.expectedOpenId }
        : { messageId: current.messageId, chatId: current.chatId },
  });
}

async function model(
  config: Config,
  run: ExecutionRunIdentity,
  executionId: string,
  body: unknown,
  signal: AbortSignal,
) {
  const parsed = modelRequest.safeParse(body);
  const proxy = config.codexFeishu?.proxy;
  if (!parsed.success || !proxy || parsed.data.request.model !== proxy.model)
    return denied(400);
  const { attemptId, request } = parsed.data;
  const tools = request.tools.flatMap((item) => {
    const tool = localTool.safeParse(item);
    return tool.success ? [tool.data] : [];
  });
  if (!tools.some((tool) => tool.name === 'exec_command')) return denied(400);
  const wire = {
    model: proxy.model,
    input: request.input,
    instructions: request.instructions,
    tools,
    store: false,
    stream: true,
    parallel_tool_calls: false,
    include: ['reasoning.encrypted_content'],
  };
  const payload = JSON.stringify(wire);
  if (
    !request.input.every(safeNativeFrame) ||
    !officeSafeText(wire.instructions ?? '') ||
    !tools.every((tool) => officeSafeText(tool.description ?? ''))
  )
    return denied(400);
  const access = await prepareNativeAction(
    config.prisma,
    run,
    executionId,
    attemptId,
    { action: 'model', bytes: Buffer.byteLength(payload) + 128 },
  );
  const result = await (proxy.fetch ?? fetch)(proxy.upstreamResponsesUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(
        Math.min(120_000, Math.max(1, access.deadline - Date.now())),
      ),
    ]),
    headers: {
      authorization: `Bearer ${proxy.upstreamApiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      ...wire,
      reasoning: { effort: access.effort },
      max_output_tokens: access.output,
    }),
  });
  if (
    !result.ok ||
    !result.body ||
    !result.headers.get('content-type')?.startsWith('text/event-stream')
  ) {
    await result.body?.cancel();
    return denied(502);
  }
  return new Response(result.body, {
    headers: { ...noStore, 'content-type': 'text/event-stream' },
  });
}

export function mountNativeRoutes(
  app: Hono,
  config: Config,
  verify: Verify,
  read: (request: Request, limit: number) => Promise<unknown>,
) {
  if (!config.codexFeishu?.native) return;
  for (const operation of ['claim', 'responses'] as const) {
    app.post(
      `/github/actions/executions/:executionId/native/${operation}`,
      async (context) => {
        const id = context.req.param('executionId');
        if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return denied(400);
        const authorization = context.req.header('authorization');
        const run = await verify(authorization);
        if (!run?.feishu?.native) return denied(401);
        const request = context.req.raw;
        try {
          const body = await read(
            request,
            operation === 'claim' ? 1024 : maximumCodexRequestBytes,
          );
          // 读体期间 OIDC 可能过期。凭据和上游访问均须从本次请求的有效身份重新派生。
          const current = await verify(authorization);
          if (
            !current?.feishu?.native ||
            current.externalRunId !== run.externalRunId
          )
            return denied(401);
          return await (operation === 'claim' ? claim : model)(
            config,
            current,
            id,
            body,
            request.signal,
          );
        } catch (error) {
          if (error instanceof NativeCardPending)
            return Response.json(
              { status: 'card_pending' },
              { status: 409, headers: noStore },
            );
          return denied();
        }
      },
    );
  }
}

export async function nativeCallback(
  config: Config,
  run: ExecutionRunIdentity,
  id: string,
  payload: unknown,
) {
  const body = codexFeishuNativeCallbackSchema.safeParse(payload);
  if (!body.success) return denied(400);
  try {
    const settled = await acceptNativeCallback(
      config.prisma,
      id,
      run,
      body.data,
      config.now?.(),
    );
    return settled.accepted
      ? Response.json({ status: 'accepted' }, { status: 202, headers: noStore })
      : denied();
  } catch {
    return denied(503);
  }
}

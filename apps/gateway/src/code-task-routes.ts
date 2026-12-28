import {
  type CodeTaskRun,
  claimCommentDelivery,
  type ExecutionBootstrap,
  type ExecutionRunIdentity,
  markCodeTaskModelBatch,
  prepareCodeTask,
} from '@deepauto/db';
import {
  hasGitHubCodePermission,
  verifyExecutionProxyToken,
} from '@deepauto/github';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { configuredCodexProxy, GatewayConfiguration } from './app';
import { maximumCodexRequestBytes } from './codex-question';

type ReadJson = (request: Request, maximumBytes: number) => Promise<unknown>;
type WorkflowRun = (
  authorization: string | undefined,
) => Promise<ExecutionRunIdentity | null>;

function codeScope(config: GatewayConfiguration) {
  const trust = config.githubActions?.oidcTrustPolicy;
  const scope = config.codeTasks;
  if (
    !scope ||
    !trust ||
    trust.repositoryId !== scope.repositoryId ||
    trust.repository !== scope.repository
  )
    return null;
  return scope;
}

export async function allowCodeBootstrap(
  configuration: GatewayConfiguration,
  run: ExecutionRunIdentity,
  bootstrap: ExecutionBootstrap,
) {
  const scope = codeScope(configuration);
  if (!scope || run.codeRepositoryId !== scope.repositoryId) return false;
  const access = await prepareCodeTask(
    configuration.prisma,
    scope,
    {
      ...run,
      executionId: bootstrap.executionId,
      attemptId: bootstrap.attemptId,
    },
    { action: 'bootstrap' },
  );
  return access?.kind === 'idle';
}

const request = z.strictObject({
  attemptId: z.string().min(1).max(128),
  batch: z.number().int().nonnegative(),
  action: z.enum(['poll', 'stop', 'delivery']),
});
export function mountCodeTaskRoutes(
  app: Hono,
  configuration: GatewayConfiguration,
  workflowRun: WorkflowRun,
  readJson: ReadJson,
) {
  app.post(
    '/github/actions/executions/:executionId/comment-delivery',
    async (context) => {
      const run = await workflowRun(context.req.header('authorization'));
      const trust = configuration.githubActions?.oidcTrustPolicy;
      const lark = configuration.larkOAuth;
      if (
        !run?.codeRepositoryId ||
        !trust ||
        run.codeRepositoryId !== trust.repositoryId ||
        !lark?.workspaceId
      )
        return context.json({ error: 'delivery unavailable' }, 403);
      const target = await claimCommentDelivery(
        configuration.prisma,
        {
          repository: trust.repository,
          repositoryId: trust.repositoryId,
          workspaceId: lark.workspaceId,
          tenantKey: lark.tenantKey,
          appId: lark.appId,
        },
        {
          executionId: context.req.param('executionId'),
          externalRunId: run.externalRunId,
          externalRunAttempt: run.externalRunAttempt,
        },
        (identity) =>
          hasGitHubCodePermission(
            configuration.githubCodePermissionReader,
            identity,
          ),
      );
      if (!target) return context.json({ error: 'delivery unavailable' }, 403);
      context.header('Cache-Control', 'no-store');
      return context.json(target);
    },
  );

  const scope = codeScope(configuration);
  if (!scope) return;
  for (const route of ['code-supplements', 'code-delivery']) {
    app.post('/github/actions/executions/:executionId/' + route, async (c) => {
      c.header('Cache-Control', 'no-store');
      const run = await workflowRun(c.req.header('authorization'));
      if (run?.codeRepositoryId !== scope.repositoryId)
        return c.json({ error: 'code task unavailable' }, 403);
      const body = request.safeParse(await readJson(c.req.raw, 1024));
      if (
        !body.success ||
        (route === 'code-delivery') !== (body.data.action === 'delivery')
      )
        return c.json({ error: 'invalid request' }, 400);
      const { attemptId, batch, action } = body.data;
      const executionId = c.req.param('executionId');
      if (!executionId) return c.json({ error: 'invalid execution' }, 400);
      try {
        const result = await prepareCodeTask(
          configuration.prisma,
          scope,
          { ...run, attemptId, executionId },
          { action, batch },
        );
        if (!result || result.kind === 'model')
          return c.json({ error: 'code task unavailable' }, 409);
        return c.json(result.kind === 'delivery' ? result.target : result);
      } catch {
        return c.json({ error: 'code task unavailable' }, 503);
      }
    });
  }
}

const hookMessage = z.object({
  type: z.literal('message'),
  role: z.enum(['developer', 'user']),
  content: z.tuple([
    z.object({ type: z.literal('input_text'), text: z.string() }),
  ]),
});

// PostToolUse 会生成 developer 消息，Stop 会生成带 hook 标签的 user 消息。
// 仅替换本次执行的完整标记。业务正文始终按不可信用户数据发送，不进入 Hook 或开发者指令。
export function injectCodeBatches(
  input: unknown[],
  batches: { marker: string; supplements: string[] }[],
) {
  const history = new Map(
    batches.map((batch, index) => [
      batch.marker,
      { index, supplements: batch.supplements },
    ]),
  );
  // 压缩可以移除早期上下文，保留下来的 Hook 标记仍须按原领取顺序出现。
  let previous = -1;
  const messages: unknown[] = [];
  for (const item of input) {
    const parsed = hookMessage.safeParse(item);
    if (!parsed.success) {
      messages.push(item);
      continue;
    }
    const {
      role,
      content: [{ text }],
    } = parsed.data;
    const marker =
      role === 'developer'
        ? text
        : /^<hook_prompt hook_run_id="stop:[^"\r\n]+">(DEEPAUTO_CODE_BATCH_[0-9a-f]{64})<\/hook_prompt>$/u.exec(
            text,
          )?.[1];
    if (!marker?.startsWith('DEEPAUTO_CODE_BATCH_')) {
      messages.push(item);
      continue;
    }
    const entry = history.get(marker);
    if (!entry || entry.index <= previous) return null;
    const { supplements, index } = entry;
    previous = index;
    messages.push({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: JSON.stringify({ supplements }) }],
    });
  }
  return { messages, latest: previous >= 0 && previous === batches.length - 1 };
}

const unavailable = (status = 403) =>
  Response.json(
    { error: 'code task unavailable' },
    { status, headers: { 'cache-control': 'no-store' } },
  );
export async function proxyCodeTask(
  configuration: GatewayConfiguration,
  proxy: ReturnType<typeof configuredCodexProxy>,
  request: Request,
  token: string,
  executionId: string,
  binding: { runId: string; runAttempt: number; attemptId: string },
  readJson: ReadJson,
) {
  const scope = codeScope(configuration);
  if (!scope) return unavailable();
  const run: CodeTaskRun = {
    executionId,
    attemptId: binding.attemptId,
    externalRunId: BigInt(binding.runId),
    externalRunAttempt: binding.runAttempt,
  };
  try {
    const body = z
      .looseObject({ input: z.array(z.unknown()) })
      .safeParse(await readJson(request, maximumCodexRequestBytes));
    if (!body.success) return unavailable(400);
    const prepared = await prepareCodeTask(configuration.prisma, scope, run, {
      action: 'model',
    });
    if (prepared?.kind !== 'model') return unavailable();
    const injected = injectCodeBatches(body.data.input, prepared.batches);
    const first = prepared.modelBatch !== prepared.batch;
    if (!injected || (first && !injected.latest)) return unavailable();
    const data = JSON.stringify({
      ...body.data,
      input: injected.messages,
      model: proxy.model,
    });
    if (Buffer.byteLength(data) > maximumCodexRequestBytes)
      return unavailable(413);
    const current = await verifyExecutionProxyToken(
      token,
      proxy.sessionTokenSecret,
      configuration.now?.(),
    );
    if (
      current.execution_id !== executionId ||
      current.code_run?.attemptId !== run.attemptId ||
      current.code_run.runId !== binding.runId ||
      current.code_run.runAttempt !== binding.runAttempt
    )
      return unavailable();
    const response = await (configuration.codexProxy?.fetch ?? fetch)(
      proxy.upstreamResponsesUrl,
      {
        method: 'POST',
        redirect: 'manual',
        signal: request.signal,
        body: data,
        headers: {
          authorization: 'Bearer ' + proxy.upstreamApiKey,
          'content-type': 'application/json',
        },
      },
    );
    if (
      !response.ok ||
      (first &&
        !(await markCodeTaskModelBatch(
          configuration.prisma,
          scope,
          run,
          prepared.batch,
        )))
    ) {
      await response.body?.cancel();
      return unavailable(502);
    }
    const headers = new Headers({ 'cache-control': 'no-store' });
    const type = response.headers.get('content-type');
    if (type) headers.set('content-type', type);
    return new Response(response.body, { status: response.status, headers });
  } catch {
    return unavailable(502);
  }
}
